import { Router } from 'express';
import { createAuthenticate } from '../middleware/authenticate.js';
import { requireRole } from '../middleware/authorize.js';
import { createCsrfGuard } from '../middleware/csrf.js';
import { validateBody, validateParams } from '../middleware/validate-body.js';
import {
  addCartItemSchema,
  cartItemParams,
  checkoutSchema,
  updateCartItemSchema,
} from '../validators/cart.validators.js';
import { createCartController } from '../controllers/cart.controller.js';
export function createCartRouter({ pool, config, service, paymentService }) {
  const r = Router();
  r.use(createAuthenticate({ pool, config }), requireRole('customer'));
  const c = createCartController({ service, paymentService });
  const csrf = createCsrfGuard({ config });
  r.get('/', c.get);
  r.post('/items', csrf, validateBody(addCartItemSchema), c.add);
  r.patch(
    '/items/:itemId',
    csrf,
    validateParams(cartItemParams),
    validateBody(updateCartItemSchema),
    c.update,
  );
  r.delete('/items/:itemId', csrf, validateParams(cartItemParams), c.remove);
  r.post('/checkout', csrf, validateBody(checkoutSchema), c.checkout);
  return r;
}
