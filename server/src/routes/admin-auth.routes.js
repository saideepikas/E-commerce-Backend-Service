import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { createAdminAuthController } from '../controllers/admin-auth.controller.js';
import { validateBody } from '../middleware/validate-body.js';
import {
  adminLoginSchema,
  emptyBodySchema,
  verifyAdminOtpSchema,
} from '../validators/auth.validators.js';

function limiter(limit) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_request, response) =>
      response
        .status(429)
        .json({ error: { code: 'RATE_LIMITED', message: 'Too many requests. Try again later.' } }),
  });
}

export function createAdminAuthRouter({ authService }) {
  const router = Router();
  const controller = createAdminAuthController(authService);
  const loginLimiter = limiter(8);
  const otpLimiter = limiter(5);

  router.post('/password', loginLimiter, validateBody(adminLoginSchema), controller.passwordLogin);
  router.post('/request-otp', otpLimiter, validateBody(emptyBodySchema), controller.requestOtp);
  router.post('/verify-otp', otpLimiter, validateBody(verifyAdminOtpSchema), controller.verifyOtp);

  return router;
}
