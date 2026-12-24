import { Router } from 'express';
import {
  listSessions,
  login,
  logout,
  me,
  refresh,
  register,
  revokeOtherSessions,
  revokeSession,
  switchRole,
} from '../controllers/auth.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { authRateLimiter } from '../middleware/rateLimiter.js';
import { validate } from '../middleware/validate.js';
import {
  loginSchema,
  refreshSchema,
  registerSchema,
  sessionIdParamSchema,
  switchRoleSchema,
} from '../validators/auth.validator.js';

const router = Router();

// Public auth endpoints (strict rate limiting)
router.post('/register', authRateLimiter, validate(registerSchema), register);
router.post('/login', authRateLimiter, validate(loginSchema), login);
router.post('/refresh', authRateLimiter, validate(refreshSchema), refresh);

// Authenticated session & role endpoints
router.post('/logout', authenticate, logout);
router.get('/me', authenticate, me);
router.post('/switch-role', authenticate, validate(switchRoleSchema), switchRole);
router.get('/sessions', authenticate, listSessions);
router.post('/sessions/revoke-others', authenticate, revokeOtherSessions);
router.delete('/sessions/:sessionId', authenticate, validate(sessionIdParamSchema), revokeSession);

export default router;
