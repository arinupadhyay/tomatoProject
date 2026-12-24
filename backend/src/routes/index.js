import { Router } from 'express';
import adminRoutes from './admin.routes.js';
import authRoutes from './auth.routes.js';
import discoveryRoutes from './discovery.routes.js';
import healthRoutes from './health.routes.js';
import restaurantRoutes from './restaurant.routes.js';

const router = Router();

// Register feature route modules here.
router.use('/health', healthRoutes);
router.use('/auth', authRoutes);
router.use('/discover/restaurants', discoveryRoutes);
router.use('/restaurants', restaurantRoutes);
router.use('/admin', adminRoutes);

export default router;
