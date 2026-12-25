-- AlterTable
ALTER TABLE `orders` ADD COLUMN `etaCalculatedAt` DATETIME(3) NULL,
    ADD COLUMN `etaIsApproximate` BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN `etaSource` VARCHAR(48) NULL,
    ADD COLUMN `initialEstimatedDeliveryAt` DATETIME(3) NULL,
    ADD COLUMN `routeCalculatedAt` DATETIME(3) NULL,
    ADD COLUMN `routeDistanceMeters` INTEGER NULL,
    ADD COLUMN `routeDurationSeconds` INTEGER NULL,
    ADD COLUMN `routeIsApproximate` BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN `routePolyline` TEXT NULL,
    ADD COLUMN `routeSource` VARCHAR(32) NULL;

-- CreateTable
CREATE TABLE `order_eta_history` (
    `id` CHAR(36) NOT NULL,
    `orderId` CHAR(36) NOT NULL,
    `estimatedDeliveryAt` DATETIME(3) NOT NULL,
    `etaMinutes` INTEGER NOT NULL,
    `remainingPrepSeconds` INTEGER NOT NULL,
    `dispatchAllowanceSeconds` INTEGER NOT NULL,
    `riderToRestaurantSeconds` INTEGER NOT NULL DEFAULT 0,
    `pickupBufferSeconds` INTEGER NOT NULL,
    `restaurantToCustomerSeconds` INTEGER NOT NULL,
    `etaSource` VARCHAR(48) NOT NULL,
    `routeSource` VARCHAR(32) NOT NULL,
    `isApproximate` BOOLEAN NOT NULL DEFAULT true,
    `triggerStatus` ENUM('PENDING_PAYMENT', 'CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'SEARCHING_RIDER', 'RIDER_ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'FAILED') NOT NULL,
    `orderVersion` INTEGER NOT NULL,
    `isInitial` BOOLEAN NOT NULL DEFAULT false,
    `calculatedAt` DATETIME(3) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `order_eta_history_orderId_createdAt_id_idx`(`orderId`, `createdAt`, `id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `order_routing_jobs` (
    `id` CHAR(36) NOT NULL,
    `orderId` CHAR(36) NOT NULL,
    `idempotencyKey` VARCHAR(191) NOT NULL,
    `expectedStatus` ENUM('PENDING_PAYMENT', 'CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'SEARCHING_RIDER', 'RIDER_ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'FAILED') NOT NULL,
    `expectedVersion` INTEGER NOT NULL,
    `originLat` DECIMAL(9, 6) NOT NULL,
    `originLng` DECIMAL(9, 6) NOT NULL,
    `destLat` DECIMAL(9, 6) NOT NULL,
    `destLng` DECIMAL(9, 6) NOT NULL,
    `travelMode` VARCHAR(24) NOT NULL DEFAULT 'TWO_WHEELER',
    `routingPreference` VARCHAR(24) NOT NULL DEFAULT 'TRAFFIC_AWARE',
    `status` ENUM('PENDING', 'PROCESSING', 'SUCCEEDED', 'FAILED', 'EXHAUSTED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `maxAttempts` INTEGER NOT NULL DEFAULT 4,
    `processingExpiresAt` DATETIME(3) NULL,
    `nextRetryAt` DATETIME(3) NULL,
    `lastError` VARCHAR(255) NULL,
    `processedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `order_routing_jobs_idempotencyKey_key`(`idempotencyKey`),
    INDEX `order_routing_jobs_status_processingExpiresAt_nextRetryAt_idx`(`status`, `processingExpiresAt`, `nextRetryAt`),
    INDEX `order_routing_jobs_orderId_createdAt_idx`(`orderId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `order_status_history_orderId_createdAt_id_idx` ON `order_status_history`(`orderId`, `createdAt`, `id`);

-- AddForeignKey
ALTER TABLE `order_eta_history` ADD CONSTRAINT `order_eta_history_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `orders`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `order_routing_jobs` ADD CONSTRAINT `order_routing_jobs_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `orders`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;


-- AddCheckConstraints
ALTER TABLE `orders`
  ADD CONSTRAINT `chk_order_route_metrics_non_negative`
  CHECK (
    (`routeDistanceMeters` IS NULL OR `routeDistanceMeters` >= 0)
    AND (`routeDurationSeconds` IS NULL OR `routeDurationSeconds` >= 0)
  );

ALTER TABLE `order_eta_history`
  ADD CONSTRAINT `chk_order_eta_history_durations_non_negative`
  CHECK (
    `etaMinutes` >= 0
    AND `remainingPrepSeconds` >= 0
    AND `dispatchAllowanceSeconds` >= 0
    AND `riderToRestaurantSeconds` >= 0
    AND `pickupBufferSeconds` >= 0
    AND `restaurantToCustomerSeconds` >= 0
  );

ALTER TABLE `order_routing_jobs`
  ADD CONSTRAINT `chk_order_routing_job_attempts`
  CHECK (
    `attempts` >= 0
    AND `maxAttempts` > 0
    AND `attempts` <= `maxAttempts`
  );
