import { askSupport } from '../services/support.service.js';

export async function postSupportQuestion(req, res) {
  const { message, orderId } = req.validated.body;
  const support = await askSupport({ message, orderId, auth: req.auth });
  res.set('Cache-Control', 'no-store');
  res.status(200).json({ status: 'ok', data: { support } });
}
