import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'order-workflow-test-secret'.padEnd(48, 'x');
process.env.OTP_PEPPER = 'order-workflow-otp-secret'.padEnd(48, 'y');
const [{ pool }, { env }, { createApp }, { runMigrations }, { seedAdmin }] = await Promise.all([
  import('../src/config/database.js'),
  import('../src/config/env.js'),
  import('../src/app.js'),
  import('../src/scripts/migrate.js'),
  import('../src/scripts/seed-admin.js'),
]);
const enabled = Boolean(process.env.DATABASE_URL);
let app,
  customer,
  admin,
  customerCsrf,
  adminCsrf,
  mailbox = [],
  ids = {},
  ready = false;

async function clean() {
  await pool.query(
    'TRUNCATE admin_audit_logs,payment_webhook_events,payments,inventory_transactions,reservation_allocations,inventory_reservations,order_items,orders,inventory_batches,product_variants,products RESTART IDENTITY CASCADE',
  );
  await pool.query("DELETE FROM users WHERE email='order-test@example.com'");
}

async function makeOrder({ status = 'placed', paymentStatus = 'paid' } = {}) {
  const order = await pool.query(
    "INSERT INTO orders(id,order_number,user_id,status,payment_status,subtotal_paise,shipping_paise,total_paise,recipient_name,delivery_phone,address_line1,city,state_code,postal_code,placed_at) VALUES(gen_random_uuid(),$1,$2,$3,$4,120000,0,120000,'Mango Buyer','9999999999','1 Orchard Road','Rayachoty','AP','516269',now()) RETURNING id,order_number",
    [`ORD-${Date.now()}-${Math.floor(Math.random() * 10000)}`, ids.user, status, paymentStatus],
  );
  const item = await pool.query(
    "INSERT INTO order_items(id,order_id,product_id,variant_id,product_name,sku,grade,package_weight_grams,unit_price_paise,quantity,line_total_paise) VALUES(gen_random_uuid(),$1,$2,$3,'Banganapalli','ORD-1KG','A',1000,120000,1,120000) RETURNING id",
    [order.rows[0].id, ids.product, ids.variant],
  );
  if (paymentStatus !== 'pending') {
    await pool.query(
      "INSERT INTO payments(id,order_id,attempt_number,razorpay_order_id,razorpay_payment_id,amount_paise,status,method,paid_at) VALUES(gen_random_uuid(),$1,1,$2,$3,120000,$4,'upi',now())",
      [
        order.rows[0].id,
        `rz_ord_${order.rows[0].id}`,
        `rz_pay_${order.rows[0].id}`,
        paymentStatus === 'paid' ? 'captured' : 'failed',
      ],
    );
  }
  return { ...order.rows[0], itemId: item.rows[0].id };
}

beforeAll(async () => {
  if (!enabled) return;
  if (new URL(process.env.DATABASE_URL).pathname.replace(/^\//, '') !== 'mango_ecommerce_test')
    throw Error('Order tests require mango_ecommerce_test');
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
    mailer: { sendOtp: async (message) => mailbox.push(message) },
  });
  await seedAdmin(pool, { ...env, adminInitialPassword: 'admin' });
  admin = request.agent(app);
  const al = await admin
    .post('/api/v1/admin/auth/password')
    .send({ email: env.adminEmail, password: 'admin' });
  expect(al.status).toBe(200);
  adminCsrf = al.headers['x-csrf-token'];
  customer = request.agent(app);
  await customer.post('/api/v1/auth/customers/signup').send({
    email: 'order-test@example.com',
    password: 'order-test-pass-123',
    phone: '+919999999999',
  });
  await customer
    .post('/api/v1/auth/customers/signup/verify-otp')
    .send({ email: 'order-test@example.com', otp: mailbox.at(-1).code });
  const cl = await customer
    .post('/api/v1/auth/login')
    .send({ email: 'order-test@example.com', password: 'order-test-pass-123' });
  expect(cl.status).toBe(200);
  customerCsrf = cl.headers['x-csrf-token'];
  ids.user = (
    await pool.query("SELECT id FROM users WHERE email='order-test@example.com'")
  ).rows[0].id;
  const product = await pool.query(
    "INSERT INTO products(id,name,slug) VALUES(gen_random_uuid(),'Order Mango','order-mango') RETURNING id",
  );
  ids.product = product.rows[0].id;
  const variant = await pool.query(
    "INSERT INTO product_variants(id,product_id,sku,grade,package_weight_grams,price_paise) VALUES(gen_random_uuid(),$1,'ORD-1KG','A',1000,120000) RETURNING id",
    [ids.product],
  );
  ids.variant = variant.rows[0].id;
});

