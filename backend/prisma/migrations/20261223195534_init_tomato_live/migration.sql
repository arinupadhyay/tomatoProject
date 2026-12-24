-- CreateTable
CREATE TABLE `users` (
    `id` CHAR(36) NOT NULL,
    `email` VARCHAR(255) NOT NULL,
    `phone` VARCHAR(20) NOT NULL,
    `fullName` VARCHAR(120) NOT NULL,
    `passwordHash` VARCHAR(255) NOT NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `users_email_key`(`email`),
    UNIQUE INDEX `users_phone_key`(`phone`),
    INDEX `users_isActive_idx`(`isActive`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `user_roles` (
    `id` CHAR(36) NOT NULL,
    `userId` CHAR(36) NOT NULL,
    `role` ENUM('CUSTOMER', 'RIDER', 'RESTAURANT_OWNER', 'ADMIN') NOT NULL,
    `assignedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `user_roles_role_idx`(`role`),
    UNIQUE INDEX `user_roles_userId_role_key`(`userId`, `role`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `restaurants` (
    `id` CHAR(36) NOT NULL,
    `ownerId` CHAR(36) NULL,
    `mongoCatalogId` VARCHAR(64) NULL,
    `name` VARCHAR(160) NOT NULL,
    `slug` VARCHAR(180) NOT NULL,
    `phone` VARCHAR(20) NULL,
    `addressLine` VARCHAR(255) NOT NULL,
    `city` VARCHAR(80) NOT NULL,
    `latitude` DECIMAL(9, 6) NOT NULL,
    `longitude` DECIMAL(9, 6) NOT NULL,
    `isOpen` BOOLEAN NOT NULL DEFAULT true,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `avgPrepTimeMin` INTEGER NOT NULL DEFAULT 20,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `restaurants_mongoCatalogId_key`(`mongoCatalogId`),
    UNIQUE INDEX `restaurants_slug_key`(`slug`),
    INDEX `restaurants_city_isOpen_isActive_idx`(`city`, `isOpen`, `isActive`),
    INDEX `restaurants_ownerId_idx`(`ownerId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `rider_profiles` (
    `id` CHAR(36) NOT NULL,
    `userId` CHAR(36) NOT NULL,
    `vehicleType` ENUM('BICYCLE', 'SCOOTER', 'MOTORBIKE', 'CAR') NOT NULL,
    `vehicleNumber` VARCHAR(32) NULL,
    `availability` ENUM('OFFLINE', 'AVAILABLE', 'BUSY', 'SUSPENDED') NOT NULL DEFAULT 'OFFLINE',
    `maxCapacity` INTEGER NOT NULL DEFAULT 1,
    `activeOrderCount` INTEGER NOT NULL DEFAULT 0,
    `lastSeenAt` DATETIME(3) NULL,
    `isVerified` BOOLEAN NOT NULL DEFAULT false,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `rider_profiles_userId_key`(`userId`),
    INDEX `rider_profiles_availability_isVerified_idx`(`availability`, `isVerified`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `customer_addresses` (
    `id` CHAR(36) NOT NULL,
    `userId` CHAR(36) NOT NULL,
    `label` VARCHAR(60) NOT NULL,
    `recipientName` VARCHAR(120) NULL,
    `phone` VARCHAR(20) NULL,
    `addressLine1` VARCHAR(255) NOT NULL,
    `addressLine2` VARCHAR(255) NULL,
    `city` VARCHAR(80) NOT NULL,
    `state` VARCHAR(80) NOT NULL,
    `postalCode` VARCHAR(20) NOT NULL,
    `latitude` DECIMAL(9, 6) NOT NULL,
    `longitude` DECIMAL(9, 6) NOT NULL,
    `isDefault` BOOLEAN NOT NULL DEFAULT false,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `customer_addresses_userId_isDefault_idx`(`userId`, `isDefault`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `orders` (
    `id` CHAR(36) NOT NULL,
    `orderNumber` VARCHAR(32) NOT NULL,
    `customerId` CHAR(36) NOT NULL,
    `restaurantId` CHAR(36) NOT NULL,
    `deliveryAddressId` CHAR(36) NULL,
    `deliveryAddressSnapshot` VARCHAR(500) NOT NULL,
    `deliveryLat` DECIMAL(9, 6) NOT NULL,
    `deliveryLng` DECIMAL(9, 6) NOT NULL,
    `status` ENUM('PENDING_PAYMENT', 'CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'SEARCHING_RIDER', 'RIDER_ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'FAILED') NOT NULL DEFAULT 'PENDING_PAYMENT',
    `subtotalAmount` DECIMAL(10, 2) NOT NULL,
    `deliveryFee` DECIMAL(10, 2) NOT NULL,
    `taxAmount` DECIMAL(10, 2) NOT NULL,
    `discountAmount` DECIMAL(10, 2) NOT NULL DEFAULT 0,
    `totalAmount` DECIMAL(10, 2) NOT NULL,
    `currency` CHAR(3) NOT NULL DEFAULT 'INR',
    `version` INTEGER NOT NULL DEFAULT 1,
    `placedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `confirmedAt` DATETIME(3) NULL,
    `readyAt` DATETIME(3) NULL,
    `assignedAt` DATETIME(3) NULL,
    `pickedUpAt` DATETIME(3) NULL,
    `deliveredAt` DATETIME(3) NULL,
    `cancelledAt` DATETIME(3) NULL,
    `estimatedDeliveryAt` DATETIME(3) NULL,
    `cancellationReason` VARCHAR(255) NULL,
    `notes` VARCHAR(500) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `orders_orderNumber_key`(`orderNumber`),
    INDEX `orders_customerId_createdAt_idx`(`customerId`, `createdAt`),
    INDEX `orders_restaurantId_createdAt_idx`(`restaurantId`, `createdAt`),
    INDEX `orders_restaurantId_status_createdAt_idx`(`restaurantId`, `status`, `createdAt`),
    INDEX `orders_status_createdAt_idx`(`status`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `order_items` (
    `id` CHAR(36) NOT NULL,
    `orderId` CHAR(36) NOT NULL,
    `menuItemRef` VARCHAR(64) NULL,
    `itemName` VARCHAR(180) NOT NULL,
    `quantity` INTEGER NOT NULL,
    `unitPrice` DECIMAL(10, 2) NOT NULL,
    `lineTotal` DECIMAL(10, 2) NOT NULL,
    `customizationsJson` JSON NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `order_items_orderId_idx`(`orderId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `delivery_offers` (
    `id` CHAR(36) NOT NULL,
    `orderId` CHAR(36) NOT NULL,
    `riderProfileId` CHAR(36) NOT NULL,
    `activeOrderKey` CHAR(36) NULL,
    `status` ENUM('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
    `attemptNumber` INTEGER NOT NULL DEFAULT 1,
    `distanceMeters` INTEGER NULL,
    `offeredAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `expiresAt` DATETIME(3) NOT NULL,
    `respondedAt` DATETIME(3) NULL,
    `rejectionReason` VARCHAR(255) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `delivery_offers_activeOrderKey_key`(`activeOrderKey`),
    INDEX `delivery_offers_status_expiresAt_idx`(`status`, `expiresAt`),
    INDEX `delivery_offers_orderId_status_idx`(`orderId`, `status`),
    INDEX `delivery_offers_riderProfileId_status_expiresAt_idx`(`riderProfileId`, `status`, `expiresAt`),
    UNIQUE INDEX `delivery_offers_id_orderId_riderProfileId_key`(`id`, `orderId`, `riderProfileId`),
    UNIQUE INDEX `delivery_offers_orderId_riderProfileId_attemptNumber_key`(`orderId`, `riderProfileId`, `attemptNumber`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `delivery_assignments` (
    `id` CHAR(36) NOT NULL,
    `orderId` CHAR(36) NOT NULL,
    `riderProfileId` CHAR(36) NOT NULL,
    `acceptedOfferId` CHAR(36) NULL,
    `activeOrderKey` CHAR(36) NULL,
    `status` ENUM('ASSIGNED', 'EN_ROUTE_TO_PICKUP', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'FAILED', 'REASSIGNED') NOT NULL DEFAULT 'ASSIGNED',
    `assignedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `pickedUpAt` DATETIME(3) NULL,
    `deliveredAt` DATETIME(3) NULL,
    `cancelledAt` DATETIME(3) NULL,
    `cancellationReason` VARCHAR(255) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `delivery_assignments_acceptedOfferId_key`(`acceptedOfferId`),
    UNIQUE INDEX `delivery_assignments_activeOrderKey_key`(`activeOrderKey`),
    INDEX `delivery_assignments_orderId_assignedAt_idx`(`orderId`, `assignedAt`),
    INDEX `delivery_assignments_riderProfileId_status_idx`(`riderProfileId`, `status`),
    INDEX `delivery_assignments_riderProfileId_assignedAt_idx`(`riderProfileId`, `assignedAt`),
    UNIQUE INDEX `delivery_assignments_acceptedOfferId_orderId_riderProfileId_key`(`acceptedOfferId`, `orderId`, `riderProfileId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `payments` (
    `id` CHAR(36) NOT NULL,
    `orderId` CHAR(36) NOT NULL,
    `amount` DECIMAL(10, 2) NOT NULL,
    `refundedAmount` DECIMAL(10, 2) NOT NULL DEFAULT 0,
    `currency` CHAR(3) NOT NULL DEFAULT 'INR',
    `method` ENUM('CARD', 'UPI', 'WALLET', 'CASH_ON_DELIVERY', 'NET_BANKING') NOT NULL,
    `status` ENUM('PENDING', 'AUTHORIZED', 'CAPTURED', 'FAILED', 'REFUNDED', 'PARTIALLY_REFUNDED') NOT NULL DEFAULT 'PENDING',
    `provider` VARCHAR(50) NOT NULL,
    `providerPaymentId` VARCHAR(128) NULL,
    `providerEventId` VARCHAR(128) NULL,
    `failureCode` VARCHAR(64) NULL,
    `failureMessage` VARCHAR(255) NULL,
    `paidAt` DATETIME(3) NULL,
    `refundedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `payments_orderId_status_idx`(`orderId`, `status`),
    INDEX `payments_status_createdAt_idx`(`status`, `createdAt`),
    UNIQUE INDEX `payments_provider_providerPaymentId_key`(`provider`, `providerPaymentId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `idempotency_records` (
    `id` CHAR(36) NOT NULL,
    `scope` VARCHAR(64) NOT NULL,
    `actorKey` VARCHAR(64) NOT NULL DEFAULT 'SYSTEM',
    `idempotencyKey` VARCHAR(191) NOT NULL,
    `userId` CHAR(36) NULL,
    `requestHash` CHAR(64) NULL,
    `status` ENUM('PROCESSING', 'COMPLETED', 'FAILED') NOT NULL DEFAULT 'PROCESSING',
    `processingExpiresAt` DATETIME(3) NULL,
    `responseStatus` INTEGER NULL,
    `responseBody` JSON NULL,
    `resourceId` VARCHAR(64) NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `idempotency_records_expiresAt_idx`(`expiresAt`),
    INDEX `idempotency_records_userId_createdAt_idx`(`userId`, `createdAt`),
    UNIQUE INDEX `idempotency_records_scope_actorKey_idempotencyKey_key`(`scope`, `actorKey`, `idempotencyKey`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `user_roles` ADD CONSTRAINT `user_roles_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `restaurants` ADD CONSTRAINT `restaurants_ownerId_fkey` FOREIGN KEY (`ownerId`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `rider_profiles` ADD CONSTRAINT `rider_profiles_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `customer_addresses` ADD CONSTRAINT `customer_addresses_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `orders` ADD CONSTRAINT `orders_customerId_fkey` FOREIGN KEY (`customerId`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `orders` ADD CONSTRAINT `orders_restaurantId_fkey` FOREIGN KEY (`restaurantId`) REFERENCES `restaurants`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `orders` ADD CONSTRAINT `orders_deliveryAddressId_fkey` FOREIGN KEY (`deliveryAddressId`) REFERENCES `customer_addresses`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `order_items` ADD CONSTRAINT `order_items_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `orders`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `delivery_offers` ADD CONSTRAINT `delivery_offers_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `orders`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `delivery_offers` ADD CONSTRAINT `delivery_offers_riderProfileId_fkey` FOREIGN KEY (`riderProfileId`) REFERENCES `rider_profiles`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `delivery_assignments` ADD CONSTRAINT `delivery_assignments_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `orders`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `delivery_assignments` ADD CONSTRAINT `delivery_assignments_riderProfileId_fkey` FOREIGN KEY (`riderProfileId`) REFERENCES `rider_profiles`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `delivery_assignments` ADD CONSTRAINT `delivery_assignments_acceptedOfferId_orderId_riderProfileId_fkey` FOREIGN KEY (`acceptedOfferId`, `orderId`, `riderProfileId`) REFERENCES `delivery_offers`(`id`, `orderId`, `riderProfileId`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `payments` ADD CONSTRAINT `payments_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `orders`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `idempotency_records` ADD CONSTRAINT `idempotency_records_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;


-- AddCheckConstraints
ALTER TABLE `rider_profiles`
  ADD CONSTRAINT `chk_rider_capacity`
  CHECK (
    `maxCapacity` >= 1
    AND `activeOrderCount` >= 0
    AND `activeOrderCount` <= `maxCapacity`
  );

ALTER TABLE `orders`
  ADD CONSTRAINT `chk_order_amounts_non_negative`
  CHECK (
    `subtotalAmount` >= 0
    AND `deliveryFee` >= 0
    AND `taxAmount` >= 0
    AND `discountAmount` >= 0
    AND `totalAmount` >= 0
  );

ALTER TABLE `order_items`
  ADD CONSTRAINT `chk_order_item_values`
  CHECK (
    `quantity` > 0
    AND `unitPrice` >= 0
    AND `lineTotal` >= 0
  );

ALTER TABLE `payments`
  ADD CONSTRAINT `chk_payment_amounts`
  CHECK (
    `amount` > 0
    AND `refundedAmount` >= 0
    AND `refundedAmount` <= `amount`
  );

ALTER TABLE `delivery_offers`
  ADD CONSTRAINT `chk_offer_basics`
  CHECK (
    `attemptNumber` >= 1
    AND `expiresAt` > `offeredAt`
  ),
  ADD CONSTRAINT `chk_offer_active_key`
  CHECK (
    (
      `status` = 'PENDING'
      AND `activeOrderKey` IS NOT NULL
      AND `activeOrderKey` = `orderId`
    )
    OR
    (
      `status` IN ('ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED')
      AND `activeOrderKey` IS NULL
    )
  );

ALTER TABLE `delivery_assignments`
  ADD CONSTRAINT `chk_assignment_active_key`
  CHECK (
    (
      `status` IN ('ASSIGNED', 'EN_ROUTE_TO_PICKUP', 'PICKED_UP', 'OUT_FOR_DELIVERY')
      AND `activeOrderKey` IS NOT NULL
      AND `activeOrderKey` = `orderId`
    )
    OR
    (
      `status` IN ('DELIVERED', 'CANCELLED', 'FAILED', 'REASSIGNED')
      AND `activeOrderKey` IS NULL
    )
  );
