import { env } from '../config/env.js';
import { createRedisSubscriber, getRedisClient } from '../config/redis.js';
import { AppError } from '../utils/AppError.js';
import { isTerminalOrderStatus } from '../utils/orderStateMachine.js';
import { describeEta, needsEtaRefresh, refreshLiveEta } from './liveEta.service.js';
import { riderLocationChannel } from './riderLocation.service.js';
import { isAccessTokenRevoked, isSessionActive } from './session.service.js';
import {
  EMPTY_LIVE_DATA,
  canStillTrack,
  describeLocation,
  describeOrder,
  describeTracking,
  loadLiveData,
  loadTrackedOrder,
  withFreshness,
} from './tracking.service.js';
import { TRACKING_SIGNAL, orderTrackingChannel } from './trackingEvents.service.js';

/**
 * Server-sent events for order tracking.
 *
 * All viewers of one order in this process share a "topic", which holds the latest known state.
 * A topic changes in two ways:
 *   - a GPS message for its rider, applied straight from the message without a database query;
 *   - a "pass", which re-reads MySQL and/or Redis and sends viewers only what differs. Order and
 *     ETA signals, a timer and a Redis reconnection all start passes. Passes of a topic never
 *     overlap, and requests that arrive meanwhile share one follow-up pass.
 *
 * Redis Pub/Sub can lose messages, so signals only make updates quick. The timer makes sure of
 * them. One Redis connection per process carries every subscription, and it is closed when the
 * last viewer leaves.
 */

const CLIENT_RETRY_MS = 3000;
// A viewer who reads too slowly is disconnected rather than buffered without limit.
const MAX_BUFFERED_BYTES = 64 * 1024;
// Smaller shifts of a pre-dispatch estimate aren't worth an event.
const MIN_ETA_SHIFT_MS = 60_000;
const RESYNC_BATCH_SIZE = 20;

const topics = new Map(); // orderId -> topic
const channels = new Map(); // Redis channel -> Set of topics
const streamsByUser = new Map(); // userId -> number of open streams
let streamCount = 0;
let subscriber = null;
let heartbeatTimer = null;

// ---------------------------------------------------------------------------
// Redis subscriptions
// ---------------------------------------------------------------------------

function ensureSubscriber() {
  if (subscriber) {
    return;
  }
  const connection = createRedisSubscriber();
  if (!connection) {
    return;
  }
  subscriber = connection;
  connection.on('message', handleMessage);
  connection.on('ready', async () => {
    if (subscriber !== connection) {
      return;
    }
    try {
      if (channels.size > 0) {
        await connection.subscribe(...channels.keys());
      }
      // Whatever was published before this point may have been missed.
      await resyncAllTopics();
    } catch (err) {
      logFailure('Resubscribing failed', err);
    }
  });
}

/** Resolves once Redis confirms. When it isn't connected, the 'ready' handler above catches up. */
async function subscribe(topic, channel) {
  if (!channels.has(channel)) {
    channels.set(channel, new Set());
  }
  channels.get(channel).add(topic);
  if (subscriber?.status === 'ready') {
    await subscriber.subscribe(channel).catch((err) => logFailure('Subscribing failed', err));
  }
}

function unsubscribe(topic, channel) {
  const listeners = channels.get(channel);
  listeners?.delete(topic);
  if (listeners?.size === 0) {
    channels.delete(channel);
    if (subscriber?.status === 'ready') {
      subscriber.unsubscribe(channel).catch((err) => logFailure('Unsubscribing failed', err));
    }
  }
}

function handleMessage(channel, raw) {
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  for (const topic of [...(channels.get(channel) ?? [])]) {
    if (channel === topic.riderChannel) {
      applyLocation(topic, message);
    } else {
      requestPassInBackground(topic, { reloadOrder: message?.type !== TRACKING_SIGNAL.ETA });
    }
  }
}

async function resyncAllTopics() {
  const all = [...topics.values()];
  for (let i = 0; i < all.length; i += RESYNC_BATCH_SIZE) {
    await Promise.allSettled(
      all.slice(i, i + RESYNC_BATCH_SIZE).map((topic) => requestPass(topic, { reloadOrder: true })),
    );
  }
}

// ---------------------------------------------------------------------------
// Topics
// ---------------------------------------------------------------------------

