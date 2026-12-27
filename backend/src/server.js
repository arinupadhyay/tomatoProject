import { fileURLToPath } from 'node:url';
import {
  env,
  logEnvStatus,
  validateDispatchConfig,
  validateEvalConfig,
  validatePaymentConfig,
  validateRoutingConfig,
  validateSecretsConfig,
  validateSupportConfig,
} from './config/env.js';
import app from './app.js';
import { connectMongoDB, disconnectMongoDB } from './config/mongodb.js';
import { connectMySQL, disconnectMySQL } from './config/mysql.js';
import { connectRedis, disconnectRedis } from './config/redis.js';
import { startDispatchWorker } from './services/dispatchWorker.service.js';
import { startRefundWorker } from './services/refundWorker.service.js';
import { startRoutingWorker } from './services/routingWorker.service.js';
import { closeTrackingStreams } from './services/trackingStream.service.js';

/**
 * Dependency classification at startup:
 * - MySQL (MANDATORY): Authoritative transactional store for users, restaurants,
 *   orders, payments, refunds, ETA history, routing jobs, and dispatch. Startup aborts if
 *   MySQL fails to connect, and any already-connected optional stores are closed.
 * - MongoDB (OPTIONAL at boot, fail-closed per request): Catalog, menus,
 *   discovery, and checkout return 503 MONGODB_UNAVAILABLE when disconnected;
 *   order tracking, payments, webhooks, and workers remain operational.
 * - Redis (OPTIONAL at boot, fail-closed for auth sessions): Auth/session routes
 *   return 503 SESSION_STORE_UNAVAILABLE when disconnected; routing cache degrades
 *   gracefully to direct provider lookups; MySQL-backed workers keep running. The
 *   dispatch worker makes no new offers until Redis can locate riders again.
 */
