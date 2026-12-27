import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { getPrismaClient } from '../config/mysql.js';
import { MenuCategory, MenuItem, RestaurantCatalog } from '../models/index.js';
import { computeCurrentlyOpen } from './discovery.service.js';
import {
  RELEASE_TX_OPTIONS,
  getAssignmentView,
  releaseDispatchInTx,
} from './dispatch.service.js';
import { cancelOpenRoutingJobsInTx, initializeOrderEtaInTx } from './eta.service.js';
import {
  acquireIdempotencyKey,
  completeIdempotencyRecord,
  failIdempotencyRecord,
  hashRequestPayload,
  renewIdempotencyLease,
} from './idempotency.service.js';
import { publishOrderChange } from './trackingEvents.service.js';
import { AppError } from '../utils/AppError.js';
import { calculateMenuItemPrice } from '../utils/menuPricing.js';
import {
  decimalToPaise,
  paiseToDecimalString,
} from '../utils/money.js';
import {
  ORDER_PRICING_CONFIG,
  computeDistanceMeters,
  computeOrderTotalsPaise,
  validateCoordinates,
} from '../utils/orderPricing.js';
import {
  ORDER_STATUS,
  assertOrderTransition,
  evaluateCancellationPolicy,
} from '../utils/orderStateMachine.js';
import { PAYMENT_STATUS } from '../utils/paymentStateMachine.js';

function requirePrisma() {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }
  return prisma;
}

function requireMongoReady() {
  if (mongoose.connection.readyState !== 1) {
    throw new AppError(
      'Catalog database (MongoDB) is temporarily unavailable.',
      503,
      'MONGODB_UNAVAILABLE',
    );
  }
}

/** The whole address. orders.deliveryAddressSnapshot fits every field at its full length. */
function formatAddressSnapshot(address) {
  const parts = [
    address.label ? `[${address.label}]` : null,
    address.recipientName || null,
    address.addressLine1,
    address.addressLine2 || null,
    address.city,
    address.state,
    address.postalCode,
  ].filter(Boolean);
  return parts.join(', ');
}

function generateOrderNumber() {
  const ts = Date.now().toString(36).toUpperCase();
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `TM-${ts}-${rand}`.slice(0, 32);
}

function buildCustomizationsSnapshot(menuItem, selectedOptionIds) {
  if (!Array.isArray(selectedOptionIds) || selectedOptionIds.length === 0) {
    return [];
  }
  const groups = Array.isArray(menuItem.customizationGroups) ? menuItem.customizationGroups : [];
  const lookup = new Map();
  for (const group of groups) {
    for (const opt of group.options || []) {
      lookup.set(opt.optionId, {
        groupId: group.groupId,
        groupName: group.name,
        optionId: opt.optionId,
        optionName: opt.name,
        priceDeltaPaise: opt.priceDeltaPaise,
      });
    }
  }
  return selectedOptionIds.map((id) => lookup.get(id)).filter(Boolean);
}

function formatDecimalMoney(value) {
  if (value === null || value === undefined) return '0.00';
  return paiseToDecimalString(decimalToPaise(value));
}

export function formatPaymentSummary(payment) {
  if (!payment) return null;
  return {
    id: payment.id,
    method: payment.method,
    status: payment.status,
    amount: formatDecimalMoney(payment.amount),
    refundedAmount: formatDecimalMoney(payment.refundedAmount),
    currency: payment.currency,
    paidAt: payment.paidAt ?? null,
    refundedAt: payment.refundedAt ?? null,
    createdAt: payment.createdAt,
  };
}

export function formatRefundRequestSummary(reqRecord) {
  if (!reqRecord) return null;
  return {
    id: reqRecord.id,
    type: reqRecord.type,
    status: reqRecord.status,
    amount: formatDecimalMoney(reqRecord.amount),
    reason: reqRecord.reason,
    createdAt: reqRecord.createdAt,
  };
}