afterAll(async () => {
  try {
    if (ready) await clean();
  } finally {
    await pool.end();
  }
});

describe.skipIf(!enabled)('customer and admin order lifecycle API', () => {
  it('lists the customer order history and provides immutable item/address/payment details', async () => {
    const order = await makeOrder();
    const list = await customer.get('/api/v1/orders?page=1&limit=10');
    expect(list.status).toBe(200);
    expect(list.body.data[0]).toMatchObject({
      id: order.id,
      order_number: order.order_number,
      status: 'placed',
      payment_status: 'paid',
    });
    const detail = await customer.get(`/api/v1/orders/${order.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.items[0]).toMatchObject({
      product_name: 'Banganapalli',
      quantity: 1,
      unit_price_paise: 120000,
    });
    expect(detail.body.data.deliveryAddress).toMatchObject({
      recipientName: 'Mango Buyer',
      stateCode: 'AP',
      postalCode: '516269',
    });
    expect(detail.body.data.payments[0]).toMatchObject({
      status: 'captured',
      amount_paise: 120000,
    });
    expect((await customer.get('/api/v1/admin/orders')).status).toBe(403);
  });

  it('hides another customers order and blocks cancellation while provider payment is unresolved', async () => {
    const foreignOrder = await makeOrder();
    await pool.query('UPDATE orders SET user_id=$2 WHERE id=$1', [
      foreignOrder.id,
      (await pool.query('SELECT id FROM users WHERE lower(email)=lower($1)', [env.adminEmail]))
        .rows[0].id,
    ]);
    expect((await customer.get(`/api/v1/orders/${foreignOrder.id}`)).status).toBe(404);

    const pending = await makeOrder({ status: 'pending_payment', paymentStatus: 'pending' });
    await pool.query(
      "INSERT INTO payments(id,order_id,attempt_number,amount_paise,status,method) VALUES(gen_random_uuid(),$1,1,120000,'pending','upi')",
      [pending.id],
    );
    const response = await customer
      .post(`/api/v1/orders/${pending.id}/cancel`)
      .set('X-CSRF-Token', customerCsrf)
      .send({});
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('PAYMENT_RECONCILIATION_PENDING');
  });

  it('enforces paid placed → packed → dispatched → delivered and retains tracking data', async () => {
    const order = await makeOrder();
    const badJump = await admin
      .patch(`/api/v1/admin/orders/${order.id}/status`)
      .set('X-CSRF-Token', adminCsrf)
      .send({ status: 'delivered' });
    expect(badJump.status).toBe(409);
    const packed = await admin
      .patch(`/api/v1/admin/orders/${order.id}/status`)
      .set('X-CSRF-Token', adminCsrf)
      .send({ status: 'packed' });
    expect(packed.status).toBe(200);
    const missingDispatchInfo = await admin
      .post(`/api/v1/admin/orders/${order.id}/dispatch`)
      .set('X-CSRF-Token', adminCsrf)
      .send({ parcelOrderId: 'PKG-123' });
    expect(missingDispatchInfo.status).toBe(400);
    const dispatched = await admin
      .post(`/api/v1/admin/orders/${order.id}/dispatch`)
      .set('X-CSRF-Token', adminCsrf)
      .send({ parcelOrderId: 'PKG-123', trackingUrl: 'https://courier.example/track/PKG-123' });
    expect(dispatched.status).toBe(200);
    expect(dispatched.body.data).toMatchObject({
      status: 'dispatched',
      parcel_order_id: 'PKG-123',
    });
    const customerCancel = await customer
      .post(`/api/v1/orders/${order.id}/cancel`)
      .set('X-CSRF-Token', customerCsrf)
      .send({});
    expect(customerCancel.status).toBe(409);
    const delivered = await admin
      .patch(`/api/v1/admin/orders/${order.id}/status`)
      .set('X-CSRF-Token', adminCsrf)
      .send({ status: 'delivered' });
    expect(delivered.status).toBe(200);
    const detail = await customer.get(`/api/v1/orders/${order.id}`);
    expect(detail.body.data).toMatchObject({
      status: 'delivered',
      parcel_order_id: 'PKG-123',
      tracking_url: 'https://courier.example/track/PKG-123',
      payment_status: 'paid',
    });
  });

  it('releases held stock once on eligible cancellation and keeps payment status independent', async () => {
    const order = await makeOrder({ status: 'pending_payment', paymentStatus: 'pending' });
    const batch = await pool.query(
      "INSERT INTO inventory_batches(id,variant_id,batch_number,received_quantity,remaining_quantity,reserved_quantity,expires_at,status) VALUES(gen_random_uuid(),$1,'ORDER-CANCEL',3,3,1,CURRENT_DATE+10,'active') RETURNING id",
      [ids.variant],
    );
    const reservation = await pool.query(
      "INSERT INTO inventory_reservations(id,order_id,status,expires_at) VALUES(gen_random_uuid(),$1,'active',now()+interval '10 minutes') RETURNING id",
      [order.id],
    );
    await pool.query(
      'INSERT INTO reservation_allocations(id,reservation_id,batch_id,order_item_id,quantity) VALUES(gen_random_uuid(),$1,$2,$3,1)',
      [reservation.rows[0].id, batch.rows[0].id, order.itemId],
    );
    await pool.query("UPDATE payments SET status='abandoned' WHERE order_id=$1", [order.id]);
    const cancelled = await customer
      .post(`/api/v1/orders/${order.id}/cancel`)
      .set('X-CSRF-Token', customerCsrf)
      .send({ reason: 'Changed my mind' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data).toMatchObject({
      status: 'cancelled',
      paymentStatus: 'pending',
      refundMessage: null,
    });
    await customer
      .post(`/api/v1/orders/${order.id}/cancel`)
      .set('X-CSRF-Token', customerCsrf)
      .send({});
    expect(
      (
        await pool.query('SELECT reserved_quantity FROM inventory_batches WHERE id=$1', [
          batch.rows[0].id,
        ])
      ).rows[0].reserved_quantity,
    ).toBe(0);
    expect(
      (
        await pool.query(
          "SELECT COUNT(*)::int AS n FROM inventory_transactions WHERE transaction_type='release'",
        )
      ).rows[0].n,
    ).toBe(1);
  });

  it('supports customer cancellation before dispatch and audited manual refund progression', async () => {
    const order = await makeOrder();
    const cancelled = await customer
      .post(`/api/v1/orders/${order.id}/cancel`)
      .set('X-CSRF-Token', customerCsrf)
      .send({ reason: 'Please cancel' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data).toMatchObject({
      status: 'cancelled',
      paymentStatus: 'paid',
      refundMessage: 'Your refund will be initiated shortly.',
    });
    const started = await admin
      .patch(`/api/v1/admin/orders/${order.id}/refund`)
      .set('X-CSRF-Token', adminCsrf)
      .send({ status: 'refund_initiated', amountPaise: 50000 });
    expect(started.status).toBe(200);
    expect(started.body.data).toMatchObject({
      status: 'refund_initiated',
      payment_status: 'refund_pending',
      refund_amount_paise: 50000,
    });
    const processed = await admin
      .patch(`/api/v1/admin/orders/${order.id}/refund`)
      .set('X-CSRF-Token', adminCsrf)
      .send({ status: 'refund_processed', amountPaise: 50000 });
    expect(processed.status).toBe(200);
    expect(processed.body.data).toMatchObject({
      status: 'refund_processed',
      payment_status: 'partially_refunded',
    });
    expect(
      (
        await pool.query('SELECT COUNT(*)::int AS n FROM admin_audit_logs WHERE entity_id=$1', [
          order.id,
        ])
      ).rows[0].n,
    ).toBe(3);
  });

  it('searches and filters admin orders and permits admin cancellation after delivery without restoring sold stock', async () => {
    const order = await makeOrder({ status: 'delivered' });
    const filtered = await admin.get(
      `/api/v1/admin/orders?q=${order.order_number}&status=delivered&customerId=${ids.user}`,
    );
    expect(filtered.status).toBe(200);
    expect(filtered.body.meta.total).toBe(1);
    const cancelled = await admin
      .post(`/api/v1/admin/orders/${order.id}/cancel`)
      .set('X-CSRF-Token', adminCsrf)
      .send({ reason: 'Business cancellation; manual refund required' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data).toMatchObject({
      status: 'cancelled',
      manualRefundRequired: true,
      paymentStatus: 'paid',
    });
    expect(
      (
        await admin
          .patch(`/api/v1/admin/orders/${order.id}/status`)
          .set('X-CSRF-Token', adminCsrf)
          .send({ status: 'packed' })
      ).status,
    ).toBe(409);
  });
});
