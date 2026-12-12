import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'cart-workflow-test-secret'.padEnd(48, 'x');
process.env.OTP_PEPPER = 'cart-workflow-otp-secret'.padEnd(48, 'y');
const [{ pool }, { env }, { createApp }, { runMigrations }, { seedAdmin }] = await Promise.all([
  import('../src/config/database.js'),
  import('../src/config/env.js'),
  import('../src/app.js'),
  import('../src/scripts/migrate.js'),
  import('../src/scripts/seed-admin.js'),
]);
const enabled = Boolean(process.env.DATABASE_URL);
let app,
  agent,
  csrf,
  mailbox = [],
  ids = {},
  ready = false;
async function clean() {
  await pool.query(
    'TRUNCATE inventory_transactions,reservation_allocations,inventory_reservations,cart_items,carts,order_items,orders,customer_addresses,inventory_batches,product_variants,products RESTART IDENTITY CASCADE',
  );
  await pool.query("DELETE FROM users WHERE email='cart-test@example.com'");
}
beforeAll(async () => {
  if (!enabled) return;
  if (new URL(process.env.DATABASE_URL).pathname.replace(/^\//, '') !== 'mango_ecommerce_test')
    throw Error('Cart tests require mango_ecommerce_test');
  await runMigrations(pool);
  ready = true;
}, 30000);
beforeEach(async () => {
  if (!enabled) return;
  await clean();
  mailbox = [];
  app = createApp({
    pool,
    config: env,
    paymentService: {
      createOrderPayment: async () => ({
        paymentId: 'payment-test',
        razorpayOrderId: 'order-test',
        amountPaise: 1,
        keyId: 'rzp_test_mock',
        currency: 'INR',
        method: 'upi',
      }),
    },
    mailer: { sendOtp: async (m) => mailbox.push(m) },
  });
  await seedAdmin(pool, { ...env, adminInitialPassword: 'admin' });
  agent = request.agent(app);
  await agent.post('/api/v1/auth/customers/signup').send({
    email: 'cart-test@example.com',
    password: 'cart-test-pass-123',
    phone: '+919999999999',
  });
  await agent
    .post('/api/v1/auth/customers/signup/verify-otp')
    .send({ email: 'cart-test@example.com', otp: mailbox.at(-1).code });
  const login = await agent
    .post('/api/v1/auth/login')
    .send({ email: 'cart-test@example.com', password: 'cart-test-pass-123' });
  csrf = login.headers['x-csrf-token'];
  const u = await pool.query("SELECT id FROM users WHERE email='cart-test@example.com'");
  ids.user = u.rows[0].id;
  const p = await pool.query(
    "INSERT INTO products(id,name,slug) VALUES(gen_random_uuid(),'Cart Mango','cart-mango') RETURNING id",
  );
  ids.product = p.rows[0].id;
  const v = await pool.query(
    "INSERT INTO product_variants(id,product_id,sku,grade,package_weight_grams,price_paise) VALUES(gen_random_uuid(),$1,'CART-1KG','A',1000,120000) RETURNING id",
    [ids.product],
  );
  ids.variant = v.rows[0].id;
  await pool.query(
    "INSERT INTO inventory_batches(id,variant_id,batch_number,received_quantity,remaining_quantity,expires_at,status) VALUES(gen_random_uuid(),$1,'CART-STOCK',10,10,CURRENT_DATE+15,'active')",
    [ids.variant],
  );
  await pool.query(
    "INSERT INTO customer_addresses(id,user_id,recipient_name,phone,address_line1,city,state_code,postal_code) VALUES(gen_random_uuid(),$1,'Customer','9999999999','Street','Rayachoty','AP','516269')",
    [ids.user],
  );
});
afterAll(async () => {
  try {
    if (ready) await clean();
  } finally {
    await pool.end();
  }
});
describe.skipIf(!enabled)('cart and checkout API', () => {
  it('persists cart, recalculates checkout totals and reserves stock without accepting client prices', async () => {
    const forged = await agent
      .post('/api/v1/cart/items')
      .set('X-CSRF-Token', csrf)
      .send({ variantId: ids.variant, quantity: 1, pricePaise: 1 });
    expect(forged.status).toBe(400);
    const add = await agent
      .post('/api/v1/cart/items')
      .set('X-CSRF-Token', csrf)
      .send({ variantId: ids.variant, quantity: 1 });
    expect(add.status).toBe(201);
    const cart = await agent.get('/api/v1/cart');
    expect(cart.body.data.subtotalPaise).toBe(120000);
    const upd = await agent
      .patch(`/api/v1/cart/items/${add.body.data.id}`)
      .set('X-CSRF-Token', csrf)
      .send({ quantity: 2 });
    expect(upd.status).toBe(200);
    const checkout = await agent.post('/api/v1/cart/checkout').set('X-CSRF-Token', csrf).send({});
    expect(checkout.status).toBe(201);
    expect(Number(checkout.body.data.order.subtotal_paise)).toBe(240000);
    expect(Number(checkout.body.data.order.shipping_paise)).toBe(0);
    expect(Number(checkout.body.data.order.total_paise)).toBe(240000);
    expect(checkout.body.data.reservation.status).toBe('active');
    const stock = await pool.query(
      'SELECT remaining_quantity,reserved_quantity FROM inventory_batches WHERE variant_id=$1',
      [ids.variant],
    );
    expect(stock.rows[0]).toMatchObject({ remaining_quantity: 10, reserved_quantity: 2 });
    expect((await agent.get('/api/v1/cart')).body.data.items).toHaveLength(0);
  });
  it('charges the flat fee at/below threshold and rejects changed stock before checkout', async () => {
    await pool.query('UPDATE product_variants SET price_paise=50000 WHERE id=$1', [ids.variant]);
    const item = await agent
      .post('/api/v1/cart/items')
      .set('X-CSRF-Token', csrf)
      .send({ variantId: ids.variant, quantity: 1 });
    expect(item.status).toBe(201);
    const c = await agent.post('/api/v1/cart/checkout').set('X-CSRF-Token', csrf).send({});
    expect(Number(c.body.data.order.shipping_paise)).toBe(10000);
    await agent
      .post('/api/v1/cart/items')
      .set('X-CSRF-Token', csrf)
      .send({ variantId: ids.variant, quantity: 1 });
    await pool.query(
      'UPDATE inventory_batches SET remaining_quantity=reserved_quantity WHERE variant_id=$1',
      [ids.variant],
    );
    const failed = await agent.post('/api/v1/cart/checkout').set('X-CSRF-Token', csrf).send({});
    expect(failed.status).toBe(409);
    expect(failed.body.error.code).toBe('CART_STOCK_CHANGED');
  });
  it('removes cart rows and returns address-required and inactive-product errors', async () => {
    const item = await agent
      .post('/api/v1/cart/items')
      .set('X-CSRF-Token', csrf)
      .send({ variantId: ids.variant, quantity: 1 });
    await agent.delete(`/api/v1/cart/items/${item.body.data.id}`).set('X-CSRF-Token', csrf);
    expect((await agent.get('/api/v1/cart')).body.data.items).toHaveLength(0);
    await agent
      .post('/api/v1/cart/items')
      .set('X-CSRF-Token', csrf)
      .send({ variantId: ids.variant, quantity: 1 });
    await pool.query('DELETE FROM customer_addresses WHERE user_id=$1', [ids.user]);
    const noAddress = await agent.post('/api/v1/cart/checkout').set('X-CSRF-Token', csrf).send({});
    expect(noAddress.status).toBe(409);
    await pool.query('UPDATE products SET is_active=false WHERE id=$1', [ids.product]);
    const inactive = await agent
      .post('/api/v1/cart/items')
      .set('X-CSRF-Token', csrf)
      .send({ variantId: ids.variant, quantity: 1 });
    expect(inactive.status).toBe(404);
  });
});
