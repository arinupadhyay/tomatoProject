import argon2 from 'argon2';

const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 65536, // 64 MiB
  timeCost: 3,
  parallelism: 1,
};

/**
 * Hashes a plain-text password using Argon2id.
 */
export async function hashPassword(plainPassword) {
  return argon2.hash(plainPassword, ARGON2_OPTIONS);
}

/**
 * Verifies a plain-text password against a stored Argon2id hash.
 */
export async function verifyPassword(storedHash, plainPassword) {
  if (!storedHash || !plainPassword) {
    return false;
  }

  try {
    return await argon2.verify(storedHash, plainPassword);
  } catch {
    return false;
  }
}
