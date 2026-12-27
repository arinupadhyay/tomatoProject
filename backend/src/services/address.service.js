import { getPrismaClient } from '../config/mysql.js';
import { AppError } from '../utils/AppError.js';

export const MAX_ADDRESSES_PER_CUSTOMER = 20;

function requirePrisma() {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }
  return prisma;
}

function formatAddress(address) {
  return {
    id: address.id,
    label: address.label,
    recipientName: address.recipientName,
    phone: address.phone,
    addressLine1: address.addressLine1,
    addressLine2: address.addressLine2,
    city: address.city,
    state: address.state,
    postalCode: address.postalCode,
    latitude: Number(address.latitude),
    longitude: Number(address.longitude),
    isDefault: address.isDefault,
    createdAt: address.createdAt,
    updatedAt: address.updatedAt,
  };
}

/** The customer's own addresses, the default one first and then the newest. */
export async function listAddresses(userId) {
  const addresses = await requirePrisma().customerAddress.findMany({
    where: { userId },
    orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }],
  });
  return addresses.map(formatAddress);
}

/**
 * Saves an address. The first one becomes the default, and a new default replaces the old one.
 */
export async function createAddress(userId, { isDefault = false, ...fields }) {
  return requirePrisma().$transaction(async (tx) => {
    // Simultaneous requests of one customer run one after the other, so the limit holds and there
    // is never more than one default.
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;

    const count = await tx.customerAddress.count({ where: { userId } });
    if (count >= MAX_ADDRESSES_PER_CUSTOMER) {
      throw new AppError(
        `You can save at most ${MAX_ADDRESSES_PER_CUSTOMER} addresses.`,
        409,
        'ADDRESS_LIMIT_REACHED',
      );
    }

    const makeDefault = isDefault || count === 0;
    if (makeDefault) {
      await tx.customerAddress.updateMany({
        where: { userId, isDefault: true },
        data: { isDefault: false },
      });
    }
    const address = await tx.customerAddress.create({
      data: { ...fields, userId, isDefault: makeDefault },
    });
    return formatAddress(address);
  });
}