export function formatOrder(order) {
  return {
    id: order.id,
    orderNumber: order.orderNumber,
    customerId: order.customerId,
    restaurantId: order.restaurantId,
    restaurant: order.restaurant
      ? {
          id: order.restaurant.id,
          name: order.restaurant.name,
          slug: order.restaurant.slug,
          city: order.restaurant.city,
        }
      : undefined,
    deliveryAddressId: order.deliveryAddressId ?? null,
    deliveryAddressSnapshot: order.deliveryAddressSnapshot,
    deliveryLat: order.deliveryLat?.toString(),
    deliveryLng: order.deliveryLng?.toString(),
    status: order.status,
    subtotalAmount: formatDecimalMoney(order.subtotalAmount),
    deliveryFee: formatDecimalMoney(order.deliveryFee),
    platformFee: formatDecimalMoney(order.platformFee),
    taxAmount: formatDecimalMoney(order.taxAmount),
    discountAmount: formatDecimalMoney(order.discountAmount),
    totalAmount: formatDecimalMoney(order.totalAmount),
    cancellationFee: formatDecimalMoney(order.cancellationFee),
    currency: order.currency,
    notes: order.notes ?? null,
    placedAt: order.placedAt,
    confirmedAt: order.confirmedAt ?? null,
    preparingAt: order.preparingAt ?? null,
    readyAt: order.readyAt ?? null,
    deliveredAt: order.deliveredAt ?? null,
    cancelledAt: order.cancelledAt ?? null,
    cancelledByUserId: order.cancelledByUserId ?? null,
    cancelledByRole: order.cancelledByRole ?? null,
    cancellationReason: order.cancellationReason ?? null,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    items: Array.isArray(order.items)
      ? order.items.map((item) => ({
          id: item.id,
          menuItemRef: item.menuItemRef ?? null,
          itemName: item.itemName,
          variantId: item.variantId ?? null,
          variantName: item.variantName ?? null,
          quantity: item.quantity,
          unitPrice: formatDecimalMoney(item.unitPrice),
          unitDiscount: formatDecimalMoney(item.unitDiscount),
          lineTotal: formatDecimalMoney(item.lineTotal),
          customizations: item.customizationsJson ?? [],
        }))
      : undefined,
    payments: Array.isArray(order.payments)
      ? order.payments.map(formatPaymentSummary)
      : undefined,
    refundRequests: Array.isArray(order.refundRequests)
      ? order.refundRequests.map(formatRefundRequestSummary)
      : undefined,
    statusHistory: Array.isArray(order.statusHistory)
      ? order.statusHistory.map((h) => ({
          id: h.id,
          fromStatus: h.fromStatus ?? null,
          toStatus: h.toStatus,
          actorRole: h.actorRole,
          reason: h.reason ?? null,
          createdAt: h.createdAt,
        }))
      : undefined,
  };
}

/**
 * Evaluates authoritative MySQL + MongoDB state and computes an integer-paise
 * itemized quote without creating any reservation or database writes.
 */
