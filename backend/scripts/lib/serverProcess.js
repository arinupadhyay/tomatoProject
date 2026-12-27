/**
 * Starts the real src/server.js as its own process, for tests that talk to it over HTTP.
 *
 * Import isolatedStores.js first: the server gets the test stores it put in the environment.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// Windows has no SIGTERM to catch: child.kill() ends the process at once. So the server gets this
// small preload, which turns a message from the test into the same event on every system.
const SHUTDOWN_ON_MESSAGE = "process.once('message', () => process.emit('SIGTERM', 'SIGTERM'));";

export async function waitFor(check, message, timeoutMs = 15_000) {
  const giveUpAt = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > giveUpAt) assert.fail(`Timed out waiting: ${message}`);
    await sleep(100);
  }
}

async function findFreePort() {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => probe.once('listening', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/**
 * Starts the server with simulated payments and routing. `settings` override its environment, and
 * one that is undefined is removed from it. A value in backend/.env can still fill a removed one,
 * so use an empty string for a setting that must be missing.
 */
export async function startServer(settings = {}) {
  const port = await findFreePort();
  const childEnv = {
    ...process.env,
    PORT: String(port),
    JWT_ACCESS_SECRET: crypto.randomBytes(32).toString('hex'),
    JWT_REFRESH_SECRET: crypto.randomBytes(32).toString('hex'),
    PAYMENT_PROVIDER: 'mock_gateway',
    PAYMENT_WEBHOOK_SECRET: crypto.randomBytes(32).toString('hex'),
    ROUTING_PROVIDER: 'mock_routing',
    AI_SUPPORT_PROVIDER: 'none',
    ...settings,
  };
  for (const [key, value] of Object.entries(childEnv)) if (value === undefined) delete childEnv[key];
  const args = [
    '--import',
    `data:text/javascript,${encodeURIComponent(SHUTDOWN_ON_MESSAGE)}`,
    fileURLToPath(new URL('../../src/server.js', import.meta.url)),
  ];
  const child = spawn(process.execPath, args, {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let log = '';
  for (const output of [child.stdout, child.stderr]) output.on('data', (chunk) => (log += chunk));
  const exited = new Promise((resolve) => child.once('close', resolve));
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    log: () => log,
    /** The exit code, for a server that is expected to refuse to start. */
    exited,
    ready: () =>
      waitFor(async () => {
        assert.equal(child.exitCode, null, `the server stopped:\n${log}`);
        return (await fetch(`${baseUrl}/api/health`).catch(() => null))?.ok;
      }, 'the server to start'),
    async stop() {
      if (child.connected) child.send('shutdown', () => {}); // fails only if it has already stopped
      const force = setTimeout(() => child.kill('SIGKILL'), 12_000);
      const code = await exited;
      clearTimeout(force);
      return code;
    },
  };
}
