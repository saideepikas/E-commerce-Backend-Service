import { randomUUID } from 'node:crypto';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { pool as defaultPool } from './config/database.js';
import { env } from './config/env.js';
import { AuthService } from './services/auth.service.js';
import { createOtpMailer } from './services/otp-mailer.js';
import { createOriginGuard } from './middleware/csrf.js';
import { errorHandler } from './middleware/error-handler.js';
import { notFoundHandler } from './middleware/not-found.js';
import { healthRouter } from './routes/health.routes.js';
import { createAdminAuthRouter } from './routes/admin-auth.routes.js';
import { createAdminProfileRouter } from './routes/admin-profile.routes.js';
import { createAuthRouter } from './routes/auth.routes.js';
import { createCustomerRouter } from './routes/customer.routes.js';
import { createGmailSettingsRouter } from './routes/gmail-settings.routes.js';
import { GmailSettingsService } from './services/gmail-settings.service.js';
import { ImageKitService } from './services/imagekit.service.js';
import { ProductService } from './services/product.service.js';
import { createCatalogRouter } from './routes/catalog.routes.js';
import { createAdminProductsRouter } from './routes/admin-products.routes.js';
import { InventoryService } from './services/inventory.service.js';
import { createAdminInventoryRouter } from './routes/admin-inventory.routes.js';
import { CartCheckoutService } from './services/cart-checkout.service.js';
import { createCartRouter } from './routes/cart.routes.js';
import { RazorpayService } from './services/razorpay.service.js';
import { createPaymentsRouter, createRazorpayWebhookRouter } from './routes/payments.routes.js';
import { OrderService } from './services/order.service.js';
import { createAdminOrdersRouter, createCustomerOrdersRouter } from './routes/orders.routes.js';
import { AnalyticsService } from './services/analytics.service.js';
import { createAdminAnalyticsRouter } from './routes/admin-analytics.routes.js';

export function createApp({
  pool = defaultPool,
  config = env,
  mailer,
  imageKit: providedImageKit,
  paymentService: providedPaymentService,
} = {}) {
  const app = express();
  const gmailSettingsService = new GmailSettingsService({ pool, config });
  const otpMailer =
    mailer ||
    createOtpMailer({
      config,
      credentialProvider: () => gmailSettingsService.getCredentials(),
    });
  const authService = new AuthService({ pool, mailer: otpMailer, config });
  const imageKit = providedImageKit || new ImageKitService({ config });
  const productService = new ProductService({ pool, imageKit });
  const inventoryService = new InventoryService({ pool });
  const cartService = new CartCheckoutService({ pool, inventoryService });
  const paymentService =
    providedPaymentService || new RazorpayService({ pool, inventoryService, config });
  const orderService = new OrderService({ pool });
  const analyticsService = new AnalyticsService({ pool });

  app.disable('x-powered-by');
  app.use((request, response, next) => {
    request.id = randomUUID();
    response.setHeader('X-Request-Id', request.id);
    next();
  });
  app.use(helmet());
  app.use(
    cors({
      origin: config.clientOrigin,
      credentials: true,
      exposedHeaders: ['X-CSRF-Token', 'X-Request-Id'],
    }),
  );
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());
  app.use(createOriginGuard({ config }));
  app.use('/api/v1', healthRouter);
  app.use(
    '/api/v1/webhooks/razorpay',
    express.raw({ type: 'application/json', limit: '1mb' }),
    createRazorpayWebhookRouter({ paymentService }),
  );
  app.use('/api/v1/catalog', createCatalogRouter({ productService, imageKit }));
  app.use('/api/v1/auth', createAuthRouter({ authService, pool, config }));
  app.use('/api/v1/admin/auth', createAdminAuthRouter({ authService }));
  app.use('/api/v1/customers', createCustomerRouter({ authService, pool, config }));
  app.use('/api/v1/admin/profile', createAdminProfileRouter({ authService, pool, config }));
  app.use(
    '/api/v1/admin/products',
    createAdminProductsRouter({ productService, imageKit, pool, config }),
  );
  app.use(
    '/api/v1/admin/inventory',
    createAdminInventoryRouter({ inventoryService, pool, config }),
  );
  app.use('/api/v1/cart', createCartRouter({ pool, config, service: cartService, paymentService }));
  app.use('/api/v1/payments', createPaymentsRouter({ pool, config, paymentService }));
  app.use('/api/v1/orders', createCustomerOrdersRouter({ pool, config, orderService }));
  app.use('/api/v1/admin/orders', createAdminOrdersRouter({ pool, config, orderService }));
  app.use(
    '/api/v1/admin/analytics',
    createAdminAnalyticsRouter({ pool, config, analyticsService }),
  );
  app.use(
    '/api/v1/admin/settings/integrations/gmail',
    createGmailSettingsRouter({ gmailSettingsService, mailer: otpMailer, pool, config }),
  );
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

export const app = createApp();