async function buildAuthoritativeQuote({
  customerId,
  restaurantId,
  deliveryAddressId,
  items,
  notes = null,
  now = new Date(),
}) {
  const prisma = requirePrisma();
  requireMongoReady();

  const address = deliveryAddressId
    ? await prisma.customerAddress.findUnique({ where: { id: deliveryAddressId } })
    : await prisma.customerAddress.findFirst({
        where: { userId: customerId },
        orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }],
      });
  if (!address) {
    throw new AppError('Delivery address not found.', 404, 'ADDRESS_NOT_FOUND');
  }
  if (address.userId !== customerId) {
    throw new AppError('You do not have permission to use this delivery address.', 403, 'FORBIDDEN');
  }

  const restaurant = await prisma.restaurant.findUnique({
    where: { id: restaurantId },
  });
  if (!restaurant) {
    throw new AppError('Restaurant not found.', 404, 'RESTAURANT_NOT_FOUND');
  }

  const catalog = await RestaurantCatalog.findOne({ restaurantId }).lean();
  const isOpenNow = computeCurrentlyOpen(restaurant, catalog?.operatingHours || [], now);
  if (!isOpenNow) {
    throw new AppError(
      'Restaurant is currently closed or unavailable for orders.',
      409,
      'RESTAURANT_UNAVAILABLE',
    );
  }

  const uniqueMenuItemIds = [...new Set(items.map((i) => i.menuItemId))];
  const menuItems = await MenuItem.find({
    _id: { $in: uniqueMenuItemIds },
    restaurantId,
    isDeleted: false,
  }).lean();

  const menuItemMap = new Map(menuItems.map((m) => [m._id.toString(), m]));

  const categoryIds = [...new Set(menuItems.map((m) => m.categoryId?.toString()).filter(Boolean))];
  const activeCategories = categoryIds.length > 0
    ? await MenuCategory.find({
        _id: { $in: categoryIds },
        restaurantId,
        isDeleted: false,
        isActive: true,
      })
        .select({ _id: 1 })
        .lean()
    : [];
  const activeCategoryIds = new Set(activeCategories.map((c) => c._id.toString()));

  const lineItems = [];
  for (const inputItem of items) {
    const menuItem = menuItemMap.get(inputItem.menuItemId);
    if (!menuItem) {
      throw new AppError(
        `Menu item ${inputItem.menuItemId} was not found for this restaurant.`,
        404,
        'MENU_ITEM_NOT_FOUND',
      );
    }

    if (!activeCategoryIds.has(menuItem.categoryId?.toString())) {
      throw new AppError(
        `Menu item "${menuItem.name}" belongs to an inactive or unavailable category.`,
        409,
        'MENU_ITEM_UNAVAILABLE',
      );
    }

    const pricing = calculateMenuItemPrice({
      item: menuItem,
      variantId: inputItem.variantId ?? null,
      selectedOptionIds: inputItem.selectedOptionIds ?? [],
      quantity: inputItem.quantity,
      now,
    });

    const selectedVariant = pricing.variantId
      ? (menuItem.variants || []).find((v) => v.variantId === pricing.variantId) || null
      : null;
    const customizationsSnapshot = buildCustomizationsSnapshot(
      menuItem,
      inputItem.selectedOptionIds ?? [],
    );

    lineItems.push({
      menuItemRef: menuItem._id.toString(),
      itemName: menuItem.name,
      variantId: pricing.variantId,
      variantName: selectedVariant ? selectedVariant.name : null,
      quantity: pricing.quantity,
      unitPricePaise: pricing.unitGrossPaise,
      unitDiscountPaise: pricing.unitDiscountPaise,
      unitFinalPaise: pricing.unitFinalPaise,
      lineTotalPaise: pricing.lineTotalPaise,
      customizations: customizationsSnapshot,
    });
  }

  const restCoords = validateCoordinates(
    restaurant.latitude,
    restaurant.longitude,
    'restaurant',
  );
  const addrCoords = validateCoordinates(
    address.latitude,
    address.longitude,
    'delivery address',
  );

  const distanceMeters = computeDistanceMeters(
    restCoords.lat,
    restCoords.lng,
    addrCoords.lat,
    addrCoords.lng,
  );

  const totalsPaise = computeOrderTotalsPaise({ lineItems, distanceMeters });

  return {
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      slug: restaurant.slug,
      city: restaurant.city,
      avgPrepTimeMin: restaurant.avgPrepTimeMin,
    },
    deliveryAddress: {
      id: address.id,
      snapshot: formatAddressSnapshot(address),
      latitude: address.latitude.toString(),
      longitude: address.longitude.toString(),
    },
    distanceMeters,
    notes: notes ?? null,
    lineItems,
    totalsPaise,
    quotedAt: now,
  };
}

