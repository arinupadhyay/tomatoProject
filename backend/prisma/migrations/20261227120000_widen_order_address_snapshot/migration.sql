-- The old limit cut long delivery addresses, losing the city and postcode at the end.
-- Only widens the column: existing values, including any already cut, are unchanged.
ALTER TABLE `orders` MODIFY `deliveryAddressSnapshot` VARCHAR(1000) NOT NULL;