function createTopic(orderId) {
  const topic = {
    orderId,
    clients: new Set(),
    closed: false,
    order: null,
    live: EMPTY_LIVE_DATA,
    riderId: null,
    riderChannel: null,
    sentLocation: null,
    sentEta: null,
    mustReloadOrder: true,
    queuedPass: null,
    lastPass: Promise.resolve(),
    timer: null,
    isRefreshingEta: false,
  };
  topics.set(orderId, topic);
  ensureSubscriber();
  topic.subscribed = subscribe(topic, orderTrackingChannel(orderId));
  return topic;
}

function closeTopic(topic) {
  topic.closed = true;
  clearTimeout(topic.timer);
  topics.delete(topic.orderId);
  if (topics.size === 0) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    // Closing the connection also ends its subscriptions.
    subscriber?.disconnect();
    subscriber = null;
  }
  unsubscribe(topic, orderTrackingChannel(topic.orderId));
  if (topic.riderChannel) {
    unsubscribe(topic, topic.riderChannel);
  }
}

/** Resolves after a pass that started later than this call. */
function requestPass(topic, { reloadOrder }) {
  topic.mustReloadOrder ||= reloadOrder;
  if (!topic.queuedPass) {
    topic.queuedPass = topic.lastPass.then(() => {
      topic.queuedPass = null;
      return runPass(topic);
    });
    topic.lastPass = topic.queuedPass.catch(() => {});
  }
  return topic.queuedPass;
}

function requestPassInBackground(topic, options) {
  requestPass(topic, options).catch((err) => logFailure(`Order ${topic.orderId} not refreshed`, err));
}

async function runPass(topic) {
  if (topic.closed) {
    return;
  }
  let reloadError = null;
  try {
    if (topic.mustReloadOrder) {
      topic.mustReloadOrder = false;
      try {
        await reloadOrder(topic);
      } catch (err) {
        topic.mustReloadOrder = true;
        if (!topic.order) {
          throw err;
        }
        // Without MySQL, viewers must still be told when the position turns stale.
        reloadError = err;
      }
      if (topic.closed) {
        return;
      }
    }

    const live = await loadLiveData(topic.order);
    if (topic.closed) {
      return;
    }
    topic.live = {
      // Without Redis, keep what is known. It turns stale by its own timestamps.
      ...(live.isUnavailable ? { ...topic.live, isUnavailable: true } : live),
      location: newestLocation(live.location, topic.live.location),
    };
    sendChanges(topic);

    if (isTerminalOrderStatus(topic.order.status)) {
      for (const client of [...topic.clients]) {
        if (client.isReady) endClient(client, `ORDER_${topic.order.status}`);
      }
    }
    if (reloadError) {
      throw reloadError;
    }
  } finally {
    schedulePass(topic);
  }
}

async function reloadOrder(topic) {
  const order = await loadTrackedOrder(topic.orderId);
  if (!order) {
    throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');
  }
  await dropClientsWithoutAccess(topic, order);
  if (topic.closed) {
    return;
  }

  const previousStatus = topic.order?.status;
  topic.order = order;
  const riderId = order.rider?.id ?? null;
  const riderChanged = riderId !== topic.riderId;
  if (riderChanged) {
    if (topic.riderChannel) {
      unsubscribe(topic, topic.riderChannel);
    }
    topic.riderId = riderId;
    topic.riderChannel = riderId && riderLocationChannel(riderId);
    topic.live = EMPTY_LIVE_DATA;
    if (topic.riderChannel) {
      // Subscribed before the stored position is read, so no update falls in between.
      await subscribe(topic, topic.riderChannel);
    }
  }
  if (previousStatus && (previousStatus !== order.status || riderChanged)) {
    broadcast(topic, 'status', { ...describeOrder(order), previousStatus });
  }
}

/** Runs again no later than the resync interval, or as soon as the position turns stale. */
function schedulePass(topic) {
  clearTimeout(topic.timer);
  if (topic.closed) {
    return;
  }
  let delayMs = env.trackingResyncSec * 1000;
  if (topic.live.location?.isFresh) {
    const staleAt = Date.parse(topic.live.location.recordedAt) + env.riderLocationTtlSec * 1000;
    delayMs = Math.min(delayMs, Math.max(0, staleAt - Date.now()) + 10);
  }
  topic.timer = setTimeout(() => requestPassInBackground(topic, { reloadOrder: true }), delayMs);
  topic.timer.unref();
}

