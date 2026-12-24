import crypto from 'node:crypto';
import { getPrismaClient } from '../config/mysql.js';
import { AppError } from '../utils/AppError.js';
import { isRestaurantDiscoverable, syncRestaurantCatalog } from './catalogSync.service.js';

function requirePrisma() {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }
  return prisma;
}

function buildSlugBase(name) {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 140);
  return base || 'restaurant';
}

async function generateUniqueSlug(prisma, name) {
  const base = buildSlugBase(name);
  const existing = await prisma.restaurant.findUnique({
    where: { slug: base },
    select: { id: true },
  });
  if (!existing) {
    return base;
  }
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${base}-${suffix}`;
}

export function formatRestaurant(restaurant) {
  return {
    id: restaurant.id,
    ownerId: restaurant.ownerId,
    mongoCatalogId: restaurant.mongoCatalogId,
    name: restaurant.name,
    slug: restaurant.slug,
    phone: restaurant.phone,
    addressLine: restaurant.addressLine,
    city: restaurant.city,
    latitude: Number(restaurant.latitude),
    longitude: Number(restaurant.longitude),
    isOpen: restaurant.isOpen,
    isActive: restaurant.isActive,
    isDiscoverable: isRestaurantDiscoverable(restaurant),
    verificationStatus: restaurant.verificationStatus,
    verifiedAt: restaurant.verifiedAt,
    rejectionReason: restaurant.rejectionReason,
    temporaryClosedUntil: restaurant.temporaryClosedUntil,
    closureReason: restaurant.closureReason,
    catalogSyncStatus: restaurant.catalogSyncStatus,
    avgPrepTimeMin: restaurant.avgPrepTimeMin,
    createdAt: restaurant.createdAt,
    updatedAt: restaurant.updatedAt,
  };
}

/**
 * Submits a new restaurant application.
 * Always starts with verificationStatus = PENDING_REVIEW, isActive = false, isOpen = false.
 */
export async function submitRestaurantApplication({
  ownerId,
  name,
  phone,
  addressLine,
  city,
  latitude,
  longitude,
  avgPrepTimeMin,
}) {
  const prisma = requirePrisma();

  const restaurant = await prisma.$transaction(async (tx) => {
    // Lock the owner's User row to serialize concurrent applications from the same owner.
    // Different owners do not block each other.
    const lockedUsers = await tx.$queryRaw`
      SELECT id FROM users WHERE id = ${ownerId} FOR UPDATE
    `;
    if (!lockedUsers || lockedUsers.length === 0) {
      throw new AppError('Owner user not found.', 404, 'USER_NOT_FOUND');
    }

    const duplicate = await tx.restaurant.findFirst({
      where: {
        ownerId,
        name,
        addressLine,
        city,
        verificationStatus: { in: ['PENDING_REVIEW', 'APPROVED'] },
      },
      select: { id: true },
    });

    if (duplicate) {
      throw new AppError(
        'You already have a pending or approved application for this restaurant.',
        409,
        'DUPLICATE_RESTAURANT_APPLICATION',
      );
    }

    const pendingCount = await tx.restaurant.count({
      where: { ownerId, verificationStatus: 'PENDING_REVIEW' },
    });
    if (pendingCount >= 5) {
      throw new AppError(
        'Maximum pending restaurant applications reached.',
        429,
        'TOO_MANY_PENDING_APPLICATIONS',
      );
    }

    const baseData = {
      ownerId,
      name,
      phone: phone || null,
      addressLine,
      city,
      latitude,
      longitude,
      avgPrepTimeMin,
      verificationStatus: 'PENDING_REVIEW',
      isActive: false,
      isOpen: false,
      catalogSyncStatus: 'PENDING',
    };

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const slug =
        attempt === 0
          ? await generateUniqueSlug(tx, name)
          : `${buildSlugBase(name)}-${crypto.randomBytes(4).toString('hex')}`;
      try {
        return await tx.restaurant.create({
          data: { ...baseData, slug },
        });
      } catch (error) {
        if (error?.code === 'P2002' && attempt < 2) {
          continue;
        }
        throw error;
      }
    }

    throw new AppError('Could not allocate a unique restaurant slug.', 409, 'SLUG_CONFLICT');
  });

  const catalogSync = await syncRestaurantCatalog(restaurant);
  return {
    restaurant: formatRestaurant(restaurant),
    catalogSync,
  };
}

/**
 * Lists all restaurants owned by or staffed by the authenticated user.
 */
export async function listMyRestaurants(userId) {
  const prisma = requirePrisma();

  const [owned, staffAssignments] = await Promise.all([
    prisma.restaurant.findMany({
      where: { ownerId: userId },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.restaurantStaff.findMany({
      where: { userId, isActive: true },
      include: { restaurant: true },
      orderBy: { createdAt: 'desc' },
    }),
  ]);

  const ownedFormatted = owned.map((r) => ({
    ...formatRestaurant(r),
    accessRole: 'OWNER',
  }));

  const ownedIds = new Set(owned.map((r) => r.id));
  const staffedFormatted = staffAssignments
    .filter((s) => !ownedIds.has(s.restaurantId))
    .map((s) => ({
      ...formatRestaurant(s.restaurant),
      accessRole: s.staffRole,
    }));

  return [...ownedFormatted, ...staffedFormatted];
}

/**
 * Admin-only verification workflow.
 * APPROVE atomically activates the restaurant and grants RESTAURANT_OWNER without duplicates.
 */
export async function verifyRestaurant({ restaurantId, adminUserId, action, rejectionReason }) {
  const prisma = requirePrisma();

  const updated = await prisma.$transaction(async (tx) => {
    // Row-level lock serializes concurrent admin verification actions on the same restaurant.
    const locked = await tx.$queryRaw`
      SELECT id, ownerId, verificationStatus
      FROM restaurants
      WHERE id = ${restaurantId}
      FOR UPDATE
    `;
    const existing = locked?.[0];
    if (!existing) {
      throw new AppError('Restaurant not found.', 404, 'RESTAURANT_NOT_FOUND');
    }

    if (action === 'APPROVE') {
      if (existing.verificationStatus !== 'PENDING_REVIEW' && existing.verificationStatus !== 'SUSPENDED') {
        throw new AppError(
          `Cannot approve restaurant in ${existing.verificationStatus} state.`,
          409,
          'INVALID_VERIFICATION_TRANSITION',
        );
      }
      if (!existing.ownerId) {
        throw new AppError(
          'Cannot approve a restaurant without an assigned owner.',
          400,
          'OWNER_REQUIRED',
        );
      }

      const approved = await tx.restaurant.update({
        where: { id: restaurantId },
        data: {
          verificationStatus: 'APPROVED',
          isActive: true,
          verifiedAt: new Date(),
          verifiedByUserId: adminUserId,
          rejectionReason: null,
          catalogSyncStatus: 'PENDING',
        },
      });

      // Duplicate-safe atomic role grant inside the same MySQL transaction.
      await tx.userRole.upsert({
        where: {
          userId_role: {
            userId: existing.ownerId,
            role: 'RESTAURANT_OWNER',
          },
        },
        update: {},
        create: {
          userId: existing.ownerId,
          role: 'RESTAURANT_OWNER',
        },
      });

      return approved;
    }

    if (action === 'REJECT') {
      if (existing.verificationStatus !== 'PENDING_REVIEW') {
        throw new AppError(
          `Cannot reject restaurant in ${existing.verificationStatus} state.`,
          409,
          'INVALID_VERIFICATION_TRANSITION',
        );
      }
      return tx.restaurant.update({
        where: { id: restaurantId },
        data: {
          verificationStatus: 'REJECTED',
          isActive: false,
          isOpen: false,
          verifiedByUserId: adminUserId,
          rejectionReason,
          catalogSyncStatus: 'PENDING',
        },
      });
    }

    // SUSPEND
    if (existing.verificationStatus !== 'APPROVED') {
      throw new AppError(
        `Cannot suspend restaurant in ${existing.verificationStatus} state.`,
        409,
        'INVALID_VERIFICATION_TRANSITION',
      );
    }
    return tx.restaurant.update({
      where: { id: restaurantId },
      data: {
        verificationStatus: 'SUSPENDED',
        isActive: false,
        isOpen: false,
        verifiedByUserId: adminUserId,
        rejectionReason,
        catalogSyncStatus: 'PENDING',
      },
    });
  });

  const catalogSync = await syncRestaurantCatalog(updated);
  return {
    restaurant: formatRestaurant(updated),
    catalogSync,
  };
}

/**
 * Updates authoritative restaurant profile fields in MySQL and triggers catalog sync.
 */
export async function updateRestaurantProfile(restaurantId, data) {
  const prisma = requirePrisma();

  // Explicit allowlist prevents mass assignment even if called outside HTTP layer.
  const updateData = { catalogSyncStatus: 'PENDING' };
  if (data.name !== undefined) updateData.name = data.name;
  if (data.phone !== undefined) updateData.phone = data.phone;
  if (data.addressLine !== undefined) updateData.addressLine = data.addressLine;
  if (data.city !== undefined) updateData.city = data.city;
  if (data.latitude !== undefined) updateData.latitude = data.latitude;
  if (data.longitude !== undefined) updateData.longitude = data.longitude;
  if (data.avgPrepTimeMin !== undefined) updateData.avgPrepTimeMin = data.avgPrepTimeMin;

  const updated = await prisma.restaurant.update({
    where: { id: restaurantId },
    data: updateData,
  });

  const catalogSync = await syncRestaurantCatalog(updated);
  return {
    restaurant: formatRestaurant(updated),
    catalogSync,
  };
}

/**
 * Updates manual availability (isOpen) and temporary closure state.
 * Enforces that unverified or inactive restaurants can never be opened.
 */
export async function updateRestaurantStatus(restaurant, { isOpen, temporaryClosedUntil, closureReason }) {
  const prisma = requirePrisma();

  if (isOpen === true && !isRestaurantDiscoverable(restaurant)) {
    throw new AppError(
      'Restaurant cannot be opened before admin verification and activation.',
      403,
      'RESTAURANT_NOT_VERIFIED',
    );
  }

  const updateData = { catalogSyncStatus: 'PENDING' };
  if (isOpen !== undefined) updateData.isOpen = isOpen;
  if (temporaryClosedUntil !== undefined) {
    updateData.temporaryClosedUntil = temporaryClosedUntil ? new Date(temporaryClosedUntil) : null;
  }
  if (closureReason !== undefined) updateData.closureReason = closureReason;

  const updated = await prisma.restaurant.update({
    where: { id: restaurant.id },
    data: updateData,
  });

  const catalogSync = await syncRestaurantCatalog(updated);
  return {
    restaurant: formatRestaurant(updated),
    catalogSync,
  };
}

/**
 * Lists all staff members assigned to a specific restaurant.
 */
export async function listRestaurantStaff(restaurantId) {
  const prisma = requirePrisma();
  const rows = await prisma.restaurantStaff.findMany({
    where: { restaurantId },
    include: {
      user: {
        select: { id: true, email: true, phone: true, fullName: true, isActive: true },
      },
    },
    orderBy: { createdAt: 'asc' },
  });

  return rows.map((row) => ({
    id: row.id,
    restaurantId: row.restaurantId,
    userId: row.userId,
    staffRole: row.staffRole,
    isActive: row.isActive,
    invitedByUserId: row.invitedByUserId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    user: row.user,
  }));
}

/**
 * Assigns or updates a staff member for a restaurant (scoped strictly to restaurantId).
 */
export async function assignRestaurantStaff({
  restaurant,
  invitedByUserId,
  actorAccess,
  userId,
  email,
  staffRole,
}) {
  const prisma = requirePrisma();

  // Only restaurant OWNER or ADMIN may assign MANAGERs (prevents peer-manager escalation).
  if (actorAccess?.type === 'STAFF' && staffRole === 'MANAGER') {
    throw new AppError(
      'Only the restaurant owner or an admin can assign a Manager.',
      403,
      'STAFF_ESCALATION_FORBIDDEN',
    );
  }

  const targetUser = await prisma.user.findUnique({
    where: userId ? { id: userId } : { email },
    select: { id: true, email: true, phone: true, fullName: true, isActive: true },
  });

  if (!targetUser) {
    throw new AppError('Target user not found.', 404, 'USER_NOT_FOUND');
  }
  if (!targetUser.isActive) {
    throw new AppError('Cannot assign an inactive user as restaurant staff.', 400, 'USER_INACTIVE');
  }
  if (restaurant.ownerId === targetUser.id) {
    throw new AppError(
      'The restaurant owner already has full access and cannot be added as staff.',
      400,
      'OWNER_CANNOT_BE_STAFF',
    );
  }
  if (targetUser.id === invitedByUserId && actorAccess?.type === 'STAFF') {
    throw new AppError('You cannot modify your own staff assignment.', 403, 'SELF_STAFF_EDIT_FORBIDDEN');
  }

  return prisma.$transaction(async (tx) => {
    // Lock parent restaurant row to serialize concurrent staff assignments and prevent
    // InnoDB gap-lock deadlocks / check-then-act races on MANAGER protection.
    await tx.$queryRaw`
      SELECT id FROM restaurants WHERE id = ${restaurant.id} FOR UPDATE
    `;

    const existingAssignment = await tx.restaurantStaff.findUnique({
      where: {
        restaurantId_userId: {
          restaurantId: restaurant.id,
          userId: targetUser.id,
        },
      },
    });

    if (existingAssignment?.staffRole === 'MANAGER' && actorAccess?.type === 'STAFF') {
      throw new AppError(
        'Only the restaurant owner or an admin can modify a Manager assignment.',
        403,
        'STAFF_ESCALATION_FORBIDDEN',
      );
    }

    return tx.restaurantStaff.upsert({
      where: {
        restaurantId_userId: {
          restaurantId: restaurant.id,
          userId: targetUser.id,
        },
      },
      update: {
        staffRole,
        isActive: true,
        invitedByUserId,
      },
      create: {
        restaurantId: restaurant.id,
        userId: targetUser.id,
        staffRole,
        isActive: true,
        invitedByUserId,
      },
      include: {
        user: {
          select: { id: true, email: true, phone: true, fullName: true, isActive: true },
        },
      },
    });
  });
}

/**
 * Updates a staff assignment scoped to restaurantId.
 */
export async function updateRestaurantStaff(restaurantId, staffId, data, { actorAccess, actorUserId }) {
  const prisma = requirePrisma();
  const existing = await prisma.restaurantStaff.findFirst({
    where: { id: staffId, restaurantId },
  });

  if (!existing) {
    throw new AppError('Staff assignment not found for this restaurant.', 404, 'STAFF_NOT_FOUND');
  }

  if (actorAccess?.type === 'STAFF') {
    if (existing.userId === actorUserId) {
      throw new AppError('You cannot modify your own staff assignment.', 403, 'SELF_STAFF_EDIT_FORBIDDEN');
    }
    if (existing.staffRole === 'MANAGER' || data.staffRole === 'MANAGER') {
      throw new AppError(
        'Only the restaurant owner or an admin can modify Manager roles.',
        403,
        'STAFF_ESCALATION_FORBIDDEN',
      );
    }
  }

  const updateData = {};
  if (data.staffRole !== undefined) updateData.staffRole = data.staffRole;
  if (data.isActive !== undefined) updateData.isActive = data.isActive;

  return prisma.restaurantStaff.update({
    where: { id: existing.id },
    data: updateData,
    include: {
      user: {
        select: { id: true, email: true, phone: true, fullName: true, isActive: true },
      },
    },
  });
}

/**
 * Removes a staff assignment scoped to restaurantId.
 */
export async function removeRestaurantStaff(restaurantId, staffId, { actorAccess, actorUserId }) {
  const prisma = requirePrisma();
  const existing = await prisma.restaurantStaff.findFirst({
    where: { id: staffId, restaurantId },
  });

  if (!existing) {
    throw new AppError('Staff assignment not found for this restaurant.', 404, 'STAFF_NOT_FOUND');
  }

  if (actorAccess?.type === 'STAFF') {
    if (existing.userId === actorUserId) {
      throw new AppError('You cannot remove your own staff assignment.', 403, 'SELF_STAFF_EDIT_FORBIDDEN');
    }
    if (existing.staffRole === 'MANAGER') {
      throw new AppError(
        'Only the restaurant owner or an admin can remove a Manager.',
        403,
        'STAFF_ESCALATION_FORBIDDEN',
      );
    }
  }

  await prisma.restaurantStaff.delete({
    where: { id: existing.id },
  });
}
