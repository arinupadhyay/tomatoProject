import { wakeDispatchWorker } from '../services/dispatchWorker.service.js';
import { provisionEvalActors } from '../services/evalActors.service.js';

export async function postEvalActors(req, res) {
  const result = await provisionEvalActors({
    ...req.body,
    deviceInfo: req.headers['user-agent'] || 'Unknown device',
    ip: req.ip || 'unknown',
  });
  wakeDispatchWorker();
  res.set('Cache-Control', 'no-store');
  res.status(200).json({ status: 'ok', data: result });
}
