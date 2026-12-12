import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'catalog-only-test-jwt-secret'.padEnd(48, 'x');
process.env.OTP_PEPPER = 'catalog-only-test-otp-pepper'.padEnd(48, 'y');

const [{ pool }, { env }, { createApp }, { runMigrations }, { seedAdmin }] = await Promise.all([
  import('../src/config/database.js'),
  import('../src/config/env.js'),
  import('../src/app.js'),
  import('../src/scripts/migrate.js'),
  import('../src/scripts/seed-admin.js'),
]);

const databaseTestsEnabled = Boolean(process.env.DATABASE_URL);
let app;
let imageStore;
let mailbox = [];
let ready = false;
const customerEmail = 'catalog-customer@example.com';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=',
  'base64',
);

async function cleanCatalog() {
  await pool.query(
    'TRUNCATE product_images, inventory_transactions, inventory_batches, product_variants, products RESTART IDENTITY CASCADE',
  );
  await pool.query('DELETE FROM users WHERE lower(email) = lower($1)', [customerEmail]);
}

beforeAll(async () => {
  if (!databaseTestsEnabled) return;
  const name = new URL(process.env.DATABASE_URL).pathname.replace(/^\//, '');
  if (name !== 'mango_ecommerce_test')
    throw new Error('Catalogue API tests require mango_ecommerce_test.');
  await runMigrations(pool);
  ready = true;
}, 30_000);

beforeEach(async () => {
  if (!databaseTestsEnabled) return;
  await cleanCatalog();
  mailbox = [];
  imageStore = new Map();
  let serial = 0;
  const imageKit = {
    detectImageType: async (buffer) =>
      buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        ? { mime: 'image/png' }
        : null,
    upload: async ({ fileName }) => {
      serial += 1;
      const fileId = `fake-image-${serial}`;
      const url = `https://images.example/${fileId}/${encodeURIComponent(fileName)}`;
      imageStore.set(fileId, url);
      return { fileId, url };
    },
    delete: async (fileId) => {
      imageStore.delete(fileId);
    },
  };
  app = createApp({
    pool,
    config: env,
    imageKit,
    mailer: { sendOtp: async (mail) => mailbox.push(mail) },
  });
  await seedAdmin(pool, { ...env, adminInitialPassword: 'admin' });
});

afterAll(async () => {
  try {
    if (ready) await cleanCatalog();
  } finally {
    await pool.end();
  }
});

describe.skipIf(!databaseTestsEnabled)('product catalogue API', () => {
  it('supports public browsing and complete admin product/variant/image workflows with authorization', async () => {
    const signup = await request(app)
      .post('/api/v1/auth/customers/signup')
      .send({ email: customerEmail, password: 'catalog-customer-123', phone: '+919999999999' });
    expect(signup.status).toBe(202);
    const verify = await request(app)
      .post('/api/v1/auth/customers/signup/verify-otp')
      .send({ email: customerEmail, otp: mailbox.at(-1).code });
    expect(verify.status).toBe(200);
    const customer = request.agent(app);
    const loginCustomer = await customer
      .post('/api/v1/auth/login')
      .send({ email: customerEmail, password: 'catalog-customer-123' });
    expect(loginCustomer.status).toBe(200);

    const deniedCreate = await customer
      .post('/api/v1/admin/products')
      .set('X-CSRF-Token', loginCustomer.headers['x-csrf-token'])
      .send({ name: 'Denied', slug: 'denied' });
    expect(deniedCreate.status).toBe(403);
    expect((await customer.get('/api/v1/admin/products')).status).toBe(403);

    const admin = request.agent(app);
    const loginAdmin = await admin
      .post('/api/v1/admin/auth/password')
      .send({ email: env.adminEmail, password: 'admin' });
    expect(loginAdmin.status).toBe(200);
    const csrf = loginAdmin.headers['x-csrf-token'];
    const invalidCreate = await admin
      .post('/api/v1/admin/products')
      .set('X-CSRF-Token', csrf)
      .send({ name: '', slug: 'Invalid Slug' });
    expect(invalidCreate.status).toBe(400);
    const create = await admin.post('/api/v1/admin/products').set('X-CSRF-Token', csrf).send({
      name: 'Alphonso',
      slug: 'alphonso',
      description: 'Sweet orchard mango',
      origin: 'Rayachoty',
    });
    expect(create.status).toBe(201);
    const productId = create.body.data.id;
    const adminDetail = await admin.get(`/api/v1/admin/products/${productId}`);
    expect(adminDetail.status).toBe(200);
    expect(adminDetail.body.data.slug).toBe('alphonso');

    const createVariant = await admin
      .post(`/api/v1/admin/products/${productId}/variants`)
      .set('X-CSRF-Token', csrf)
      .send({
        sku: 'ALP-A-1KG',
        grade: 'A',
        packageWeightGrams: 1000,
        packageLabel: '1 kg pack',
        pricePaise: 45000,
      });
    expect(createVariant.status).toBe(201);
    const variantId = createVariant.body.data.id;
    expect(createVariant.body.data.availablePackages).toBe(0);
    expect(createVariant.body.data.inStock).toBe(false);

    await pool.query(
      "INSERT INTO inventory_batches (id, variant_id, batch_number, received_quantity, remaining_quantity, expires_at, status) VALUES (gen_random_uuid(), $1, 'ALP-001', 5, 5, CURRENT_DATE + 1, 'near_expiry')",
      [variantId],
    );
    const uploadOne = await admin
      .post(`/api/v1/admin/products/${productId}/images`)
      .set('X-CSRF-Token', csrf)
      .attach('images', png, { filename: 'mango.png', contentType: 'image/png' });
    expect(uploadOne.status).toBe(201);
    const imageId = uploadOne.body.data[0].id;
    expect(uploadOne.body.data[0].url).toMatch(/^https:\/\//);
    expect(imageStore.size).toBe(1);
    const uploadInvalid = await admin
      .post(`/api/v1/admin/products/${productId}/images`)
      .set('X-CSRF-Token', csrf)
      .attach('images', Buffer.from('not-image'), {
        filename: 'bad.png',
        contentType: 'image/png',
      });
    expect(uploadInvalid.status).toBe(415);
    const oversized = await admin
      .post(`/api/v1/admin/products/${productId}/images`)
      .set('X-CSRF-Token', csrf)
      .attach('images', Buffer.alloc(1024 * 1024 + 1, 0), {
        filename: 'too-large.png',
        contentType: 'image/png',
      });
    expect(oversized.status).toBe(413);

    const publicList = await request(app).get(
      '/api/v1/catalog/products?q=Alphonso&page=1&limit=1&sort=price_asc',
    );
    expect(publicList.status).toBe(200);
    expect(publicList.body.meta).toMatchObject({ page: 1, limit: 1, total: 1, pages: 1 });
    expect(publicList.body.data[0].variants[0]).toMatchObject({
      availablePackages: 5,
      inStock: true,
    });
    const publicDetail = await request(app).get('/api/v1/catalog/products/alphonso');
    expect(publicDetail.status).toBe(200);
    expect(publicDetail.body.data.images).toHaveLength(1);
    expect((await request(app).get('/api/v1/catalog/products?limit=1000')).status).toBe(400);
    expect((await request(app).get('/api/v1/catalog/products/missing')).status).toBe(404);

    const update = await admin
      .patch(`/api/v1/admin/products/${productId}`)
      .set('X-CSRF-Token', csrf)
      .send({ origin: 'Anumpalli' });
    expect(update.status).toBe(200);
    const price = await admin
      .patch(`/api/v1/admin/products/${productId}/variants/${variantId}`)
      .set('X-CSRF-Token', csrf)
      .send({ pricePaise: 47500 });
    expect(price.status).toBe(200);
    expect(price.body.data.pricePaise).toBe(47500);
    const adminList = await admin.get('/api/v1/admin/products?active=true&page=1&limit=10');
    expect(adminList.status).toBe(200);
    expect(adminList.body.data).toHaveLength(1);

    const secondUpload = await admin
      .post(`/api/v1/admin/products/${productId}/images`)
      .set('X-CSRF-Token', csrf)
      .attach('images', png, { filename: 'mango-2.png', contentType: 'image/png' });
    expect(secondUpload.status).toBe(201);
    const secondImage = secondUpload.body.data[0];
    const reorder = await admin
      .patch(`/api/v1/admin/products/${productId}/images/reorder`)
      .set('X-CSRF-Token', csrf)
      .send({
        images: [
          { imageId, sortOrder: 1 },
          { imageId: secondImage.id, sortOrder: 0 },
        ],
      });
    expect(reorder.status).toBe(200);
    expect(reorder.body.data[0].id).toBe(secondImage.id);
    expect(
      (
        await admin
          .delete(`/api/v1/admin/products/${productId}/images/${secondImage.id}`)
          .set('X-CSRF-Token', csrf)
      ).status,
    ).toBe(204);
    expect(imageStore.size).toBe(1);

    expect(
      (
        await admin
          .patch(`/api/v1/admin/products/${productId}`)
          .set('X-CSRF-Token', csrf)
          .send({ isActive: false })
      ).status,
    ).toBe(200);
    expect((await request(app).get('/api/v1/catalog/products/alphonso')).status).toBe(404);
    expect(imageStore.size).toBe(0);
    expect(
      (
        await admin
          .patch(`/api/v1/admin/products/${productId}`)
          .set('X-CSRF-Token', csrf)
          .send({ isActive: true })
      ).status,
    ).toBe(200);
    const uploadedAgain = await admin
      .post(`/api/v1/admin/products/${productId}/images`)
      .set('X-CSRF-Token', csrf)
      .attach('images', png, { filename: 'final.png', contentType: 'image/png' });
    expect(uploadedAgain.status).toBe(201);
    const delist = await admin
      .delete(`/api/v1/admin/products/${productId}`)
      .set('X-CSRF-Token', csrf);
    expect(delist.status).toBe(202);
    expect(imageStore.size).toBe(0);
    expect((await admin.get(`/api/v1/admin/products/${productId}`)).body.data.isActive).toBe(false);
  });
});
