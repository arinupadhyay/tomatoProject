import { Router } from 'express';
import addressRoutes from './address.routes.js';
import adminRoutes from './admin.routes.js';
import authRoutes from './auth.routes.js';
import discoveryRoutes from './discovery.routes.js';
import evalRoutes from './eval.routes.js';
import healthRoutes from './health.routes.js';
import orderRoutes from './order.routes.js';
import paymentRoutes from './payment.routes.js';
import restaurantRoutes from './restaurant.routes.js';
import riderRoutes from './rider.routes.js';
import supportRoutes from './support.routes.js';

const router = Router();

// Register feature route modules here.
router.use('/health', healthRoutes);
router.use('/auth', authRoutes);
router.use('/discover/restaurants', discoveryRoutes);
router.use('/restaurants', restaurantRoutes);
router.use('/addresses', addressRoutes);
router.use('/orders', orderRoutes);
router.use('/payments', paymentRoutes);
router.use('/riders', riderRoutes);
router.use('/admin', adminRoutes);
router.use('/support', supportRoutes);
router.use('/eval', evalRoutes);

export default router;
