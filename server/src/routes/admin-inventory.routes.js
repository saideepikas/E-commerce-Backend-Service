import { Router } from 'express';
import { createInventoryController } from '../controllers/inventory.controller.js';
import { createAuthenticate } from '../middleware/authenticate.js';
import { requireRole } from '../middleware/authorize.js';
import { createCsrfGuard } from '../middleware/csrf.js';
import { validateBody, validateParams, validateQuery } from '../middleware/validate-body.js';
import {
  alertParams,
  alertQuery,
  batchListQuery,
  batchParams,
  createBatchBody,
  adjustmentBody,
  dismissAlertBody,
  movementQuery,
} from '../validators/inventory.validators.js';

export function createAdminInventoryRouter({ inventoryService, pool, config }) {
  const router = Router();
  const controller = createInventoryController({ inventoryService });
  router.use(createAuthenticate({ pool, config }), requireRole('admin'));
  const csrf = createCsrfGuard({ config });
  router.get('/batches', validateQuery(batchListQuery), controller.listBatches);
  router.post('/batches', csrf, validateBody(createBatchBody), controller.receiveBatch);
  router.post(
    '/batches/:batchId/adjustments',
    csrf,
    validateParams(batchParams),
    validateBody(adjustmentBody),
    controller.adjustBatch,
  );
  router.get('/movements', validateQuery(movementQuery), controller.movements);
  router.get('/alerts', validateQuery(alertQuery), controller.alerts);
  router.post(
    '/alerts/:alertId/dismiss',
    csrf,
    validateParams(alertParams),
    validateBody(dismissAlertBody),
    controller.dismissAlert,
  );
  return router;
}
