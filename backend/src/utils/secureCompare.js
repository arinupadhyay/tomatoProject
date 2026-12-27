import crypto from 'node:crypto';

const digest = (value) => crypto.createHash('sha256').update(value).digest();

/**
 * Compares a caller's secret or signature with the expected one in constant time. Hashing first
 * gives timingSafeEqual two inputs of equal length, which it otherwise throws on.
 */
export function secretsMatch(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) {
    return false;
  }
  return crypto.timingSafeEqual(digest(provided), digest(expected));
}
