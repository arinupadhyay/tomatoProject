import crypto from 'node:crypto';
import { getPrismaClient } from '../config/mysql.js';
import { AppError } from '../utils/AppError.js';

const DEFAULT_PROCESSING_LEASE_MS = 30_000;
const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000;

export function hashRequestPayload(payload) {
  const canonical = JSON.stringify(payload ?? {});
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/**
 * Atomically acquires or replays an idempotency record in MySQL.
 *
 * Returns:
 * - { action: 'PROCEED', recordId }
 * - { action: 'REPLAY', responseStatus, responseBody, resourceId }
 *
 * Throws:
 * - 409 IDEMPOTENCY_KEY_MISMATCH if key was reused with a different payload
 * - 409 REQUEST_IN_PROGRESS if another active worker holds the lease
 */
export async function acquireIdempotencyKey({
  scope,
  actorKey = 'SYSTEM',
  idempotencyKey,
  userId = null,
  requestHash,
  processingLeaseMs = DEFAULT_PROCESSING_LEASE_MS,
  retentionMs = DEFAULT_RETENTION_MS,
}) {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }

  const now = new Date();
  const processingExpiresAt = new Date(now.getTime() + processingLeaseMs);
  const expiresAt = new Date(now.getTime() + retentionMs);

  try {
    const created = await prisma.idempotencyRecord.create({
      data: {
        scope,
        actorKey,
        idempotencyKey,
        userId,
        requestHash,
        status: 'PROCESSING',
        processingExpiresAt,
        expiresAt,
      },
      select: { id: true },
    });

    return {
      action: 'PROCEED',
      recordId: created.id,
      leaseExpiresAt: processingExpiresAt,
    };
  } catch (error) {
    if (error?.code !== 'P2002') {
      throw error;
    }
  }

  // Record already exists — inspect and conditionally take over only if expired PROCESSING or FAILED.
  const existing = await prisma.idempotencyRecord.findUnique({
    where: {
      scope_actorKey_idempotencyKey: {
        scope,
        actorKey,
        idempotencyKey,
      },
    },
  });

  if (!existing) {
    throw new AppError('Idempotency state conflict; please retry.', 409, 'REQUEST_IN_PROGRESS');
  }

  if (existing.requestHash && requestHash && existing.requestHash !== requestHash) {
    throw new AppError(
      'Idempotency key was already used with a different request payload.',
      409,
      'IDEMPOTENCY_KEY_MISMATCH',
    );
  }

  if (existing.status === 'COMPLETED') {
    return {
      action: 'REPLAY',
      responseStatus: existing.responseStatus ?? 200,
      responseBody: existing.responseBody,
      resourceId: existing.resourceId,
    };
  }

  // Atomic conditional takeover: only ONE concurrent caller wins affectedRows === 1.
  const takeoverCount = await prisma.$executeRaw`
    UPDATE idempotency_records
    SET status = 'PROCESSING',
        processingExpiresAt = ${processingExpiresAt},
        expiresAt = ${expiresAt},
        updatedAt = NOW(3)
    WHERE id = ${existing.id}
      AND (
        status = 'FAILED'
        OR (status = 'PROCESSING' AND processingExpiresAt <= ${now})
      )
  `;

  if (Number(takeoverCount) !== 1) {
    throw new AppError(
      'A request with this idempotency key is currently in progress.',
      409,
      'REQUEST_IN_PROGRESS',
    );
  }

  return {
    action: 'PROCEED',
    recordId: existing.id,
    leaseExpiresAt: processingExpiresAt,
  };
}

/**
 * Atomically renews an active PROCESSING lease only if the caller still owns
 * the exact `expectedLeaseExpiresAt` timestamp.
 */
export async function renewIdempotencyLease(
  recordId,
  expectedLeaseExpiresAt,
  extensionMs = DEFAULT_PROCESSING_LEASE_MS,
) {
  const prisma = getPrismaClient();
  if (!prisma || !recordId || !expectedLeaseExpiresAt) {
    return { renewed: false, leaseExpiresAt: null };
  }

  let newLeaseExpiresAt = new Date(Date.now() + extensionMs);
  if (newLeaseExpiresAt.getTime() <= expectedLeaseExpiresAt.getTime()) {
    newLeaseExpiresAt = new Date(expectedLeaseExpiresAt.getTime() + 1);
  }

  const result = await prisma.idempotencyRecord.updateMany({
    where: {
      id: recordId,
      status: 'PROCESSING',
      processingExpiresAt: expectedLeaseExpiresAt,
    },
    data: {
      processingExpiresAt: newLeaseExpiresAt,
    },
  });

  if (result.count !== 1) {
    return { renewed: false, leaseExpiresAt: null };
  }

  return { renewed: true, leaseExpiresAt: newLeaseExpiresAt };
}

/**
 * Marks an IdempotencyRecord COMPLETED inside the caller's MySQL transaction (tx)
 * so the business entity and idempotency completion commit atomically.
 * When `expectedLeaseExpiresAt` is supplied, verifies the caller still owns the lease.
 */
export async function completeIdempotencyRecord(
  tx,
  recordId,
  { resourceId = null, responseStatus = 200, responseBody = null, expectedLeaseExpiresAt = null },
) {
  if (expectedLeaseExpiresAt) {
    const updated = await tx.idempotencyRecord.updateMany({
      where: {
        id: recordId,
        status: 'PROCESSING',
        processingExpiresAt: expectedLeaseExpiresAt,
      },
      data: {
        status: 'COMPLETED',
        processingExpiresAt: null,
        resourceId,
        responseStatus,
        responseBody,
      },
    });
    if (updated.count !== 1) {
      throw new AppError(
        'Idempotency processing lease was lost; transaction aborted.',
        409,
        'REQUEST_IN_PROGRESS',
      );
    }
    return;
  }

  await tx.idempotencyRecord.update({
    where: { id: recordId },
    data: {
      status: 'COMPLETED',
      processingExpiresAt: null,
      resourceId,
      responseStatus,
      responseBody,
    },
  });
}

/**
 * Marks an IdempotencyRecord FAILED outside a rolled-back transaction so clients can retry safely.
 * Never overwrites a COMPLETED record, and when `expectedLeaseExpiresAt` is supplied,
 * never clobbers a lease taken over by another worker.
 */
export async function failIdempotencyRecord(recordId, expectedLeaseExpiresAt = null) {
  const prisma = getPrismaClient();
  if (!prisma || !recordId) {
    return;
  }

  await prisma.idempotencyRecord.updateMany({
    where: {
      id: recordId,
      status: 'PROCESSING',
      ...(expectedLeaseExpiresAt ? { processingExpiresAt: expectedLeaseExpiresAt } : {}),
    },
    data: {
      status: 'FAILED',
      processingExpiresAt: null,
    },
  });
}
