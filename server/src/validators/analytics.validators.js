import { z } from 'zod';

export const analyticsQuery = z
  .object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    interval: z.enum(['daily', 'weekly', 'monthly']).default('daily'),
  })
  .strict()
  .refine((value) => value.from <= value.to, { message: 'from must not be after to' });
