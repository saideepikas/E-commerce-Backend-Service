import { Router } from 'express';
import multer from 'multer';
import { createProductController } from '../controllers/product.controller.js';
import { createAuthenticate } from '../middleware/authenticate.js';
import { requireRole } from '../middleware/authorize.js';
import { createCsrfGuard } from '../middleware/csrf.js';
import { validateBody, validateParams, validateQuery } from '../middleware/validate-body.js';
import { AppError } from '../utils/app-error.js';
import {
  adminProductQuerySchema,
  createProductSchema,
  createVariantSchema,
  imageParamsSchema,
  patchProductSchema,
  patchVariantSchema,
  reorderImagesSchema,
  uuidParamsSchema,
  variantParamsSchema,
} from '../validators/product.validators.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1024 * 1024, files: 10 },
  fileFilter: (_request, file, callback) => {
    if (!['image/jpeg', 'image/png'].includes(file.mimetype)) {
      callback(
        new AppError(
          415,
          'UNSUPPORTED_IMAGE_TYPE',
          'Only JPG, JPEG, and PNG image uploads are allowed.',
        ),
      );
      return;
    }
    callback(null, true);
  },
});

function parseImageUploads(request, response, next) {
  upload.array('images', 10)(request, response, (error) => {
    if (!error) return next();
    if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
      return next(new AppError(413, 'FILE_TOO_LARGE', 'Each image must be 1 MB or smaller.'));
    }
    if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_COUNT') {
      return next(
        new AppError(
          409,
          'IMAGE_LIMIT_EXCEEDED',
          'A maximum of 10 images may be uploaded at once.',
        ),
      );
    }
    next(error);
  });
}

export function createAdminProductsRouter({ productService, imageKit, pool, config }) {
  const router = Router();
  const controller = createProductController({ productService, imageKit });
  router.use(createAuthenticate({ pool, config }), requireRole('admin'));
  const csrf = createCsrfGuard({ config });

  router.get('/', validateQuery(adminProductQuerySchema), controller.listAdmin);
  router.post('/', csrf, validateBody(createProductSchema), controller.createProduct);
  router.get('/:productId', validateParams(uuidParamsSchema), controller.getAdmin);
  router.patch(
    '/:productId',
    csrf,
    validateParams(uuidParamsSchema),
    validateBody(patchProductSchema),
    controller.updateProduct,
  );
  router.delete('/:productId', csrf, validateParams(uuidParamsSchema), controller.delistProduct);
  router.post(
    '/:productId/variants',
    csrf,
    validateParams(uuidParamsSchema),
    validateBody(createVariantSchema),
    controller.createVariant,
  );
  router.patch(
    '/:productId/variants/:variantId',
    csrf,
    validateParams(variantParamsSchema),
    validateBody(patchVariantSchema),
    controller.updateVariant,
  );
  router.post(
    '/:productId/images',
    csrf,
    validateParams(uuidParamsSchema),
    parseImageUploads,
    controller.uploadImages,
  );
  router.patch(
    '/:productId/images/reorder',
    csrf,
    validateParams(uuidParamsSchema),
    validateBody(reorderImagesSchema),
    controller.reorderImages,
  );
  router.delete(
    '/:productId/images/:imageId',
    csrf,
    validateParams(imageParamsSchema),
    controller.deleteImage,
  );
  return router;
}
