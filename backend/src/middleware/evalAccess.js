import { env, getEvalConfigProblem } from '../config/env.js';
import { AppError } from '../utils/AppError.js';
import { secretsMatch } from '../utils/secureCompare.js';
import { notFoundHandler } from './errorHandler.js';

/**
 * Guards evaluation-only routes. Unless evaluation mode is on and safely configured, they answer
 * like a route that does not exist. Otherwise the X-Eval-Secret header is required.
 */
export function requireEvalAccess(req, res, next) {
  if (!env.evalModeEnabled || getEvalConfigProblem()) {
    return notFoundHandler(req, res, next);
  }
  if (!secretsMatch(req.get('X-Eval-Secret'), env.evalSecret)) {
    return next(new AppError('Invalid evaluation secret.', 401, 'INVALID_EVAL_SECRET'));
  }
  return next();
}
