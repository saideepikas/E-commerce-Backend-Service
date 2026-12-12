import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import {
  customerLoginSchema,
  emailSchema,
  resetPasswordSchema,
  signupSchema,
  verifyEmailOtpSchema,
} from '../validators/auth.validators.js';
import { validateBody } from '../middleware/validate-body.js';
import { createAuthenticate } from '../middleware/authenticate.js';
import { createCsrfGuard } from '../middleware/csrf.js';
import { createAuthController } from '../controllers/auth.controller.js';

function limiter(limit, code = 'RATE_LIMITED') {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_request, response) =>
      response
        .status(429)
        .json({ error: { code, message: 'Too many requests. Try again later.' } }),
  });
}

export function createAuthRouter({ authService, pool, config }) {
  const router = Router();
  const controller = createAuthController(authService);
  const authenticate = createAuthenticate({ pool, config });
  const csrf = createCsrfGuard({ config });
  const signupLimiter = limiter(5);
  const otpLimiter = limiter(8, 'TOO_MANY_ATTEMPTS');
  const loginLimiter = limiter(10);

  router.post('/customers/signup', signupLimiter, validateBody(signupSchema), controller.signup);
  router.post(
    '/customers/signup/resend-otp',
    otpLimiter,
    validateBody(emailSchema),
    controller.resendSignupOtp,
  );
  router.post(
    '/customers/signup/verify-otp',
    otpLimiter,
    validateBody(verifyEmailOtpSchema),
    controller.verifySignupOtp,
  );
  router.post('/login', loginLimiter, validateBody(customerLoginSchema), controller.login);
  router.post(
    '/password-recovery/request-otp',
    otpLimiter,
    validateBody(emailSchema),
    controller.requestRecoveryOtp,
  );
  router.post(
    '/password-recovery/verify-otp',
    otpLimiter,
    validateBody(verifyEmailOtpSchema),
    controller.verifyRecoveryOtp,
  );
  router.post(
    '/password-recovery/reset',
    otpLimiter,
    validateBody(resetPasswordSchema),
    controller.resetPassword,
  );
  router.get('/me', authenticate, controller.me);
  router.post('/logout', authenticate, csrf, controller.logout);

  return router;
}
