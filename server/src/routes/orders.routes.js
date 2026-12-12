import { Router } from 'express';
import { createAuthenticate } from '../middleware/authenticate.js';
import { requireRole } from '../middleware/authorize.js';
import { createCsrfGuard } from '../middleware/csrf.js';
import { validateBody, validateParams, validateQuery } from '../middleware/validate-body.js';
import { createOrderController } from '../controllers/order.controller.js';
import {
  adminCancelBody,
  customerCancelBody,
  dispatchBody,
  orderListQuery,
  orderParams,
  refundBody,
  statusBody,
} from '../validators/order.validators.js';

export function createCustomerOrdersRouter({ pool, config, orderService }) {
  const router = Router();
  const controller = createOrderController({ orderService });
  router.use(createAuthenticate({ pool, config }), requireRole('customer'));
  router.get('/', validateQuery(orderListQuery), controller.listCustomer);
  router.get('/:orderId', validateParams(orderParams), controller.getCustomer);
  router.post(
    '/:orderId/cancel',
    createCsrfGuard({ config }),
    validateParams(orderParams),
    validateBody(customerCancelBody),
    controller.cancelCustomer,
  );
  return router;
}

export function createAdminOrdersRouter({ pool, config, orderService }) {
  const router = Router();
  const controller = createOrderController({ orderService });
  router.use(createAuthenticate({ pool, config }), requireRole('admin'));
  const csrf = createCsrfGuard({ config });
  router.get('/', validateQuery(orderListQuery), controller.listAdmin);
  router.get('/:orderId', validateParams(orderParams), controller.getAdmin);
  router.patch(
    '/:orderId/status',
    csrf,
    validateParams(orderParams),
    validateBody(statusBody),
    controller.status,
  );
  router.post(
    '/:orderId/dispatch',
    csrf,
    validateParams(orderParams),
    validateBody(dispatchBody),
    controller.dispatch,
  );
  router.post(
    '/:orderId/cancel',
    csrf,
    validateParams(orderParams),
    validateBody(adminCancelBody),
    controller.cancelAdmin,
  );
  router.patch(
    '/:orderId/refund',
    csrf,
    validateParams(orderParams),
    validateBody(refundBody),
    controller.refund,
  );
  return router;
}
