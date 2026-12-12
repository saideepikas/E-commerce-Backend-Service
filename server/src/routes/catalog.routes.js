import { Router } from 'express';
import { createProductController } from '../controllers/product.controller.js';
import { validateParams, validateQuery } from '../middleware/validate-body.js';
import { publicProductQuerySchema, slugParamsSchema } from '../validators/product.validators.js';

export function createCatalogRouter({ productService, imageKit }) {
  const router = Router();
  const controller = createProductController({ productService, imageKit });
  router.get('/products', validateQuery(publicProductQuerySchema), controller.listPublic);
  router.get('/products/:slug', validateParams(slugParamsSchema), controller.getPublic);
  return router;
}
