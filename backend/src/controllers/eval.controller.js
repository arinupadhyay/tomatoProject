import { wakeDispatchWorker } from '../services/dispatchWorker.service.js';
import { provisionEvalActors } from '../services/evalActors.service.js';

export async function postEvalActors(req, res) {
  const result = await provisionEvalActors({
    ...req.body,
    includeAdmin: res.locals.evalSecretVerified === true,
    deviceInfo: req.headers['user-agent'] || 'Unknown device',
    ip: req.ip || 'unknown',
  });
  wakeDispatchWorker();
  res.set('Cache-Control', 'no-store');
  const { riders, restaurants, customers } = result;
  res.status(200).json({
    status: 'ok',
    // The evaluator's contract. `data` has the same actors with menus, addresses and positions.
    riders: riders.map(({ id, token, capacity }) => ({ id, token, capacity })),
    restaurants: restaurants.map(({ id, token }) => ({ id, token })),
    customers: customers.map(({ id, token }) => ({ id, token })),
    data: result,
  });
}
