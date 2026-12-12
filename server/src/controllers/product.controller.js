export function createProductController({ productService, imageKit }) {
  return {
    listPublic: async (request, response) => {
      const result = await productService.listPublic(request.validatedQuery);
      response.status(200).json({ data: result.products, meta: result.meta });
    },
    getPublic: async (request, response) => {
      response
        .status(200)
        .json({ data: await productService.getBySlug(request.validatedParams.slug) });
    },
    listAdmin: async (request, response) => {
      const result = await productService.listAdmin(request.validatedQuery);
      response.status(200).json({ data: result.products, meta: result.meta });
    },
    getAdmin: async (request, response) => {
      response
        .status(200)
        .json({ data: await productService.getAdminProduct(request.validatedParams.productId) });
    },
    createProduct: async (request, response) => {
      response
        .status(201)
        .json({ data: await productService.createProduct(request.validatedBody) });
    },
    updateProduct: async (request, response) => {
      response.status(200).json({
        data: await productService.updateProduct(
          request.validatedParams.productId,
          request.validatedBody,
        ),
      });
    },
    delistProduct: async (request, response) => {
      response
        .status(202)
        .json({ data: await productService.delistProduct(request.validatedParams.productId) });
    },
    createVariant: async (request, response) => {
      response.status(201).json({
        data: await productService.createVariant(
          request.validatedParams.productId,
          request.validatedBody,
        ),
      });
    },
    updateVariant: async (request, response) => {
      response.status(200).json({
        data: await productService.updateVariant(
          request.validatedParams.productId,
          request.validatedParams.variantId,
          request.validatedBody,
        ),
      });
    },
    uploadImages: async (request, response) => {
      const { productId } = request.validatedParams;
      const files = request.files || [];
      const validFiles = [];
      for (const file of files) {
        const detected = await imageKit.detectImageType(file.buffer);
        if (!detected) {
          const error = new Error('Only valid JPG, JPEG, and PNG images are accepted.');
          error.status = 415;
          error.code = 'UNSUPPORTED_IMAGE_TYPE';
          throw error;
        }
        validFiles.push({ ...file, detectedMime: detected.mime });
      }
      const altInput = request.body.altText ?? request.body['altText[]'];
      const altTexts =
        altInput === undefined ? [] : Array.isArray(altInput) ? altInput : [altInput];
      if (altTexts.some((alt) => typeof alt !== 'string' || alt.length > 240)) {
        const error = new Error('Image alt text must be at most 240 characters.');
        error.status = 400;
        error.code = 'VALIDATION_ERROR';
        throw error;
      }
      response
        .status(201)
        .json({ data: await productService.uploadImages(productId, validFiles, altTexts) });
    },
    reorderImages: async (request, response) => {
      response.status(200).json({
        data: await productService.reorderImages(
          request.validatedParams.productId,
          request.validatedBody.images,
        ),
      });
    },
    deleteImage: async (request, response) => {
      await productService.deleteImage(
        request.validatedParams.productId,
        request.validatedParams.imageId,
      );
      response.status(204).end();
    },
  };
}
