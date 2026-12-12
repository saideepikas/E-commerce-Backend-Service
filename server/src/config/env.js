import 'dotenv/config';

const apiPort = Number.parseInt(process.env.API_PORT || '4000', 10);

if (!Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65535) {
  throw new Error('API_PORT must be a valid TCP port');
}

export const env = Object.freeze({
  nodeEnv: process.env.NODE_ENV || 'development',
  apiPort,
  clientOrigin: process.env.CLIENT_ORIGIN || 'http://127.0.0.1:5173',
  databaseUrl: process.env.DATABASE_URL || 'postgresql://postgres:@localhost:5432/mango_ecommerce',
  jwtSecret: process.env.JWT_SECRET || '',
  otpPepper: process.env.OTP_PEPPER || '',
  adminEmail: 'saideepika277@gmail.com',
  adminInitialPassword: process.env.ADMIN_INITIAL_PASSWORD || 'admin',
  googleOAuthRedirectUri:
    process.env.GOOGLE_OAUTH_REDIRECT_URI ||
    'http://127.0.0.1:4000/api/v1/admin/settings/integrations/gmail/callback',
  imageKitPrivateKey: process.env.IMAGEKIT_PRIVATE_KEY || '',
  imageKitUrlEndpoint: process.env.IMAGEKIT_URL_ENDPOINT || '',
  razorpayKeyId: process.env.RAZORPAY_KEY_ID || '',
  razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET || '',
  razorpayWebhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || '',
  authCookieName: 'mango_session',
  sessionIdleMinutes: 30,
  otpExpiryMinutes: 15,
  otpResendSeconds: 30,
  otpMaxAttempts: 5,
});
