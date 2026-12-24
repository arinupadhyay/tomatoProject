import api from './api.js';

/**
 * Calls GET /api/health on the backend to check API and database status.
 */
export async function getHealthStatus() {
  const response = await api.get('/health');
  return response.data;
}
