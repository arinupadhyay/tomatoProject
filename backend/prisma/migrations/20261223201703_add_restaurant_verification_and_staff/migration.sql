-- AlterTable
ALTER TABLE `restaurants` ADD COLUMN `catalogSyncAttempts` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `catalogSyncError` VARCHAR(255) NULL,
    ADD COLUMN `catalogSyncStatus` ENUM('PENDING', 'SYNCED', 'FAILED') NOT NULL DEFAULT 'PENDING',
    ADD COLUMN `catalogSyncedAt` DATETIME(3) NULL,
    ADD COLUMN `closureReason` VARCHAR(255) NULL,
    ADD COLUMN `rejectionReason` VARCHAR(255) NULL,
    ADD COLUMN `temporaryClosedUntil` DATETIME(3) NULL,
    ADD COLUMN `verificationStatus` ENUM('PENDING_REVIEW', 'APPROVED', 'REJECTED', 'SUSPENDED') NOT NULL DEFAULT 'PENDING_REVIEW',
    ADD COLUMN `verifiedAt` DATETIME(3) NULL,
    ADD COLUMN `verifiedByUserId` CHAR(36) NULL,
    MODIFY `isOpen` BOOLEAN NOT NULL DEFAULT false,
    MODIFY `isActive` BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE `restaurant_staff` (
    `id` CHAR(36) NOT NULL,
    `restaurantId` CHAR(36) NOT NULL,
    `userId` CHAR(36) NOT NULL,
    `staffRole` ENUM('MANAGER', 'MENU_EDITOR', 'ORDER_OPERATOR') NOT NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `invitedByUserId` CHAR(36) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `restaurant_staff_userId_isActive_idx`(`userId`, `isActive`),
    INDEX `restaurant_staff_restaurantId_staffRole_isActive_idx`(`restaurantId`, `staffRole`, `isActive`),
    UNIQUE INDEX `restaurant_staff_restaurantId_userId_key`(`restaurantId`, `userId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `restaurants_verificationStatus_isActive_idx` ON `restaurants`(`verificationStatus`, `isActive`);

-- CreateIndex
CREATE INDEX `restaurants_catalogSyncStatus_updatedAt_idx` ON `restaurants`(`catalogSyncStatus`, `updatedAt`);

-- AddForeignKey
ALTER TABLE `restaurants` ADD CONSTRAINT `restaurants_verifiedByUserId_fkey` FOREIGN KEY (`verifiedByUserId`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `restaurant_staff` ADD CONSTRAINT `restaurant_staff_restaurantId_fkey` FOREIGN KEY (`restaurantId`) REFERENCES `restaurants`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `restaurant_staff` ADD CONSTRAINT `restaurant_staff_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `restaurant_staff` ADD CONSTRAINT `restaurant_staff_invitedByUserId_fkey` FOREIGN KEY (`invitedByUserId`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
