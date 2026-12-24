import { env, logEnvStatus } from './config/env.js';
import app from './app.js';
import { connectMongoDB, disconnectMongoDB } from './config/mongodb.js';
import { connectMySQL, disconnectMySQL } from './config/mysql.js';
import { connectRedis, disconnectRedis } from './config/redis.js';

let server;
let isShuttingDown = false;

async function startServer() {
  // Confirm env file and variable presence safely before connecting to datastores.
  logEnvStatus();

  // Attempt independent connections; none blocks startup if unconfigured or temporarily offline.
  await Promise.allSettled([connectMongoDB(), connectMySQL(), connectRedis()]);

  server = app.listen(env.port, () => {
    console.log(`[Server] Tomato backend running in ${env.nodeEnv} mode on http://localhost:${env.port}`);
  });
}

async function shutdown(signal) {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  console.log(`\n[Server] Received ${signal}. Starting graceful shutdown...`);

  // Force exit if closing hangs longer than 10 seconds.
  const forceExitTimer = setTimeout(() => {
    console.error('[Server] Forced shutdown after timeout.');
    process.exit(1);
  }, 10000);
  forceExitTimer.unref();

  try {
    if (server) {
      await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      console.log('[Server] HTTP server closed.');
    }

    await Promise.allSettled([disconnectMongoDB(), disconnectMySQL(), disconnectRedis()]);
    clearTimeout(forceExitTimer);
    console.log('[Server] Shutdown complete.');
    process.exit(0);
  } catch (error) {
    console.error(`[Server] Error during shutdown: ${error.message}`);
    process.exit(1);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

startServer().catch((error) => {
  console.error(`[Server] Failed to start: ${error.message}`);
  process.exit(1);
});
