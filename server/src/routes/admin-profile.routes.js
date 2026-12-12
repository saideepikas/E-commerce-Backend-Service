import { Router } from 'express';
import { createAdminProfileController } from '../controllers/admin-profile.controller.js';
import { createAuthenticate } from '../middleware/authenticate.js';
import { requireRole } from '../middleware/authorize.js';
import { createCsrfGuard } from '../middleware/csrf.js';
import { validateBody } from '../middleware/validate-body.js';
import { changePasswordSchema } from '../validators/auth.validators.js';

export function createAdminProfileRouter({ authService, pool, config }) {
  const router = Router();
  const controller = createAdminProfileController(authService);
  router.use(createAuthenticate({ pool, config }), requireRole('admin'));
  router.put(
    '/password',
    createCsrfGuard({ config }),
    validateBody(changePasswordSchema),
    controller.changePassword,
  );
  return router;
}
