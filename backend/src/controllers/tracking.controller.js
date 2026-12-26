import { authorizeTracking, getTracking } from '../services/tracking.service.js';
import { openTrackingStream } from '../services/trackingStream.service.js';

export async function getOrderTracking(req, res) {
  const tracking = await getTracking({ orderId: req.validated.params.id, auth: req.auth });
  res.set('Cache-Control', 'no-store');
  res.status(200).json({ status: 'ok', data: { tracking } });
}

export async function streamOrderTracking(req, res) {
  const orderId = req.validated.params.id;
  // Access is settled before anything is opened, so a refusal is an ordinary JSON error.
  await authorizeTracking({ orderId, auth: req.auth });
  await openTrackingStream({ res, orderId, auth: req.auth });
}
