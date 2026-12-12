import { Router } from 'express';
import { createAuthenticate } from '../middleware/authenticate.js';
import { requireRole } from '../middleware/authorize.js';
import { createCsrfGuard } from '../middleware/csrf.js';
import { validateBody, validateParams } from '../middleware/validate-body.js';
import { z } from 'zod';
import { createPaymentController } from '../controllers/payment.controller.js';
const verifyBody = z
  .object({
    razorpay_order_id: z.string().min(1).max(100),
    razorpay_payment_id: z.string().min(1).max(100),
    razorpay_signature: z.string().regex(/^[a-f0-9]{64}$/i),
  })
  .strict();
const orderParams = z.object({ orderId: z.string().uuid() }).strict();
const paymentParams = z.object({ paymentId: z.string().uuid() }).strict();
const refundBody = z
  .object({
    amountPaise: z.number().int().positive(),
    status: z.enum(['refund_initiated', 'refund_processed']),
  })
  .strict();
export function createPaymentsRouter({ pool, config, paymentService }) {
  const r = Router(),
    c = createPaymentController({ paymentService });
  r.get('/config/public', c.publicConfig);
  r.post(
    '/:paymentId/verify',
    createAuthenticate({ pool, config }),
    requireRole('customer'),
    createCsrfGuard({ config }),
    validateParams(paymentParams),
    validateBody(verifyBody),
    c.verify,
  );
  return r;
}
export function createAdminRefundRouter({ pool, config, paymentService }) {
  const r = Router(),
    c = createPaymentController({ paymentService });
  r.use(createAuthenticate({ pool, config }), requireRole('admin'));
  r.post(
    '/:orderId/refund-record',
    createCsrfGuard({ config }),
    validateParams(orderParams),
    validateBody(refundBody),
    c.recordRefund,
  );
  return r;
}
export function createRazorpayWebhookRouter({ paymentService }) {
  const r = Router();
  r.post('/', (req, res, next) => {
    const c = createPaymentController({ paymentService });
    c.webhook(req, res).catch(next);
  });
  return r;
}
