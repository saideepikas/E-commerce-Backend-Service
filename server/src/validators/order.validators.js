import { z } from 'zod';

const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const orderParams = z.object({ orderId: uuid }).strict();
export const orderListQuery = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    status: z
      .enum([
        'pending_payment',
        'placed',
        'packed',
        'dispatched',
        'delivered',
        'cancelled',
        'refund_initiated',
        'refund_processed',
        'payment_exception',
      ])
      .optional(),
    paymentStatus: z
      .enum([
        'pending',
        'paid',
        'failed',
        'partially_refunded',
        'refunded',
        'refund_pending',
        'exception',
      ])
      .optional(),
    from: date.optional(),
    to: date.optional(),
    customerId: uuid.optional(),
    customerEmail: z.string().email().max(254).optional(),
    q: z.string().trim().min(1).max(120).optional(),
    sort: z.enum(['newest', 'oldest', 'amount_desc', 'amount_asc']).default('newest'),
  })
  .strict()
  .refine((query) => !query.from || !query.to || query.from <= query.to, {
    message: 'from must not be after to',
    path: ['from'],
  });
export const customerCancelBody = z
  .object({ reason: z.string().trim().max(300).optional() })
  .strict();
export const adminCancelBody = z.object({ reason: z.string().trim().min(3).max(300) }).strict();
export const statusBody = z
  .object({ status: z.enum(['packed', 'delivered']), note: z.string().trim().max(300).optional() })
  .strict();
export const dispatchBody = z
  .object({
    parcelOrderId: z.string().trim().min(1).max(160),
    trackingUrl: z.string().url().max(2000),
    note: z.string().trim().max(300).optional(),
  })
  .strict();
export const refundBody = z
  .object({
    status: z.enum(['refund_initiated', 'refund_processed']),
    amountPaise: z.number().int().positive(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();