export async function quoteOrder({
  customerId,
  restaurantId,
  deliveryAddressId,
  items,
  notes = null,
}) {
  const quote = await buildAuthoritativeQuote({
    customerId,
    restaurantId,
    deliveryAddressId,
    items,
    notes,
  });

  return {
    isReservation: false,
    currency: 'INR',
    quotedAt: quote.quotedAt.toISOString(),
    restaurant: quote.restaurant,
    deliveryAddress: quote.deliveryAddress,
    distanceMeters: quote.distanceMeters,
    items: quote.lineItems.map((line) => ({
      menuItemId: line.menuItemRef,
      itemName: line.itemName,
      variantId: line.variantId,
      variantName: line.variantName,
      quantity: line.quantity,
      unitPricePaise: line.unitPricePaise,
      unitDiscountPaise: line.unitDiscountPaise,
      unitFinalPaise: line.unitFinalPaise,
      lineTotalPaise: line.lineTotalPaise,
      unitPrice: paiseToDecimalString(line.unitPricePaise),
      unitDiscount: paiseToDecimalString(line.unitDiscountPaise),
      lineTotal: paiseToDecimalString(line.lineTotalPaise),
      customizations: line.customizations,
    })),
    breakdown: {
      subtotalAmountPaise: quote.totalsPaise.subtotalAmountPaise,
      discountAmountPaise: quote.totalsPaise.discountAmountPaise,
      netSubtotalPaise: quote.totalsPaise.netSubtotalPaise,
      deliveryFeePaise: quote.totalsPaise.deliveryFeePaise,
      platformFeePaise: quote.totalsPaise.platformFeePaise,
      taxAmountPaise: quote.totalsPaise.taxAmountPaise,
      totalAmountPaise: quote.totalsPaise.totalAmountPaise,
      subtotalAmount: paiseToDecimalString(quote.totalsPaise.subtotalAmountPaise),
      discountAmount: paiseToDecimalString(quote.totalsPaise.discountAmountPaise),
      deliveryFee: paiseToDecimalString(quote.totalsPaise.deliveryFeePaise),
      platformFee: paiseToDecimalString(quote.totalsPaise.platformFeePaise),
      taxAmount: paiseToDecimalString(quote.totalsPaise.taxAmountPaise),
      totalAmount: paiseToDecimalString(quote.totalsPaise.totalAmountPaise),
    },
  };
}