function newestLocation(a, b) {
  const isBNewer = b && (!a || Date.parse(b.recordedAt) > Date.parse(a.recordedAt));
  const newest = isBNewer ? b : a;
  return newest && withFreshness(newest);
}

/** Applies one GPS message. Messages from different servers can arrive out of order. */
function applyLocation(topic, message) {
  if (
    topic.closed ||
    message?.riderId !== topic.riderId ||
    !Number.isFinite(message.latitude) ||
    !Number.isFinite(message.longitude) ||
    Number.isNaN(Date.parse(message.recordedAt))
  ) {
    return;
  }
  const known = topic.live.location;
  if (known && Date.parse(message.recordedAt) <= Date.parse(known.recordedAt)) {
    return;
  }
  topic.live = { ...topic.live, location: withFreshness(message) };
  sendChanges(topic);
}

function etaChanged(previous, next) {
  if (!previous || previous.isAvailable !== next.isAvailable || previous.reason !== next.reason) {
    return true;
  }
  return (
    next.isAvailable &&
    (previous.source !== next.source ||
      Math.abs(Date.parse(previous.estimatedDeliveryAt) - Date.parse(next.estimatedDeliveryAt)) >=
        MIN_ETA_SHIFT_MS)
  );
}

/** Sends the position and ETA if viewers don't have them yet, and starts a due ETA update. */
function sendChanges(topic) {
  const { order, live } = topic;
  const location = describeLocation(order, live);
  const locationKey = `${location.locationStatus}|${location.location?.recordedAt}`;
  if (locationKey !== topic.sentLocation) {
    topic.sentLocation = locationKey;
    broadcast(topic, 'location', { orderId: order.id, ...location });
  }

  const eta = describeEta(order, live);
  const recalculatedAt = live.eta?.calculatedAtMs ?? null;
  if (etaChanged(topic.sentEta?.eta, eta) || topic.sentEta.recalculatedAt !== recalculatedAt) {
    topic.sentEta = { eta, recalculatedAt };
    broadcast(topic, 'eta', { orderId: order.id, eta });
  }

  if (!topic.isRefreshingEta && needsEtaRefresh(order, live)) {
    topic.isRefreshingEta = true;
    // Its result arrives as an ETA signal, in this process like in any other.
    void refreshLiveEta(order, live.location).finally(() => {
      topic.isRefreshingEta = false;
    });
  }
}

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------

/**
 * Checks every viewer again and ends the streams of those who may no longer follow the order.
 * Each viewer is judged alone, so one refusal or failed check never affects another's stream.
 */
async function dropClientsWithoutAccess(topic, order) {
  await Promise.all(
    [...topic.clients].map(async (client) => {
      // A client that isn't ready was authorized a moment ago, by the request that is opening it.
      if (!client.isReady) {
        return;
      }
      try {
        const endReason = await findEndReason(order, client.auth);
        if (endReason) {
          endClient(client, endReason);
        }
      } catch (err) {
        // Checked again in the next pass. The token's expiry ends the stream in any case.
        logFailure(`Access not rechecked for order ${topic.orderId}`, err);
      }
    }),
  );
}

/** Why a viewer's stream must end now, or null while they still have access. */
async function findEndReason(order, auth) {
  if (!(await canStillTrack(order, auth))) {
    return 'ACCESS_ENDED';
  }
  if (getRedisClient()?.status !== 'ready') {
    return null; // Sessions can't be checked without Redis.
  }
  const [isActive, isRevoked] = await Promise.all([
    isSessionActive(auth.sessionId, auth.userId),
    isAccessTokenRevoked(auth.tokenJti),
  ]);
  return !isActive || isRevoked ? 'SESSION_ENDED' : null;
}

function broadcast(topic, event, data) {
  broadcastFrame(topic, formatEvent(event, data));
}

function broadcastFrame(topic, frame) {
  for (const client of [...topic.clients]) {
    if (client.isReady) {
      write(client, frame);
    }
  }
}

