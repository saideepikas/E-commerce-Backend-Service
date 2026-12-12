import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

const app = createApp();

describe('authentication API boundaries', () => {
  it('requires the signup phone field while keeping email as the only login identity', async () => {
    const response = await request(app)
      .post('/api/v1/auth/customers/signup')
      .send({ email: 'customer@example.com', password: 'customer-password-123' });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects customer role assignment during public signup', async () => {
    const response = await request(app).post('/api/v1/auth/customers/signup').send({
      email: 'customer@example.com',
      password: 'customer-password-123',
      phone: '+919999999999',
      role: 'admin',
    });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('requires an authenticated session for customer and admin protected endpoints', async () => {
    const customer = await request(app).get('/api/v1/customers/me');
    const admin = await request(app).put('/api/v1/admin/profile/password').send({});
    const gmailSettings = await request(app).get('/api/v1/admin/settings/integrations/gmail');

    expect(customer.status).toBe(401);
    expect(admin.status).toBe(401);
    expect(gmailSettings.status).toBe(401);
  });

  it('validates public catalogue pagination and slugs without reaching the database', async () => {
    const invalidPage = await request(app).get('/api/v1/catalog/products?limit=101');
    const invalidSlug = await request(app).get('/api/v1/catalog/products/Bad-Slug');
    expect(invalidPage.status).toBe(400);
    expect(invalidPage.body.error.code).toBe('INVALID_QUERY');
    expect(invalidSlug.status).toBe(400);
    expect(invalidSlug.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('never exposes catalogue administration to an unauthenticated request', async () => {
    const response = await request(app).get('/api/v1/admin/products');
    expect(response.status).toBe(401);
  });

  it('rejects unapproved request origins', async () => {
    const response = await request(app)
      .post('/api/v1/auth/customers/signup')
      .set('Origin', 'https://untrusted.example')
      .send({
        email: 'customer@example.com',
        password: 'customer-password-123',
        phone: '+919999999999',
      });

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('ORIGIN_NOT_ALLOWED');
  });
});
