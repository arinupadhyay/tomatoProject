import { AppError } from './AppError.js';

// MySQL DECIMAL(10, 2) max is 99,999,999.99 -> 9,999,999,999 paise.
export const MAX_DECIMAL_10_2_PAISE = 9_999_999_999;

/**
 * Validates that a value is a safe, non-negative integer in paise within DECIMAL(10, 2) bounds.
 */
export function assertPaise(value, fieldName = 'amountPaise') {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new AppError(`${fieldName} must be a non-negative integer in paise.`, 400, 'INVALID_MONEY');
  }
  if (value > MAX_DECIMAL_10_2_PAISE) {
    throw new AppError(`${fieldName} exceeds DECIMAL(10, 2) storage limit.`, 400, 'MONEY_OVERFLOW');
  }
  return value;
}

/**
 * Converts integer paise to an exact MySQL DECIMAL(10, 2) string without floating-point math.
 * Example: 19905 -> "199.05", 5 -> "0.05", 0 -> "0.00".
 */
export function paiseToDecimalString(paise, fieldName = 'amountPaise') {
  assertPaise(paise, fieldName);
  const rupees = Math.floor(paise / 100);
  const remainder = paise % 100;
  return `${rupees}.${String(remainder).padStart(2, '0')}`;
}

/**
 * Parses a MySQL DECIMAL(10, 2) string/Prisma Decimal/integer-like string into integer paise
 * using string splitting (never parseFloat).
 */
export function decimalToPaise(value, fieldName = 'amount') {
  if (value === null || value === undefined) {
    throw new AppError(`${fieldName} is required.`, 400, 'INVALID_MONEY');
  }

  const raw = typeof value === 'object' && typeof value.toString === 'function'
    ? value.toString()
    : String(value);
  const trimmed = raw.trim();

  const match = trimmed.match(/^(\d+)(?:\.(\d{1,2}))?$/);
  if (!match) {
    throw new AppError(`${fieldName} must be a valid non-negative decimal with at most 2 decimal places.`, 400, 'INVALID_MONEY');
  }

  const wholePart = Number.parseInt(match[1], 10);
  const fracPadded = (match[2] || '').padEnd(2, '0');
  const fracPart = Number.parseInt(fracPadded, 10);

  const paise = wholePart * 100 + fracPart;
  assertPaise(paise, fieldName);
  return paise;
}

/**
 * Computes percentage of an integer paise amount using BigInt to avoid precision loss,
 * rounding down to whole paise.
 */
export function percentOfPaise(basePaise, percent) {
  assertPaise(basePaise, 'basePaise');
  if (!Number.isInteger(percent) || percent < 0 || percent > 100) {
    throw new AppError('percent must be an integer between 0 and 100.', 400, 'INVALID_PERCENT');
  }
  const result = Number((BigInt(basePaise) * BigInt(percent)) / 100n);
  assertPaise(result, 'percentResultPaise');
  return result;
}