export async function createOrder({
  customerId,
  idempotencyKey,
  restaurantId,
  deliveryAddressId,
  items,
  notes = null,
  paymentMethod,
  processingLeaseMs = 30_000,
}) {
  if (!idempotencyKey || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
    throw new AppError('Idempotency-Key header is required.', 400, 'IDEMPOTENCY_KEY_REQUIRED');
  }
  const normalizedKey = idempotencyKey.trim();
  if (normalizedKey.length > 128) {
    throw new AppError('Idempotency-Key must not exceed 128 characters.', 400, 'INVALID_IDEMPOTENCY_KEY');
  }

  const prisma = requirePrisma();
  const requestHash = hashRequestPayload({
    restaurantId,
    deliveryAddressId,
    items,
    notes: notes ?? null,
    paymentMethod,
  });

  const acq = await acquireIdempotencyKey({
    scope: 'ORDER_CREATE',
    actorKey: customerId,
    idempotencyKey: normalizedKey,
    userId: customerId,
    requestHash,
    processingLeaseMs,
  });

  if (acq.action === 'REPLAY') {
    return {
      replayed: true,
      statusCode: acq.responseStatus,
      data: acq.responseBody,
    };
  }

  let currentLeaseExpiresAt = acq.leaseExpiresAt;
  let leaseLost = false;
  let renewalInFlight = Promise.resolve();
  const heartbeatIntervalMs = Math.max(50, Math.floor(processingLeaseMs / 3));

  const heartbeatTimer = setInterval(() => {
    if (leaseLost) return;
    renewalInFlight = renewalInFlight
      .then(async () => {
        if (leaseLost) return;
        const renewed = await renewIdempotencyLease(
          acq.recordId,
          currentLeaseExpiresAt,
          processingLeaseMs,
        );
        if (!renewed.renewed) {
          leaseLost = true;
        } else {
          currentLeaseExpiresAt = renewed.leaseExpiresAt;
        }
      })
      .catch(() => {
        // Best-effort heartbeat; final ownership is enforced inside completeIdempotencyRecord.
      });
  }, heartbeatIntervalMs);
  heartbeatTimer.unref();

  try {
    const now = new Date();
    const quote = await buildAuthoritativeQuote({
      customerId,
      restaurantId,
      deliveryAddressId,
      items,
      notes,
      now,
    });

    clearInterval(heartbeatTimer);
    await renewalInFlight;
    if (leaseLost) {
      throw new AppError(
        'Idempotency processing lease expired before checkout completed.',
        409,
        'REQUEST_IN_PROGRESS',
      );
    }

    const isCod = paymentMethod === 'CASH_ON_DELIVERY';
    const initialStatus = isCod ? ORDER_STATUS.CONFIRMED : ORDER_STATUS.PENDING_PAYMENT;
    const orderNumber = generateOrderNumber();

    const responseData = await prisma.$transaction(async (tx) => {
      const order = await tx.order.create({
        data: {
          orderNumber,
          customerId,
          restaurantId,
          deliveryAddressId: quote.deliveryAddress.id,
          deliveryAddressSnapshot: quote.deliveryAddress.snapshot,
          deliveryLat: quote.deliveryAddress.latitude,
          deliveryLng: quote.deliveryAddress.longitude,
          status: initialStatus,
          subtotalAmount: paiseToDecimalString(quote.totalsPaise.subtotalAmountPaise),
          deliveryFee: paiseToDecimalString(quote.totalsPaise.deliveryFeePaise),
          platformFee: paiseToDecimalString(quote.totalsPaise.platformFeePaise),
          taxAmount: paiseToDecimalString(quote.totalsPaise.taxAmountPaise),
          discountAmount: paiseToDecimalString(quote.totalsPaise.discountAmountPaise),
          totalAmount: paiseToDecimalString(quote.totalsPaise.totalAmountPaise),
          cancellationFee: '0.00',
          currency: 'INR',
          placedAt: now,
          confirmedAt: isCod ? now : null,
          notes: quote.notes,
          items: {
            create: quote.lineItems.map((line) => ({
              menuItemRef: line.menuItemRef,
              itemName: line.itemName,
              variantId: line.variantId,
              variantName: line.variantName,
              quantity: line.quantity,
              unitPrice: paiseToDecimalString(line.unitPricePaise),
              unitDiscount: paiseToDecimalString(line.unitDiscountPaise),
              lineTotal: paiseToDecimalString(line.lineTotalPaise),
              customizationsJson: line.customizations,
            })),
          },
        },
        include: {
          items: true,
          restaurant: {
            select: {
              id: true,
              name: true,
              slug: true,
              city: true,
              latitude: true,
              longitude: true,
              avgPrepTimeMin: true,
            },
          },
        },
      });

      const payment = await tx.payment.create({
        data: {
          orderId: order.id,
          amount: paiseToDecimalString(quote.totalsPaise.totalAmountPaise),
          refundedAmount: '0.00',
          currency: 'INR',
          method: paymentMethod,
          status: PAYMENT_STATUS.PENDING,
          provider: isCod ? 'cod' : env.paymentProvider,
        },
      });

      const history = await tx.orderStatusHistory.create({
        data: {
          orderId: order.id,
          fromStatus: null,
          toStatus: initialStatus,
          actorUserId: customerId,
          actorRole: 'CUSTOMER',
          reason: isCod ? 'Order placed (Cash on Delivery)' : 'Order placed (awaiting payment)',
          metadataJson: {
            paymentMethod,
            totalAmountPaise: quote.totalsPaise.totalAmountPaise,
          },
        },
      });

      // Online orders get their ETA only once payment confirms them (payment.service.js).
      if (isCod) {
        await initializeOrderEtaInTx(tx, { order, restaurant: order.restaurant, now });
      }

      const formatted = {
        order: formatOrder({
          ...order,
          payments: [payment],
          statusHistory: [history],
        }),
      };

      await completeIdempotencyRecord(tx, acq.recordId, {
        resourceId: order.id,
        responseStatus: 201,
        responseBody: formatted,
        expectedLeaseExpiresAt: currentLeaseExpiresAt,
      });

      return formatted;
    });

    return {
      replayed: false,
      statusCode: 201,
      data: responseData,
    };
  } catch (err) {
    clearInterval(heartbeatTimer);
    await renewalInFlight.catch(() => {});
    if (!leaseLost) {
      await failIdempotencyRecord(acq.recordId, currentLeaseExpiresAt);
    }
    throw err;
  } finally {
    clearInterval(heartbeatTimer);
  }
}

