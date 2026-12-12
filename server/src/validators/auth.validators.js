import { z } from 'zod';

const email = z
  .string()
  .trim()
  .email()
  .max(254)
  .transform((value) => value.toLowerCase());
const phone = z
  .string()
  .trim()
  .min(7)
  .max(32)
  .regex(/^\+?[0-9\s().-]+$/);
const password = z
  .string()
  .min(8)
  .max(72)
  .refine((value) => Buffer.byteLength(value, 'utf8') <= 72, 'must not exceed 72 UTF-8 bytes');
const adminLoginPassword = z
  .string()
  .min(1)
  .max(72)
  .refine((value) => Buffer.byteLength(value, 'utf8') <= 72, 'must not exceed 72 UTF-8 bytes');
const otp = z.string().regex(/^\d{6}$/);

export const signupSchema = z.object({ email, password, phone }).strict();
export const emailSchema = z.object({ email }).strict();
export const verifyEmailOtpSchema = z.object({ email, otp }).strict();
export const customerLoginSchema = z.object({ email, password }).strict();
export const adminLoginSchema = z.object({ email, password: adminLoginPassword }).strict();
export const emptyBodySchema = z.object({}).strict();
export const verifyAdminOtpSchema = z.object({ challengeId: z.string().uuid(), otp }).strict();
export const resetPasswordSchema = z
  .object({
    recoveryToken: z.string().min(32).max(256),
    newPassword: password,
    confirmPassword: z.string().min(8).max(72),
  })
  .strict()
  .refine((value) => value.newPassword === value.confirmPassword, {
    path: ['confirmPassword'],
    message: 'passwords do not match',
  });

export const profileSchema = z
  .object({ phone: phone.nullable() })
  .strict()
  .refine((value) => Object.keys(value).length > 0, 'at least one editable field is required');

const addressText = (max) => z.string().trim().min(1).max(max);
export const addressSchema = z
  .object({
    recipientName: addressText(160),
    phone: z
      .string()
      .trim()
      .min(7)
      .max(32)
      .regex(/^\+?[0-9\s().-]+$/),
    addressLine1: addressText(240),
    addressLine2: z.string().trim().max(240).optional().nullable(),
    city: addressText(120),
    stateCode: z.enum(['AP', 'TS', 'TN', 'KA', 'KL']),
    postalCode: z.string().regex(/^\d{6}$/),
  })
  .strict();

export const changePasswordSchema = z
  .object({
    currentPassword: adminLoginPassword,
    newPassword: password,
    confirmPassword: z.string().min(8).max(72),
  })
  .strict()
  .refine((value) => value.newPassword === value.confirmPassword, {
    path: ['confirmPassword'],
    message: 'passwords do not match',
  });

export const gmailConfigurationSchema = z
  .object({
    clientId: z.string().trim().min(1).max(512),
    clientSecret: z.string().trim().min(1).max(512),
    senderEmail: email,
  })
  .strict();

export const gmailTestEmailSchema = z.object({ recipientEmail: email }).strict();
