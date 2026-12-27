import { createAddress, listAddresses } from '../services/address.service.js';

export async function getAddresses(req, res) {
  const addresses = await listAddresses(req.auth.userId);
  res.set('Cache-Control', 'no-store');
  res.status(200).json({ status: 'ok', data: { addresses } });
}

export async function postAddress(req, res) {
  const address = await createAddress(req.auth.userId, req.validated.body);
  res.status(201).json({ status: 'ok', data: { address } });
}
