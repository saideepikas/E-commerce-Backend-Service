import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { createGmailSettingsController } from '../controllers/gmail-settings.controller.js';
import { createAuthenticate } from '../middleware/authenticate.js';
import { requireRole } from '../middleware/authorize.js';
import { createCsrfGuard } from '../middleware/csrf.js';
import { validateBody } from '../middleware/validate-body.js';
import { gmailConfigurationSchema, gmailTestEmailSchema } from '../validators/auth.validators.js';

export function createGmailSettingsRouter({ gmailSettingsService, mailer, pool, config }) {
  const router = Router();
  const controller = createGmailSettingsController({ gmailSettingsService, mailer, config });
  const authenticate = createAuthenticate({ pool, config });
  const csrf = createCsrfGuard({ config });
  const adminOnly = requireRole('admin');
  const testEmailLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 3,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  });

  router.use(authenticate, adminOnly);
  router.get('/', controller.getStatus);
  router.put('/', csrf, validateBody(gmailConfigurationSchema), controller.saveConfiguration);
  router.get('/connect', controller.connect);
  router.get('/callback', controller.callback);
  router.post(
    '/test-email',
    csrf,
    testEmailLimiter,
    validateBody(gmailTestEmailSchema),
    controller.sendTestEmail,
  );
  router.delete('/connection', csrf, controller.disconnect);
  return router;
}
