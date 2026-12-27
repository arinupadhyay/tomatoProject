import { env } from '../config/env.js';
import { AppError } from '../utils/AppError.js';

/**
 * Handles requests that do not match any defined route.
 */
export function notFoundHandler(req, res, next) {
  next(new AppError(`Route not found: ${req.method} ${req.originalUrl}`, 404, 'ROUTE_NOT_FOUND'));
}

/**
 * Normalizes known framework, validation, JWT, and Prisma errors into safe AppErrors
 * without exposing database internals, credentials, or stack traces.
 */
function normalizeError(err) {
  if (err instanceof AppError) {
    return err;
  }

  // Malformed JSON request body from express.json()
  if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err?.status === 400)) {
    return new AppError('Invalid JSON payload.', 400, 'INVALID_JSON');
  }

  // Payload too large
  if (err?.type === 'entity.too.large') {
    return new AppError('Request payload is too large.', 413, 'PAYLOAD_TOO_LARGE');
  }

  // Zod validation error
  if (err?.name === 'ZodError' && Array.isArray(err.issues)) {
    const details = err.issues.map((issue) => ({
      field: issue.path.join('.') || 'body',
      message: issue.message,
    }));
    return new AppError('Request validation failed.', 400, 'VALIDATION_ERROR', details);
  }

  // JWT errors
  if (err?.name === 'TokenExpiredError') {
    return new AppError('Authentication token has expired.', 401, 'TOKEN_EXPIRED');
  }
  if (err?.name === 'JsonWebTokenError' || err?.name === 'NotBeforeError') {
    return new AppError('Invalid authentication token.', 401, 'INVALID_TOKEN');
  }

  // Mongoose validation & cast errors
  if (err?.name === 'ValidationError') {
    return new AppError('Catalog data validation failed.', 400, 'VALIDATION_ERROR');
  }
  if (err?.name === 'CastError') {
    return new AppError('Invalid identifier format.', 400, 'INVALID_ID');
  }
  if (err?.code === 11000) {
    return new AppError('A record with this unique value already exists.', 409, 'UNIQUE_CONSTRAINT_VIOLATION');
  }

  // Prisma known request errors
  if (err?.name === 'PrismaClientKnownRequestError') {
    if (err.code === 'P2002') {
      return new AppError('A record with this unique value already exists.', 409, 'UNIQUE_CONSTRAINT_VIOLATION');
    }
    if (err.code === 'P2025') {
      return new AppError('Requested resource was not found.', 404, 'NOT_FOUND');
    }
    if (err.code === 'P2003') {
      return new AppError('Referenced resource does not exist.', 400, 'FOREIGN_KEY_VIOLATION');
    }
  }

  // An unexpected message can hold SQL, file paths or host names, so only a developer sees it.
  const showMessage = ['development', 'test'].includes(env.nodeEnv);
  return new AppError(
    showMessage ? err?.message || 'Something went wrong' : 'Internal server error',
    err?.statusCode || 500,
    'INTERNAL_ERROR',
  );
}

/**
 * Centralised Express error-handling middleware.
 */
// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  const normalized = normalizeError(err);

  if (normalized.statusCode >= 500) {
    console.error(`[Error] ${req.method} ${req.originalUrl} -> ${err?.name || 'Error'}: ${err?.message || 'Unknown'}`);
    // Stack traces stay in the server log and are never sent, whatever NODE_ENV is.
    if (!(err instanceof AppError) && err?.stack) {
      console.error(err.stack);
    }
  }

  const response = {
    status: 'error',
    code: normalized.code,
    message: normalized.message,
  };

  if (normalized.details) {
    response.details = normalized.details;
  }

  res.status(normalized.statusCode).json(response);
}