const ORDER_ALLOWED_ROLES = new Set(['CUSTOMER', 'ADMIN', 'RESTAURANT_OWNER']);
const ORDER_ALLOWED_STAFF_ROLES = new Set(['MANAGER', 'ORDER_OPERATOR']);

export async function resolveRestaurantActorAccess(prisma, restaurantId, auth) {
  if (auth.activeRole !== 'RESTAURANT_OWNER') {
    return null;
  }

  const restaurant = await prisma.restaurant.findUnique({
    where: { id: restaurantId },
    select: { id: true, ownerId: true },
  });
  if (!restaurant) {
    return null;
  }
  if (restaurant.ownerId === auth.userId) {
    return { actorType: 'RESTAURANT', staffRole: null };
  }
  const staff = await prisma.restaurantStaff.findUnique({
    where: {
      restaurantId_userId: {
        restaurantId,
        userId: auth.userId,
      },
    },
    select: { isActive: true, staffRole: true },
  });
  if (staff && staff.isActive && ORDER_ALLOWED_STAFF_ROLES.has(staff.staffRole)) {
    return { actorType: 'RESTAURANT', staffRole: staff.staffRole };
  }
  return null;
}

export async function listOrders({ auth, page = 1, limit = 20, status, restaurantId }) {
  if (!auth || !ORDER_ALLOWED_ROLES.has(auth.activeRole)) {
    throw new AppError('Insufficient role permissions for this action.', 403, 'FORBIDDEN');
  }

  const prisma = requirePrisma();
  const where = {};

  if (status) {
    where.status = status;
  }

  if (auth.activeRole === 'CUSTOMER') {
    where.customerId = auth.userId;
    if (restaurantId) {
      where.restaurantId = restaurantId;
    }
  } else if (auth.activeRole === 'ADMIN') {
    if (restaurantId) {
      where.restaurantId = restaurantId;
    }
  } else if (auth.activeRole === 'RESTAURANT_OWNER') {
    // Restaurant owner or authorized staff (MANAGER / ORDER_OPERATOR) listing orders
    if (!restaurantId) {
      throw new AppError(
        'restaurantId query parameter is required for restaurant order listing.',
        400,
        'RESTAURANT_ID_REQUIRED',
      );
    }
    const access = await resolveRestaurantActorAccess(prisma, restaurantId, auth);
    if (!access) {
      throw new AppError('You do not have permission to view orders for this restaurant.', 403, 'FORBIDDEN');
    }
    where.restaurantId = restaurantId;
  }

  const skip = (page - 1) * limit;
  const [total, orders] = await Promise.all([
    prisma.order.count({ where }),
    prisma.order.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: {
        restaurant: { select: { id: true, name: true, slug: true, city: true } },
        items: true,
        payments: { orderBy: { createdAt: 'desc' } },
      },
    }),
  ]);

  return {
    orders: orders.map(formatOrder),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

/**
 * What a rider sees of an order while they are delivering it: the same field names as other roles
 * get, without account IDs, refunds, history or payment references.
 */
async function getOrderForAssignedRider({ orderId, auth }) {
  const prisma = requirePrisma();
  // activeOrderKey is cleared when a delivery ends or is released, which ends this access too.
  const assignment = await prisma.deliveryAssignment.findUnique({
    where: { activeOrderKey: orderId },
    select: { id: true, riderProfile: { select: { userId: true } } },
  });
  if (assignment?.riderProfile.userId !== auth.userId) {
    // Same answer for an unknown order, so order IDs can't be probed.
    throw new AppError('You do not have permission to access this order.', 403, 'FORBIDDEN');
  }

  const [row, view] = await Promise.all([
    prisma.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: { select: { id: true, name: true, slug: true, city: true } },
        items: true,
        payments: { orderBy: { createdAt: 'desc' }, take: 1 },
      },
    }),
    getAssignmentView(assignment.id),
  ]);
  const order = formatOrder(row);
  const [payment] = order.payments;
  return {
    order: {
      ...view.order,
      restaurantId: order.restaurantId,
      restaurant: order.restaurant,
      items: order.items,
      totalAmount: order.totalAmount,
      currency: order.currency,
      // Tells the rider whether to collect cash.
      payment: payment ? { method: payment.method, status: payment.status } : null,
      placedAt: order.placedAt,
      readyAt: order.readyAt,
    },
    assignment: view.assignment,
  };
}

