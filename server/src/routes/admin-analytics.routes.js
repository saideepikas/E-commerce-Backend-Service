import { Router } from 'express';
import { createAuthenticate } from '../middleware/authenticate.js';
import { requireRole } from '../middleware/authorize.js';
import { validateQuery } from '../middleware/validate-body.js';
import { createAnalyticsController } from '../controllers/analytics.controller.js';
import { analyticsQuery } from '../validators/analytics.validators.js';

export function createAdminAnalyticsRouter({ pool, config, analyticsService }) {
  const router = Router();
  router.use(createAuthenticate({ pool, config }), requireRole('admin'));
  router.get(
    '/',
    validateQuery(analyticsQuery),
    createAnalyticsController({ analyticsService }).dashboard,
  );
  return router;
}
