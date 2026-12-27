import { getDelayReport } from '../services/delayReport.service.js';

export async function getAdminDelays(req, res) {
  const report = await getDelayReport(req.validated.query);
  res.set('Cache-Control', 'no-store');
  res.status(200).json({ status: 'ok', data: report });
}
