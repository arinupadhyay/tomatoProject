import { PrismaClient } from '@prisma/client';
import { env } from './env.js';

let prismaClient = null;
let mysqlStatus = env.mysqlUrl ? 'disconnected' : 'not_configured';

/**
 * Lazily returns the shared PrismaClient instance for MySQL.
 * MySQL stores customer accounts, saved addresses, orders, payments,
 * wallets, and wallet transactions.
 */
export function getPrismaClient() {
  if (!env.mysqlUrl) {
    return null;
  }

  if (!prismaClient) {
    // Security: keep statement_cache_size=0. When an interactive transaction times out while a
    // statement is still running, Prisma reuses that connection one response behind. With cached
    // prepared statements, later queries then silently return another query's rows. Without the
    // cache, the next query fails (P1017) and the connection is replaced.
    const separator = env.mysqlUrl.includes('?') ? '&' : '?';
    prismaClient = new PrismaClient({
      datasources: { db: { url: `${env.mysqlUrl}${separator}statement_cache_size=0` } },
    });
  }

  return prismaClient;
}

/**
 * Produces a safe, credential-free diagnostic hint for MySQL/Prisma errors.
 */
function getMySQLDiagnosticHint(error) {
  const code = error?.errorCode || error?.code || '';
  const msg = typeof error?.message === 'string' ? error.message : '';

  if (code === 'P1000' || /Authentication failed|Access denied/i.test(msg)) {
    return 'Authentication failed — check the MySQL username and password in DATABASE_URL (URL-encode special characters).';
  }
  if (code === 'P1001' || /Can't reach database server|ECONNREFUSED/i.test(msg)) {
    return 'Cannot reach the MySQL server — make sure MySQL is running and the host/port in DATABASE_URL match.';
  }
  if (code === 'P1002' || /timed out|ETIMEDOUT/i.test(msg)) {
    return 'Connection to the MySQL server timed out — verify host, port, and firewall/network access.';
  }
  if (code === 'P1003' || /Unknown database|does not exist/i.test(msg)) {
    return 'Target database does not exist — create the database in MySQL Workbench or update the database name in DATABASE_URL.';
  }
  if (code === 'P1012' || code === 'P1013' || /URL must start with|invalid database string/i.test(msg)) {
    return 'Invalid DATABASE_URL format — expected mysql://USER:PASSWORD@HOST:PORT/DATABASE with no duplicate "DATABASE_URL=" prefix.';
  }

  return 'Check DATABASE_URL format, MySQL service status, credentials, and target database name.';
}

/**
 * Validates DATABASE_URL shape safely without printing any part of its value.
 */
function validateMySQLUrlFormat(rawUrl) {
  if (/^DATABASE_URL=/i.test(rawUrl)) {
    return 'DATABASE_URL contains a duplicated "DATABASE_URL=" prefix.';
  }
  if (!rawUrl.startsWith('mysql://')) {
    return 'DATABASE_URL must start with "mysql://".';
  }
  try {
    new URL(rawUrl);
  } catch {
    return 'DATABASE_URL is not a valid URL (check for unencoded special characters in the password, such as @, :, /, ?, #, or %).';
  }
  return null;
}

/**
 * Verifies connectivity to MySQL via Prisma.
 */
export async function connectMySQL() {
  if (!env.mysqlUrl) {
    mysqlStatus = 'not_configured';
    console.warn('[MySQL] DATABASE_URL is not set. Skipping MySQL connection.');
    return false;
  }

  const formatError = validateMySQLUrlFormat(env.mysqlUrl);
  if (formatError) {
    mysqlStatus = 'disconnected';
    console.error(`[MySQL] Invalid configuration: ${formatError}`);
    return false;
  }

  try {
    const client = getPrismaClient();
    await client.$connect();
    await client.$queryRaw`SELECT 1`;
    mysqlStatus = 'connected';
    console.log('[MySQL] Connected successfully via Prisma.');
    return true;
  } catch (error) {
    mysqlStatus = 'disconnected';
    const errorCode = error?.errorCode || error?.code;
    const codeLabel = errorCode ? ` (${errorCode})` : '';
    console.error(`[MySQL] Connection failed: ${error.name}${codeLabel}`);
    console.error(`[MySQL] Hint: ${getMySQLDiagnosticHint(error)}`);
    return false;
  }
}

/**
 * Gracefully closes the Prisma client connection, if initialized.
 */
export async function disconnectMySQL() {
  if (!prismaClient) {
    return;
  }

  try {
    await prismaClient.$disconnect();
    mysqlStatus = env.mysqlUrl ? 'disconnected' : 'not_configured';
    console.log('[MySQL] Disconnected cleanly.');
  } catch (error) {
    console.error(`[MySQL] Error during disconnect: ${error.name}`);
  }
}

/**
 * Returns a safe status label for health checks without exposing credentials.
 */
export function getMySQLStatus() {
  return env.mysqlUrl ? mysqlStatus : 'not_configured';
}