export async function getOrderById({ orderId, auth }) {
  if (auth?.activeRole === 'RIDER') {
    return getOrderForAssignedRider({ orderId, auth });
  }
  if (!auth || !ORDER_ALLOWED_ROLES.has(auth.activeRole)) {
    throw new AppError('Insufficient role permissions for this action.', 403, 'FORBIDDEN');
  }

  const prisma = requirePrisma();

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      restaurant: { select: { id: true, name: true, slug: true, city: true, ownerId: true } },
      items: true,
      payments: { orderBy: { createdAt: 'desc' } },
      refundRequests: { orderBy: { createdAt: 'desc' } },
      statusHistory: { orderBy: { createdAt: 'asc' } },
    },
  });

  if (!order) {
    throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');
  }

  if (auth.activeRole === 'ADMIN') {
    return { order: formatOrder(order) };
  }

  if (auth.activeRole === 'CUSTOMER') {
    if (order.customerId !== auth.userId) {
      throw new AppError('You do not have permission to access this order.', 403, 'FORBIDDEN');
    }
    return { order: formatOrder(order) };
  }

  if (auth.activeRole === 'RESTAURANT_OWNER') {
    const restAccess = await resolveRestaurantActorAccess(prisma, order.restaurantId, auth);
    if (!restAccess) {
      throw new AppError('You do not have permission to access this order.', 403, 'FORBIDDEN');
    }
    return { order: formatOrder(order) };
  }

  throw new AppError('Insufficient role permissions for this action.', 403, 'FORBIDDEN');
}

