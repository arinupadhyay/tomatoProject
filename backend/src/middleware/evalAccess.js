import { env, getEvalConfigProblem } from '../config/env.js';
import { AppError } from '../utils/AppError.js';
import { secretsMatch } from '../utils/secureCompare.js';
import { notFoundHandler } from './errorHandler.js';

/**
 * Guards evaluation-only routes. Unless evaluation mode is on and safely configured, they answer
 * like a route that does not exist.
 *
 * The evaluator sends no secret, so the X-Eval-Secret header is optional. The right one adds the
 * evaluation admin to the answer, and a wrong one is refused.
 */
export function requireEvalAccess(req, res, next) {
  if (!env.evalModeEnabled || getEvalConfigProblem()) {
    return notFoundHandler(req, res, next);
  }
  const secret = req.get('X-Eval-Secret');
  if (secret !== undefined) {
    if (!secretsMatch(secret, env.evalSecret)) {
      return next(new AppError('Invalid evaluation secret.', 401, 'INVALID_EVAL_SECRET'));
    }
    res.locals.evalSecretVerified = true;
  }
  return next();
}
