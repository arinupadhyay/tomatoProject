import { authorizeTracking, getTracking } from '../services/tracking.service.js';
import { openTrackingStream } from '../services/trackingStream.service.js';

/** One answer as JSON, or the live stream for clients that ask for server-sent events. */
export async function getOrderTracking(req, res) {
  res.vary('Accept');
  if (/text\/event-stream/i.test(req.get('Accept') ?? '')) {
    return streamOrderTracking(req, res);
  }
  const tracking = await getTracking({ orderId: req.validated.params.id, auth: req.auth });
  res.set('Cache-Control', 'no-store');
  return res.status(200).json({ status: 'ok', data: { tracking } });
}

export async function streamOrderTracking(req, res) {
  const orderId = req.validated.params.id;
  // Access is settled before anything is opened, so a refusal is an ordinary JSON error.
  await authorizeTracking({ orderId, auth: req.auth });
  await openTrackingStream({ res, orderId, auth: req.auth });
}
