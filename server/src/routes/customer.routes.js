import { Router } from 'express';
import { createCustomerController } from '../controllers/customer.controller.js';
import { createAuthenticate } from '../middleware/authenticate.js';
import { createCsrfGuard } from '../middleware/csrf.js';
import { requireRole } from '../middleware/authorize.js';
import { validateBody } from '../middleware/validate-body.js';
import { addressSchema, profileSchema } from '../validators/auth.validators.js';

export function createCustomerRouter({ authService, pool, config }) {
  const router = Router();
  const controller = createCustomerController(authService);
  const authenticate = createAuthenticate({ pool, config });
  const customerOnly = requireRole('customer');
  const csrf = createCsrfGuard({ config });

  router.use(authenticate, customerOnly);
  router.get('/me', controller.getProfile);
  router.patch('/me', csrf, validateBody(profileSchema), controller.updateProfile);
  router.get('/me/address', controller.getAddress);
  router.put('/me/address', csrf, validateBody(addressSchema), controller.saveAddress);

  return router;
}
