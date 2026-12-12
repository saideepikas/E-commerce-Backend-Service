import { z } from 'zod';

const slug = z
  .string()
  .trim()
  .min(2)
  .max(180)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const text = (max) => z.string().trim().min(1).max(max);
const paise = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const grams = z.number().int().positive().max(100_000);

export const uuidParamsSchema = z.object({ productId: z.string().uuid() }).passthrough();
export const imageParamsSchema = z
  .object({ productId: z.string().uuid(), imageId: z.string().uuid() })
  .strict();
export const variantParamsSchema = z
  .object({ productId: z.string().uuid(), variantId: z.string().uuid() })
  .strict();
export const slugParamsSchema = z.object({ slug }).strict();

const page = z.coerce.number().int().min(1).default(1);
const limit = z.coerce.number().int().min(1).max(100).default(20);
const catalogueSort = z
  .enum(['name_asc', 'name_desc', 'price_asc', 'price_desc', 'newest'])
  .default('name_asc');

export const publicProductQuerySchema = z
  .object({
    page,
    limit,
    q: z.string().trim().max(100).optional(),
    inStock: z.enum(['true', 'false']).optional(),
    grade: z.string().trim().min(1).max(80).optional(),
    minPricePaise: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    maxPricePaise: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    sort: catalogueSort,
  })
  .strict()
  .refine(
    (query) =>
      query.minPricePaise === undefined ||
      query.maxPricePaise === undefined ||
      query.minPricePaise <= query.maxPricePaise,
    { path: ['maxPricePaise'], message: 'must be greater than or equal to minPricePaise' },
  );

export const adminProductQuerySchema = z
  .object({
    page,
    limit,
    q: z.string().trim().max(100).optional(),
    active: z.enum(['true', 'false']).optional(),
    variantId: z.string().uuid().optional(),
    sort: catalogueSort,
  })
  .strict();

export const createProductSchema = z
  .object({
    name: text(160),
    slug,
    description: z.string().trim().max(5000).optional().nullable(),
    origin: z.string().trim().max(160).optional().nullable(),
    isActive: z.boolean().default(true),
  })
  .strict();

export const patchProductSchema = z
  .object({
    name: text(160).optional(),
    slug: slug.optional(),
    description: z.string().trim().max(5000).optional().nullable(),
    origin: z.string().trim().max(160).optional().nullable(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, 'at least one product field is required');

export const createVariantSchema = z
  .object({
    sku: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
    grade: text(80),
    packageWeightGrams: grams,
    packageLabel: z.string().trim().max(100).optional().nullable(),
    pricePaise: paise,
    isActive: z.boolean().default(true),
  })
  .strict();

export const patchVariantSchema = z
  .object({
    sku: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
      .optional(),
    grade: text(80).optional(),
    packageWeightGrams: grams.optional(),
    packageLabel: z.string().trim().max(100).optional().nullable(),
    pricePaise: paise.optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, 'at least one variant field is required');

export const reorderImagesSchema = z
  .object({
    images: z
      .array(
        z
          .object({
            imageId: z.string().uuid(),
            sortOrder: z.number().int().min(0).max(32767),
            altText: z.string().trim().max(240).optional().nullable(),
          })
          .strict(),
      )
      .min(1)
      .max(10),
  })
  .strict()
  .refine(
    (value) => new Set(value.images.map((image) => image.imageId)).size === value.images.length,
    {
      path: ['images'],
      message: 'image IDs must be unique',
    },
  );