export function createServerLifecycle({
  config = env,
  expressApp = app,
  logger = console,
  logEnv = logEnvStatus,
  validateSecrets = validateSecretsConfig,
  validatePayment = validatePaymentConfig,
  validateRouting = validateRoutingConfig,
  validateDispatch = validateDispatchConfig,
  validateSupport = validateSupportConfig,
  validateEval = validateEvalConfig,
  connectMongo = connectMongoDB,
  disconnectMongo = disconnectMongoDB,
  connectMysql = connectMySQL,
  disconnectMysql = disconnectMySQL,
  connectRedisFn = connectRedis,
  disconnectRedisFn = disconnectRedis,
  startRefund = startRefundWorker,
  startRouting = startRoutingWorker,
  startDispatch = startDispatchWorker,
  closeStreams = closeTrackingStreams,
  workerStartOrder = ['refund', 'routing', 'dispatch'],
  exitFn = (code) => process.exit(code),
  shutdownTimeoutMs = 10000,
} = {}) {
  let server = null;
  let refundWorker = null;
  let routingWorker = null;
  let dispatchWorker = null;
  let isShuttingDown = false;
  let shutdownPromise = null;
  let connectedState = { mongo: false, mysql: false, redis: false };

  async function stopWorkers() {
    const activeStops = [];

    if (refundWorker) {
      const worker = refundWorker;
      refundWorker = null;
      activeStops.push({
        name: 'Refund worker',
        promise: Promise.resolve().then(() => worker.stop()),
      });
    }

    if (routingWorker) {
      const worker = routingWorker;
      routingWorker = null;
      activeStops.push({
        name: 'Routing worker',
        promise: Promise.resolve().then(() => worker.stop()),
      });
    }

    if (dispatchWorker) {
      const worker = dispatchWorker;
      dispatchWorker = null;
      activeStops.push({
        name: 'Dispatch worker',
        promise: Promise.resolve().then(() => worker.stop()),
      });
    }

    if (activeStops.length === 0) {
      return [];
    }

    const settled = await Promise.allSettled(activeStops.map((s) => s.promise));
    const errors = [];
    settled.forEach((result, index) => {
      const { name } = activeStops[index];
      if (result.status === 'fulfilled') {
        logger.log(`[Server] ${name} stopped.`);
      } else {
        const reason = result.reason?.message || String(result.reason);
        logger.error(`[Server] Failed to stop ${name}: ${reason}`);
        errors.push({ target: name, error: result.reason });
      }
    });
    return errors;
  }

  async function cleanupConnections() {
    const prevState = connectedState;
    connectedState = { mongo: false, mysql: false, redis: false };

    const activeDisconnects = [];
    if (prevState.mongo) {
      activeDisconnects.push({
        name: 'MongoDB',
        promise: Promise.resolve().then(() => disconnectMongo()),
      });
    }
    if (prevState.mysql) {
      activeDisconnects.push({
        name: 'MySQL',
        promise: Promise.resolve().then(() => disconnectMysql()),
      });
    }
    if (prevState.redis) {
      activeDisconnects.push({
        name: 'Redis',
        promise: Promise.resolve().then(() => disconnectRedisFn()),
      });
    }

    if (activeDisconnects.length === 0) {
      return [];
    }

    const settled = await Promise.allSettled(activeDisconnects.map((d) => d.promise));
    const errors = [];
    settled.forEach((result, index) => {
      const { name } = activeDisconnects[index];
      if (result.status === 'rejected') {
        const reason = result.reason?.message || String(result.reason);
        logger.error(`[Server] Failed to disconnect ${name}: ${reason}`);
        errors.push({ target: name, error: result.reason });
      }
    });
    return errors;
  }

  async function startServer() {
    logEnv();
    validateSecrets(config);
    validatePayment(config);
    validateRouting(config);
    validateDispatch(config);
    validateSupport(config);
    validateEval(config);

    const [mongoResult, mysqlResult, redisResult] = await Promise.allSettled([
      connectMongo(),
      connectMysql(),
      connectRedisFn(),
    ]);

    connectedState = {
      mongo: mongoResult.status === 'fulfilled' && Boolean(mongoResult.value),
      mysql: mysqlResult.status === 'fulfilled' && Boolean(mysqlResult.value),
      redis: redisResult.status === 'fulfilled' && Boolean(redisResult.value),
    };

    // MySQL is mandatory. Never start workers or HTTP listener if it failed.
    if (!connectedState.mysql) {
      const mysqlError =
        mysqlResult.status === 'rejected'
          ? mysqlResult.reason?.message || String(mysqlResult.reason)
          : 'connectMySQL() returned false.';
      await cleanupConnections();
      throw new Error(`Mandatory MySQL database failed to connect: ${mysqlError}`);
    }

    if (!connectedState.mongo) {
      const mongoReason =
        mongoResult.status === 'rejected'
          ? mongoResult.reason?.message || String(mongoResult.reason)
          : 'unavailable';
      logger.warn(
        `[Server] MongoDB is ${mongoReason}. Starting in degraded mode: catalog, discovery, and checkout endpoints will return 503 until MongoDB connects.`,
      );
    }

    if (!connectedState.redis) {
      const redisReason =
        redisResult.status === 'rejected'
          ? redisResult.reason?.message || String(redisResult.reason)
          : 'unavailable';
      logger.warn(
        `[Server] Redis is ${redisReason}. Starting in degraded mode: auth/session endpoints will return 503 (fail-closed) and routing cache is bypassed until Redis connects.`,
      );
    }

    let pendingHttpServer = null;

    try {
      for (const workerName of workerStartOrder) {
        if (workerName === 'refund' && config.refundWorkerEnabled && config.nodeEnv !== 'test') {
          refundWorker = startRefund({
            intervalMs: config.refundWorkerIntervalMs,
            batchSize: config.refundWorkerBatchSize,
          });
        } else if (
          workerName === 'routing' &&
          config.routingWorkerEnabled &&
          config.nodeEnv !== 'test'
        ) {
          routingWorker = startRouting({
            intervalMs: config.routingJobPollIntervalMs,
            batchSize: config.routingJobBatchSize,
            leaseMs: config.routingJobLeaseMs,
          });
        } else if (
          workerName === 'dispatch' &&
          config.dispatchWorkerEnabled &&
          config.nodeEnv !== 'test'
        ) {
          dispatchWorker = startDispatch({
            intervalMs: config.dispatchPollIntervalMs,
            batchSize: config.dispatchBatchSize,
          });
        }
      }

      server = await new Promise((resolve, reject) => {
        let settled = false;
        const onError = (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        };

        try {
          pendingHttpServer = expressApp.listen(config.port, () => {
            if (settled) return;
            settled = true;
            if (pendingHttpServer && typeof pendingHttpServer.removeListener === 'function') {
              pendingHttpServer.removeListener('error', onError);
            }
            logger.log(
              `[Server] Tomato backend running in ${config.nodeEnv} mode on http://localhost:${config.port}`,
            );
            queueMicrotask(() => resolve(pendingHttpServer));
          });
        } catch (syncErr) {
          onError(syncErr);
          return;
        }

        if (pendingHttpServer && typeof pendingHttpServer.once === 'function') {
          pendingHttpServer.once('error', onError);
        }
      });

      return {
        server,
        refundWorker,
        routingWorker,
        dispatchWorker,
        connectedState: { ...connectedState },
      };
    } catch (startupError) {
      // Partial startup cleanup: stop any started workers, close any created HTTP handle,
      // and disconnect all connected stores. Preserve the original startupError.
      if (pendingHttpServer && typeof pendingHttpServer.close === 'function' && pendingHttpServer.listening) {
        try {
          await new Promise((resolve) => {
            pendingHttpServer.close(() => resolve());
            if (typeof pendingHttpServer.closeIdleConnections === 'function') {
              pendingHttpServer.closeIdleConnections();
            }
          });
        } catch (closeErr) {
          logger.error(
            `[Server] Error closing HTTP server during startup cleanup: ${closeErr?.message || String(closeErr)}`,
          );
        }
      }
      server = null;

      await stopWorkers();
      await cleanupConnections();
      throw startupError;
    }
  }

  async function shutdown(signal) {
    if (isShuttingDown) {
      return shutdownPromise;
    }
    isShuttingDown = true;

    shutdownPromise = (async () => {
      logger.log(`\n[Server] Received ${signal}. Starting graceful shutdown...`);

      const forceExitTimer = setTimeout(() => {
        logger.error('[Server] Forced shutdown after timeout.');
        exitFn(1);
      }, shutdownTimeoutMs);
      if (typeof forceExitTimer.unref === 'function') {
        forceExitTimer.unref();
      }

      const shutdownErrors = [];

      // 1. Stop accepting new HTTP connections immediately and close idle keep-alive sockets.
      const httpServer = server;
      server = null;
      let serverClosePromise = Promise.resolve();
      if (httpServer && typeof httpServer.close === 'function') {
        const closeIdleSafely = () => {
          if (typeof httpServer.closeIdleConnections === 'function') {
            try {
              httpServer.closeIdleConnections();
            } catch (idleErr) {
              const reason = idleErr?.message || String(idleErr);
              logger.error(`[Server] Failed to close idle HTTP connections: ${reason}`);
              shutdownErrors.push({ target: 'HTTP idle connections', error: idleErr });
            }
          }
        };

        let idleCloseTimer = null;
        serverClosePromise = new Promise((resolve, reject) => {
          try {
            httpServer.close((err) => (err ? reject(err) : resolve()));
          } catch (syncErr) {
            reject(syncErr);
          }
        })
          .then(() => {
            logger.log('[Server] HTTP server closed.');
          })
          .catch((closeErr) => {
            const reason = closeErr?.message || String(closeErr);
            logger.error(`[Server] Failed to close HTTP server: ${reason}`);
            shutdownErrors.push({ target: 'HTTP server', error: closeErr });
          })
          .finally(() => {
            if (idleCloseTimer) {
              clearInterval(idleCloseTimer);
              idleCloseTimer = null;
            }
          });

        // Tracking streams never finish by themselves, so the server couldn't close without this.
        closeStreams();

        // Immediately release idle keep-alive sockets without terminating active requests,
        // and re-sweep newly idle sockets once active keep-alive requests finish.
        closeIdleSafely();
        if (typeof httpServer.closeIdleConnections === 'function') {
          idleCloseTimer = setInterval(closeIdleSafely, 50);
          if (typeof idleCloseTimer.unref === 'function') {
            idleCloseTimer.unref();
          }
        }
      }

      // 2. Stop all workers independently and await all in-flight work.
      const workerErrors = await stopWorkers();
      shutdownErrors.push(...workerErrors);

      // 3. Ensure HTTP server close has settled (errors already captured above).
      await serverClosePromise;

      // 4. Always attempt to disconnect all connected infrastructure independently.
      const dbErrors = await cleanupConnections();
      shutdownErrors.push(...dbErrors);

      clearTimeout(forceExitTimer);
      if (shutdownErrors.length > 0) {
        logger.error(
          `[Server] Shutdown completed with ${shutdownErrors.length} cleanup error(s).`,
        );
        exitFn(1);
      } else {
        logger.log('[Server] Shutdown complete.');
        exitFn(0);
      }
    })();

    return shutdownPromise;
  }

  return {
    startServer,
    shutdown,
    getState: () => ({
      isShuttingDown,
      hasServer: Boolean(server),
      hasRefundWorker: Boolean(refundWorker),
      hasRoutingWorker: Boolean(routingWorker),
      hasDispatchWorker: Boolean(dispatchWorker),
      connectedState: { ...connectedState },
    }),
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const lifecycle = createServerLifecycle();
  process.on('SIGINT', () => lifecycle.shutdown('SIGINT'));
  process.on('SIGTERM', () => lifecycle.shutdown('SIGTERM'));

  lifecycle.startServer().catch((error) => {
    console.error(`[Server] Failed to start: ${error.message}`);
    process.exit(1);
  });
}

export default app;
