import { z } from 'zod';

const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const page = z.coerce.number().int().min(1).default(1);
const limit = z.coerce.number().int().min(1).max(100).default(20);
const sort = z
  .enum(['expiry_asc', 'expiry_desc', 'stocked_asc', 'stocked_desc'])
  .default('expiry_asc');

export const batchListQuery = z
  .object({
    page,
    limit,
    variantId: uuid.optional(),
    status: z.enum(['active', 'near_expiry', 'expired', 'depleted', 'removed']).optional(),
    expiresBefore: date.optional(),
    expiresAfter: date.optional(),
    stockedFrom: date.optional(),
    stockedTo: date.optional(),
    sort,
  })
  .strict();
export const createBatchBody = z
  .object({
    variantId: uuid,
    quantityPackages: z.number().int().min(1).max(1000000),
    stockedInAt: date.optional(),
    expiresAt: date,
  })
  .strict();
export const batchParams = z.object({ batchId: uuid }).strict();
export const adjustmentBody = z
  .object({
    direction: z.enum(['add', 'remove']),
    quantityPackages: z.number().int().min(1).max(1000000),
    reason: z.string().trim().min(3).max(500),
  })
  .strict();
export const movementQuery = z
  .object({
    page,
    limit,
    batchId: uuid.optional(),
    variantId: uuid.optional(),
    type: z
      .enum([
        'receipt',
        'adjustment_in',
        'adjustment_out',
        'reserve',
        'release',
        'sale',
        'expiry',
        'return',
      ])
      .optional(),
    from: date.optional(),
    to: date.optional(),
    sort: z.enum(['newest', 'oldest']).default('newest'),
  })
  .strict();
export const alertQuery = z
  .object({
    page,
    limit,
    type: z.enum(['low_stock', 'near_expiry', 'expired_stock']).optional(),
    dismissed: z.enum(['true', 'false']).default('false'),
  })
  .strict();
export const alertParams = z.object({ alertId: uuid }).strict();
export const dismissAlertBody = z.object({}).strict();
