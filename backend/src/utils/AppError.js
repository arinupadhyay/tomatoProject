/**
 * Custom error class for expected HTTP errors handled by errorHandler middleware.
 */
export class AppError extends Error {
  constructor(message, statusCode = 500, code = null, details = undefined) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code || AppError.defaultCodeForStatus(statusCode);
    if (details !== undefined) {
      this.details = details;
    }
  }

  static defaultCodeForStatus(statusCode) {
    const map = {
      400: 'BAD_REQUEST',
      401: 'UNAUTHORIZED',
      403: 'FORBIDDEN',
      404: 'NOT_FOUND',
      409: 'CONFLICT',
      422: 'UNPROCESSABLE_ENTITY',
      429: 'RATE_LIMITED',
    };
    return map[statusCode] || 'INTERNAL_ERROR';
  }
}
