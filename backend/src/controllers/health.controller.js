import { getMongoDBStatus } from '../config/mongodb.js';
import { getMySQLStatus } from '../config/mysql.js';
import { getRedisStatus } from '../config/redis.js';

/**
 * GET /api/health
 * Reports server status and independent datastore connection states
 * without exposing credentials or connection strings.
 */
export function getHealthStatus(req, res) {
  res.status(200).json({
    status: 'ok',
    service: 'tomato-backend',
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    databases: {
      mongodb: getMongoDBStatus(),
      mysql: getMySQLStatus(),
    },
    redis: getRedisStatus(),
  });
}