function formatEvent(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function write(client, frame) {
  if (client.isClosed) {
    return;
  }
  client.res.write(frame);
  if (client.res.writableLength > MAX_BUFFERED_BYTES) {
    removeClient(client);
    client.res.destroy();
  }
}

function endClient(client, reason) {
  if (client.isClosed) {
    return;
  }
  write(client, formatEvent('end', { orderId: client.topic.orderId, reason }));
  removeClient(client);
  client.res.end();
}

/** Safe to call more than once. The last client to leave closes the topic. */
function removeClient(client) {
  if (client.isClosed) {
    return;
  }
  client.isClosed = true;
  clearTimeout(client.expiryTimer);
  streamCount -= 1;
  const remaining = streamsByUser.get(client.auth.userId) - 1;
  if (remaining > 0) {
    streamsByUser.set(client.auth.userId, remaining);
  } else {
    streamsByUser.delete(client.auth.userId);
  }
  client.topic.clients.delete(client);
  if (client.topic.clients.size === 0) {
    closeTopic(client.topic);
  }
}

function sendHeartbeats() {
  const frame = formatEvent('heartbeat', { serverTime: new Date().toISOString() });
  for (const topic of [...topics.values()]) {
    broadcastFrame(topic, frame);
  }
}

function assertStreamAllowed(userId) {
  if (streamCount >= env.trackingMaxStreams) {
    throw new AppError('Live tracking is busy. Please try again shortly.', 503, 'TRACKING_BUSY');
  }
  if ((streamsByUser.get(userId) ?? 0) >= env.trackingMaxStreamsPerUser) {
    throw new AppError('Too many open tracking streams.', 429, 'TOO_MANY_TRACKING_STREAMS');
  }
}

/**
 * Turns `res` into a tracking stream. The caller must have authorized `auth` for this order.
 * Throws before any bytes are sent, so a failure can still be answered as JSON.
 */
export async function openTrackingStream({ res, orderId, auth }) {
  if (res.destroyed) {
    return;
  }
  assertStreamAllowed(auth.userId);

  const topic = topics.get(orderId) ?? createTopic(orderId);
  const client = { res, auth, topic, isReady: false, isClosed: false, expiryTimer: null };
  topic.clients.add(client);
  streamCount += 1;
  streamsByUser.set(auth.userId, (streamsByUser.get(auth.userId) ?? 0) + 1);
  res.on('close', () => removeClient(client));
  res.on('error', () => removeClient(client));

  try {
    await topic.subscribed;
    await requestPass(topic, { reloadOrder: true });
  } catch (err) {
    removeClient(client);
    throw err;
  }
  if (client.isClosed) {
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // Nginx would otherwise hold events back.
  });
  // No await between here and isReady: the snapshot and the first event leave no gap.
  write(client, `retry: ${CLIENT_RETRY_MS}\n\n`);
  write(client, formatEvent('snapshot', describeTracking(topic.order, topic.live)));
  client.isReady = true;

  if (isTerminalOrderStatus(topic.order.status)) {
    endClient(client, `ORDER_${topic.order.status}`);
    return;
  }
  // The token was checked when the stream opened, so the stream must not outlive it.
  client.expiryTimer = setTimeout(
    () => endClient(client, 'TOKEN_EXPIRED'),
    Math.max(0, auth.tokenExp * 1000 - Date.now()),
  );
  client.expiryTimer.unref();
  if (!heartbeatTimer) {
    heartbeatTimer = setInterval(sendHeartbeats, env.trackingHeartbeatSec * 1000);
    heartbeatTimer.unref();
  }
}

/** Ends every stream, so the HTTP server can shut down. */
export function closeTrackingStreams() {
  for (const topic of [...topics.values()]) {
    for (const client of [...topic.clients]) {
      if (client.isReady) {
        endClient(client, 'SERVER_SHUTDOWN');
      } else {
        removeClient(client);
        client.res.destroy();
      }
    }
  }
}

/** Counts for monitoring and tests. */
export function getTrackingStreamStats() {
  return {
    streams: streamCount,
    users: streamsByUser.size,
    topics: topics.size,
    channels: channels.size,
    hasSubscriber: Boolean(subscriber),
  };
}

function logFailure(what, err) {
  console.warn(`[Tracking] ${what}: ${err?.message || 'Unknown error'}`);
}
