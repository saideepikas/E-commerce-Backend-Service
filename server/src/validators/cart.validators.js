import { z } from 'zod';
export const addCartItemSchema = z
  .object({ variantId: z.string().uuid(), quantity: z.number().int().min(1).max(50) })
  .strict();
export const updateCartItemSchema = z
  .object({ quantity: z.number().int().min(1).max(50) })
  .strict();
export const cartItemParams = z.object({ itemId: z.string().uuid() }).strict();
export const checkoutSchema = z.object({}).strict();
