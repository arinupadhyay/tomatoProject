import { Router } from 'express';
import {
  postInitiatePayment,
  postPaymentWebhook,
  postReconcilePayment,
  postVerifyPayment,
} from '../controllers/payment.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { requireRoles } from '../middleware/authorize.js';
import { validate } from '../middleware/validate.js';
import {
  initiatePaymentSchema,
  reconcilePaymentParamsSchema,
  verifyPaymentSchema,
  webhookProviderParamsSchema,
} from '../validators/payment.validator.js';

const router = Router();

router.post(
  '/initiate',
  authenticate,
  requireRoles('CUSTOMER'),
  validate(initiatePaymentSchema),
  postInitiatePayment,
);

router.post(
  '/verify',
  authenticate,
  requireRoles('CUSTOMER'),
  validate(verifyPaymentSchema),
  postVerifyPayment,
);

router.post(
  '/:paymentId/reconcile',
  authenticate,
  requireRoles('CUSTOMER', 'ADMIN'),
  validate(reconcilePaymentParamsSchema),
  postReconcilePayment,
);

// Public webhook endpoints (authenticated strictly by provider HMAC signature verification).
// /webhook is for the configured PAYMENT_PROVIDER; /webhooks/:provider names it in the path.
router.post('/webhook', postPaymentWebhook);
router.post(
  '/webhooks/:provider',
  validate(webhookProviderParamsSchema),
  postPaymentWebhook,
);

export default router;
