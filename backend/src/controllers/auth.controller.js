import {
  getAuthenticatedProfile,
  getSessionsForUser,
  loginUser,
  logoutCurrentSession,
  refreshSession,
  registerUser,
  revokeOtherSessionsForUser,
  revokeSessionForUser,
  switchUserRole,
} from '../services/auth.service.js';

function getClientMetadata(req) {
  return {
    deviceInfo: req.headers['user-agent'] || 'Unknown device',
    ip: req.ip || 'unknown',
  };
}

export async function register(req, res) {
  const { deviceInfo, ip } = getClientMetadata(req);
  const result = await registerUser({ ...req.body, deviceInfo, ip });
  res.status(201).json({ status: 'ok', data: result });
}

export async function login(req, res) {
  const { deviceInfo, ip } = getClientMetadata(req);
  const result = await loginUser({ ...req.body, deviceInfo, ip });
  res.status(200).json({ status: 'ok', data: result });
}

export async function refresh(req, res) {
  const result = await refreshSession({ refreshToken: req.body.refreshToken });
  res.status(200).json({ status: 'ok', data: result });
}

export async function logout(req, res) {
  await logoutCurrentSession(req.auth);
  res.status(200).json({ status: 'ok', message: 'Logged out successfully.' });
}

export async function me(req, res) {
  const user = await getAuthenticatedProfile(req.auth.userId, req.auth.activeRole);
  res.status(200).json({ status: 'ok', data: { user, sessionId: req.auth.sessionId } });
}

export async function switchRole(req, res) {
  const result = await switchUserRole({
    userId: req.auth.userId,
    sessionId: req.auth.sessionId,
    targetRole: req.body.role,
  });
  res.status(200).json({ status: 'ok', data: result });
}

export async function listSessions(req, res) {
  const sessions = await getSessionsForUser(req.auth.userId, req.auth.sessionId);
  res.status(200).json({ status: 'ok', data: { sessions } });
}

export async function revokeSession(req, res) {
  await revokeSessionForUser(req.auth.userId, req.validated.params.sessionId, req.auth);
  res.status(200).json({ status: 'ok', message: 'Session revoked.' });
}

export async function revokeOtherSessions(req, res) {
  const result = await revokeOtherSessionsForUser(req.auth.userId, req.auth.sessionId);
  res.status(200).json({ status: 'ok', data: result });
}
