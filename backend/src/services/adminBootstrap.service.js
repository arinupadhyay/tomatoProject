import { getPrismaClient } from '../config/mysql.js';
import { AppError } from '../utils/AppError.js';
import { hashPassword } from '../utils/password.js';

/**
 * Creates the first admin account. Only for scripts/create-admin.js: there is no HTTP route for it,
 * and there must not be one.
 *
 * It refuses if any admin exists, or if the email or phone is taken. It never gives an existing
 * account more rights.
 */
export async function createFirstAdmin({ email, phone, fullName, password }) {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }
  const passwordHash = await hashPassword(password);
  try {
    return await prisma.$transaction(
      async (tx) => {
        // Locks every admin row and the gap a new one would go into, so of two simultaneous runs
        // only one can insert. The other is rolled back by the database as a deadlock.
        const admins = await tx.$queryRaw`SELECT id FROM user_roles WHERE role = 'ADMIN' FOR UPDATE`;
        if (admins.length > 0) {
          throw new AppError('An admin already exists. Nothing was changed.', 409, 'ADMIN_EXISTS');
        }
        const taken = await tx.user.count({ where: { OR: [{ email }, { phone }] } });
        if (taken > 0) {
          throw new AppError(
            'An account with this email or phone already exists. Nothing was changed.',
            409,
            'ACCOUNT_EXISTS',
          );
        }
        return tx.user.create({
          data: { email, phone, fullName, passwordHash, roles: { create: { role: 'ADMIN' } } },
          select: { id: true, email: true },
        });
      },
      { isolationLevel: 'Serializable' }, // the gap lock needs at least REPEATABLE READ
    );
  } catch (err) {
    if (['P2002', 'P2034'].includes(err?.code) || /deadlock/i.test(err?.message ?? '')) {
      throw new AppError(
        'Another run changed the accounts at the same time. Nothing was changed by this one.',
        409,
        'ADMIN_BOOTSTRAP_CONFLICT',
      );
    }
    throw err;
  }
}
