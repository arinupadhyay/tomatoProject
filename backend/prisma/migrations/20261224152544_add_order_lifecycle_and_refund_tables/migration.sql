-- AlterTable
ALTER TABLE `order_items` ADD COLUMN `unitDiscount` DECIMAL(10, 2) NOT NULL DEFAULT 0,
    ADD COLUMN `variantId` VARCHAR(64) NULL,
    ADD COLUMN `variantName` VARCHAR(80) NULL;

-- AlterTable
ALTER TABLE `orders` ADD COLUMN `cancellationFee` DECIMAL(10, 2) NOT NULL DEFAULT 0,
    ADD COLUMN `cancelledByRole` VARCHAR(32) NULL,
    ADD COLUMN `cancelledByUserId` CHAR(36) NULL,
    ADD COLUMN `platformFee` DECIMAL(10, 2) NOT NULL DEFAULT 0,
    ADD COLUMN `preparingAt` DATETIME(3) NULL;

-- AlterTable
ALTER TABLE `payments` ADD COLUMN `providerOrderId` VARCHAR(128) NULL,
    ADD COLUMN `version` INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE `refund_requests` (
    `id` CHAR(36) NOT NULL,
    `orderId` CHAR(36) NOT NULL,
    `paymentId` CHAR(36) NOT NULL,
    `type` ENUM('REFUND', 'VOID_RELEASE') NOT NULL DEFAULT 'REFUND',
    `idempotencyKey` VARCHAR(191) NOT NULL,
    `amount` DECIMAL(10, 2) NOT NULL,
    `reason` VARCHAR(255) NOT NULL,
    `status` ENUM('PENDING', 'PROCESSING', 'SUCCEEDED', 'FAILED', 'EXHAUSTED') NOT NULL DEFAULT 'PENDING',
    `providerRefundId` VARCHAR(128) NULL,
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `maxAttempts` INTEGER NOT NULL DEFAULT 5,
    `processingExpiresAt` DATETIME(3) NULL,
    `nextRetryAt` DATETIME(3) NULL,
    `lastError` VARCHAR(255) NULL,
    `processedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `refund_requests_idempotencyKey_key`(`idempotencyKey`),
    INDEX `refund_requests_status_processingExpiresAt_nextRetryAt_idx`(`status`, `processingExpiresAt`, `nextRetryAt`),
    INDEX `refund_requests_paymentId_status_idx`(`paymentId`, `status`),
    INDEX `refund_requests_orderId_createdAt_idx`(`orderId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `order_status_history` (
    `id` CHAR(36) NOT NULL,
    `orderId` CHAR(36) NOT NULL,
    `fromStatus` ENUM('PENDING_PAYMENT', 'CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'SEARCHING_RIDER', 'RIDER_ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'FAILED') NULL,
    `toStatus` ENUM('PENDING_PAYMENT', 'CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'SEARCHING_RIDER', 'RIDER_ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'FAILED') NOT NULL,
    `actorUserId` CHAR(36) NULL,
    `actorRole` VARCHAR(32) NOT NULL,
    `reason` VARCHAR(255) NULL,
    `metadataJson` JSON NULL,
    `outboxSyncedToMongo` BOOLEAN NOT NULL DEFAULT false,
    `outboxAttempts` INTEGER NOT NULL DEFAULT 0,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `order_status_history_orderId_createdAt_idx`(`orderId`, `createdAt`),
    INDEX `order_status_history_outboxSyncedToMongo_createdAt_idx`(`outboxSyncedToMongo`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `payments_provider_providerOrderId_idx` ON `payments`(`provider`, `providerOrderId`);

-- AddForeignKey
ALTER TABLE `refund_requests` ADD CONSTRAINT `refund_requests_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `orders`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `refund_requests` ADD CONSTRAINT `refund_requests_paymentId_fkey` FOREIGN KEY (`paymentId`) REFERENCES `payments`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `order_status_history` ADD CONSTRAINT `order_status_history_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `orders`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;


-- AddCheckConstraints
ALTER TABLE `orders`
  ADD CONSTRAINT `chk_order_extra_amounts_non_negative`
  CHECK (
    `platformFee` >= 0
    AND `cancellationFee` >= 0
  );

ALTER TABLE `order_items`
  ADD CONSTRAINT `chk_order_item_discount_non_negative`
  CHECK (
    `unitDiscount` >= 0
  );

ALTER TABLE `refund_requests`
  ADD CONSTRAINT `chk_refund_request_values`
  CHECK (
    `amount` > 0
    AND `attempts` >= 0
    AND `maxAttempts` >= 1
  );