export async function cancelOrder({
  orderId,
  auth,
  reason = 'Cancellation requested',
  cancellationFeePaise,
}) {
  if (!auth || !ORDER_ALLOWED_ROLES.has(auth.activeRole)) {
    throw new AppError('Insufficient role permissions for this action.', 403, 'FORBIDDEN');
  }

  const prisma = requirePrisma();

  if (cancellationFeePaise !== undefined && auth.activeRole !== 'ADMIN') {
    throw new AppError('Only ADMIN may override cancellation fees.', 403, 'FORBIDDEN');
  }

  let baseActorType;
  if (auth.activeRole === 'CUSTOMER') {
    baseActorType = 'CUSTOMER';
  } else if (auth.activeRole === 'ADMIN') {
    baseActorType = 'ADMIN';
  } else if (auth.activeRole === 'RESTAURANT_OWNER') {
    baseActorType = 'RESTAURANT';
  } else {
    throw new AppError('Insufficient role permissions for this action.', 403, 'FORBIDDEN');
  }

  const now = new Date();

  const result = await prisma.$transaction(async (tx) => {
    const orderRows = await tx.$queryRaw`
      SELECT id, customerId, restaurantId, status, totalAmount, version
      FROM orders
      WHERE id = ${orderId}
      FOR UPDATE
    `;

    const lockedOrder = orderRows[0];
    if (!lockedOrder) {
      throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');
    }

    if (baseActorType === 'CUSTOMER') {
      if (lockedOrder.customerId !== auth.userId) {
        throw new AppError('You do not have permission to cancel this order.', 403, 'FORBIDDEN');
      }
    } else if (baseActorType === 'RESTAURANT') {
      const restAccess = await resolveRestaurantActorAccess(tx, lockedOrder.restaurantId, auth);
      if (
        !restAccess ||
        (restAccess.staffRole && !['MANAGER', 'ORDER_OPERATOR'].includes(restAccess.staffRole))
      ) {
        throw new AppError('You do not have permission to cancel this order.', 403, 'FORBIDDEN');
      }
    }

    const paymentRows = await tx.$queryRaw`
      SELECT id, status, method, amount, refundedAmount
      FROM payments
      WHERE orderId = ${orderId}
      ORDER BY createdAt DESC
      LIMIT 1
      FOR UPDATE
    `;
    const lockedPayment = paymentRows[0] || null;

    const targetStatus =
      baseActorType === 'ADMIN' &&
      (lockedOrder.status === ORDER_STATUS.PICKED_UP ||
        lockedOrder.status === ORDER_STATUS.OUT_FOR_DELIVERY)
        ? ORDER_STATUS.FAILED
        : ORDER_STATUS.CANCELLED;
    const totalAmountPaise = decimalToPaise(lockedOrder.totalAmount, 'totalAmount');
    const capturedPaise = lockedPayment ? decimalToPaise(lockedPayment.amount, 'payment.amount') : 0;
    const alreadyRefundedPaise = lockedPayment
      ? decimalToPaise(lockedPayment.refundedAmount, 'payment.refundedAmount')
      : 0;

    const policy = evaluateCancellationPolicy({
      orderStatus: lockedOrder.status,
      totalAmountPaise,
      actorType: baseActorType,
      targetStatus,
      configuredPostPrepFeePaise: ORDER_PRICING_CONFIG.postPrepCancellationFeePaise,
      adminFeeOverridePaise: baseActorType === 'ADMIN' ? (cancellationFeePaise ?? null) : null,
      paymentMethod: lockedPayment?.method ?? null,
      paymentStatus: lockedPayment?.status ?? null,
      capturedPaise,
      alreadyRefundedPaise,
    });

    assertOrderTransition(lockedOrder.status, policy.targetStatus);

    const updated = await tx.order.updateMany({
      where: {
        id: orderId,
        version: lockedOrder.version,
        status: lockedOrder.status,
      },
      data: {
        status: policy.targetStatus,
        cancelledAt: now,
        cancelledByUserId: auth.userId,
        cancelledByRole: auth.activeRole,
        cancellationReason: reason,
        cancellationFee: paiseToDecimalString(policy.cancellationFeePaise),
        version: { increment: 1 },
      },
    });

    if (updated.count !== 1) {
      throw new AppError('Order state changed concurrently; please retry.', 409, 'ORDER_CONFLICT');
    }

    await tx.orderStatusHistory.create({
      data: {
        orderId,
        fromStatus: lockedOrder.status,
        toStatus: policy.targetStatus,
        actorUserId: auth.userId,
        actorRole: auth.activeRole,
        reason,
        metadataJson: {
          cancellationFeePaise: policy.cancellationFeePaise,
          refundPaise: policy.refundPaise,
          refundType: policy.refundType,
        },
      },
    });

    await releaseDispatchInTx(tx, {
      orderId,
      targetStatus: policy.targetStatus,
      reason,
      now,
    });

    await cancelOpenRoutingJobsInTx(tx, {
      orderId,
      reason: `Order became ${policy.targetStatus}.`,
      now,
    });

    let refundRequest = null;
    if (policy.refundType !== null && policy.refundPaise > 0 && lockedPayment) {
      refundRequest = await tx.refundRequest.create({
        data: {
          orderId,
          paymentId: lockedPayment.id,
          type: policy.refundType,
          idempotencyKey: `cancel:${orderId}:${lockedPayment.id}:${policy.refundType}`,
          amount: paiseToDecimalString(policy.refundPaise),
          reason,
          status: 'PENDING',
        },
      });
    }

    const updatedOrder = await tx.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: { select: { id: true, name: true, slug: true, city: true } },
        items: true,
        payments: { orderBy: { createdAt: 'desc' } },
        refundRequests: { orderBy: { createdAt: 'desc' } },
        statusHistory: { orderBy: { createdAt: 'asc' } },
      },
    });

    return {
      order: formatOrder(updatedOrder),
      refundRequest: formatRefundRequestSummary(refundRequest),
    };
  }, RELEASE_TX_OPTIONS);

  void publishOrderChange(orderId);
  return result;
}
