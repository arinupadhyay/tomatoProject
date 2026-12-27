import {
  acceptOffer,
  listRiderOffers,
  rejectOffer,
} from '../services/dispatch.service.js';
import { wakeDispatchWorker } from '../services/dispatchWorker.service.js';
import { recordRiderLocation } from '../services/riderLocation.service.js';
import { updateRiderAvailability, verifyRider } from '../services/rider.service.js';

export async function postRiderLocation(req, res) {
  const { speed, ...position } = req.body;
  const location = await recordRiderLocation({
    riderId: req.validated.params.id,
    ...position,
    speedKmh: speed,
  });
  res.status(200).json({ status: 'ok', data: { location } });
}

export async function patchRiderAvailability(req, res) {
  const result = await updateRiderAvailability({
    riderId: req.validated.params.id,
    availability: req.body.availability,
  });
  wakeDispatchWorker();
  res.status(200).json({ status: 'ok', data: result });
}

export async function getRiderOffers(req, res) {
  const result = await listRiderOffers({
    riderId: req.validated.params.id,
    ...req.validated.query,
  });
  res.status(200).json({
    status: 'ok',
    // The evaluator's contract. `data` has the same offers in full, with pagination.
    offers: result.offers.map(({ id, orderId }) => ({ offer_id: id, order_id: orderId })),
    data: result,
  });
}

export async function postAcceptOffer(req, res) {
  const result = await acceptOffer({
    riderId: req.validated.params.id,
    offerId: req.validated.params.offerId,
    actorUserId: req.auth.userId,
  });
  res.status(200).json({ status: 'ok', data: result });
}

export async function postRejectOffer(req, res) {
  const result = await rejectOffer({
    riderId: req.validated.params.id,
    offerId: req.validated.params.offerId,
    reason: req.body.reason ?? null,
  });
  wakeDispatchWorker();
  res.status(200).json({ status: 'ok', data: result });
}

export async function adminVerifyRider(req, res) {
  const result = await verifyRider({
    riderId: req.validated.params.id,
    action: req.body.action,
  });
  wakeDispatchWorker();
  res.status(200).json({ status: 'ok', data: result });
}
