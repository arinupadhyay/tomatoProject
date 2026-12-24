import mongoose from 'mongoose';
import { env } from './env.js';

let lastStatus = env.mongoUri ? 'disconnected' : 'not_configured';

/**
 * Validates MONGODB_URI shape safely without printing any part of its value.
 */
function validateMongoUriFormat(rawUri) {
  if (/^MONGODB_URI=/i.test(rawUri)) {
    return 'MONGODB_URI contains a duplicated "MONGODB_URI=" prefix.';
  }
  if (!rawUri.startsWith('mongodb://') && !rawUri.startsWith('mongodb+srv://')) {
    return 'MONGODB_URI must start with "mongodb://" or "mongodb+srv://".';
  }
  try {
    new URL(rawUri);
  } catch {
    return 'MONGODB_URI is not a valid URL (check for unencoded special characters in the password).';
  }
  return null;
}

/**
 * Collects safe error names/codes from MongooseServerSelectionError topology details.
 * Never includes hostnames, usernames, passwords, or connection strings.
 */
function getSafeServerErrors(error) {
  const details = [];
  if (error?.reason?.servers instanceof Map) {
    for (const desc of error.reason.servers.values()) {
      if (desc?.error?.name) {
        const codePart = desc.error.code ? `:${desc.error.code}` : '';
        const label = `${desc.error.name}${codePart}`;
        if (!details.includes(label)) {
          details.push(label);
        }
      }
    }
  }
  return details;
}

/**
 * Produces a safe, credential-free diagnostic hint for MongoDB/Mongoose errors.
 */
function getMongoDBDiagnosticHint(error) {
  const code = error?.code;
  const syscall = error?.syscall;
  const msg = typeof error?.message === 'string' ? error.message : '';
  const topologyType = error?.reason?.type;
  const serverErrorNames = getSafeServerErrors(error);
  const hasServerErr = (pattern) => serverErrorNames.some((name) => pattern.test(name));

  if (code === 18 || code === 8000 || /Authentication failed|bad auth/i.test(msg)) {
    return 'Authentication failed — verify your Atlas database username and password (and URL-encode special characters).';
  }
  if (syscall === 'querySrv' || code === 'ENOTFOUND' || code === 'EAI_AGAIN' || (syscall && /dns/i.test(syscall))) {
    return 'DNS lookup failed — check your internet connection, DNS resolver, and cluster hostname in MONGODB_URI.';
  }
  if (hasServerErr(/NetworkTimeout/i) || code === 'ETIMEDOUT') {
    return 'Network timeout — check your internet connection, VPN/firewall (port 27017), and Atlas Network Access IP allowlist.';
  }
  if (hasServerErr(/MongoNetworkError/i) && /ssl|tls|alert/i.test(msg)) {
    return 'TLS handshake failed — MongoDB Atlas commonly rejects connections with a TLS alert when your current IP is not allowlisted under Atlas Network Access.';
  }
  if (error?.name === 'MongooseServerSelectionError' || topologyType === 'ReplicaSetNoPrimary') {
    return 'Could not reach any MongoDB Atlas server — confirm your current IP is allowlisted in Atlas Network Access, the cluster is not paused, and port 27017 is not blocked by a firewall/VPN.';
  }

  return 'Check MONGODB_URI format, internet connectivity, Atlas IP access list, and database user credentials.';
}

/**
 * Connects to MongoDB using Mongoose.
 * MongoDB stores restaurant catalogues, menus, dishes, customisations,
 * reviews, and recommendation-related catalogue data.
 */
export async function connectMongoDB() {
  if (!env.mongoUri) {
    lastStatus = 'not_configured';
    console.warn('[MongoDB] MONGODB_URI is not set. Skipping MongoDB connection.');
    return false;
  }

  const formatError = validateMongoUriFormat(env.mongoUri);
  if (formatError) {
    lastStatus = 'disconnected';
    console.error(`[MongoDB] Invalid configuration: ${formatError}`);
    return false;
  }

  try {
    await mongoose.connect(env.mongoUri, {
      serverSelectionTimeoutMS: 10000,
    });
    lastStatus = 'connected';
    console.log('[MongoDB] Connected successfully.');
    return true;
  } catch (error) {
    lastStatus = 'disconnected';
    const parts = [error.name];
    if (error.code) parts.push(`code: ${error.code}`);
    if (error.syscall) parts.push(`syscall: ${error.syscall}`);
    if (error?.reason?.type) parts.push(`topology: ${error.reason.type}`);
    const serverErrors = getSafeServerErrors(error);
    if (serverErrors.length > 0) parts.push(`serverErrors: ${serverErrors.join('|')}`);
    console.error(`[MongoDB] Connection failed: ${parts.join(', ')}`);
    console.error(`[MongoDB] Hint: ${getMongoDBDiagnosticHint(error)}`);
    return false;
  }
}

/**
 * Gracefully closes the active Mongoose connection, if open.
 */
export async function disconnectMongoDB() {
  if (mongoose.connection.readyState === 0) {
    return;
  }

  try {
    await mongoose.disconnect();
    lastStatus = env.mongoUri ? 'disconnected' : 'not_configured';
    console.log('[MongoDB] Disconnected cleanly.');
  } catch (error) {
    console.error(`[MongoDB] Error during disconnect: ${error.name}`);
  }
}

/**
 * Returns a safe status label for health checks without exposing credentials.
 */
export function getMongoDBStatus() {
  if (!env.mongoUri) {
    return 'not_configured';
  }

  const readyStates = {
    0: 'disconnected',
    1: 'connected',
    2: 'connecting',
    3: 'disconnecting',
  };

  return readyStates[mongoose.connection.readyState] || lastStatus;
}
