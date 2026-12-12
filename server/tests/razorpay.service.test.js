import crypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'razorpay-test-jwt-secret'.padEnd(48, 'x');
process.env.OTP_PEPPER = 'razorpay-test-otp-secret'.padEnd(48, 'y');
const [{ pool }, { env }, { runMigrations }, { InventoryService }, { RazorpayService }] =
  await Promise.all([
    import('../src/config/database.js'),
    import('../src/config/env.js'),
    import('../src/scripts/migrate.js'),
    import('../src/services/inventory.service.js'),
    import('../src/services/razorpay.service.js'),
  ]);
const enabled = Boolean(process.env.DATABASE_URL);
let ready = false,
  inventory,
  gateway,
  fixture = {};
const testConfig = {
  ...env,
  razorpayKeyId: 'rzp_test_key',
  razorpayKeySecret: 'test_key_secret',
  razorpayWebhookSecret: 'test_webhook_secret',
};
async function clean() {
  await pool.query(
    'TRUNCATE payment_webhook_events,payments,inventory_transactions,reservation_allocations,inventory_reservations,order_items,orders,inventory_batches,product_variants,products RESTART IDENTITY CASCADE',
  );
  await pool.query("DELETE FROM users WHERE email='pay-test@example.com'");
}
beforeAll(async () => {
  if (!enabled) return;
  if (new URL(process.env.DATABASE_URL).pathname.replace(/^\//, '') !== 'mango_ecommerce_test')
    throw Error('Payment tests require mango_ecommerce_test');
  await runMigrations(pool);
  ready = true;
}, 30000);
beforeEach(async () => {
  if (!enabled) return;
  await clean();
  inventory = new InventoryService({ pool });
  await pool
    .query(
      "INSERT INTO users(id,email,password_hash,role,email_verified_at,is_active) VALUES(gen_random_uuid(),'pay-test@example.com','test-hash','customer',now(),true) RETURNING id",
    )
    .then((r) => (fixture.userId = r.rows[0].id));
  const p = await pool.query(
    "INSERT INTO products(id,name,slug) VALUES(gen_random_uuid(),'Payment Mango','payment-mango') RETURNING id",
  );
  fixture.productId = p.rows[0].id;
  const v = await pool.query(
    "INSERT INTO product_variants(id,product_id,sku,grade,package_weight_grams,price_paise) VALUES(gen_random_uuid(),$1,'PAY-1KG','A',1000,50000) RETURNING id",
    [fixture.productId],
  );
  fixture.variantId = v.rows[0].id;
  await pool.query(
    "INSERT INTO inventory_batches(id,variant_id,batch_number,received_quantity,remaining_quantity,expires_at,status) VALUES(gen_random_uuid(),$1,'PAY-BATCH',5,5,CURRENT_DATE+10,'active')",
    [fixture.variantId],
  );
  const o = await pool.query(
    "INSERT INTO orders(id,order_number,user_id,status,payment_status,subtotal_paise,shipping_paise,total_paise,recipient_name,delivery_phone,address_line1,city,state_code,postal_code) VALUES(gen_random_uuid(),'PAY-ORDER',$1,'pending_payment','pending',50000,10000,60000,'Tester','9999999999','Line','Town','AP','516269') RETURNING id",
    [fixture.userId],
  );
  fixture.orderId = o.rows[0].id;
  const i = await pool.query(
    "INSERT INTO order_items(id,order_id,product_id,variant_id,product_name,sku,grade,package_weight_grams,unit_price_paise,quantity,line_total_paise) VALUES(gen_random_uuid(),$1,$2,$3,'Payment Mango','PAY-1KG','A',1000,50000,1,50000) RETURNING id",
    [fixture.orderId, fixture.productId, fixture.variantId],
  );
  fixture.itemId = i.rows[0].id;
  const r = await inventory.reserveForOrder({
    orderId: fixture.orderId,
    lines: [{ orderItemId: fixture.itemId, variantId: fixture.variantId, quantity: 1 }],
  });
  fixture.reservationId = r.reservationId;
  const paidPayment = {
    id: 'pay_test_123',
    order_id: 'order_test_123',
    amount: 60000,
    currency: 'INR',
    status: 'captured',
  };
  gateway = new RazorpayService({
    pool,
    inventoryService: inventory,
    config: testConfig,
    client: {
      orders: { create: async () => ({ id: 'order_test_123' }) },
      payments: { fetch: async () => paidPayment },
    },
  });
  const payment = await pool.query(
    "INSERT INTO payments(id,order_id,attempt_number,razorpay_order_id,amount_paise,status,method) VALUES(gen_random_uuid(),$1,1,'order_test_123',60000,'pending','upi') RETURNING id",
    [fixture.orderId],
  );
  fixture.paymentId = payment.rows[0].id;
});
afterAll(async () => {
  try {
    if (ready) await clean();
  } finally {
    await pool.end();
  }
});
const signature = (order, pay) =>
  crypto.createHmac('sha256', testConfig.razorpayKeySecret).update(`${order}|${pay}`).digest('hex');
const webhookSignature = (body) =>
  crypto.createHmac('sha256', testConfig.razorpayWebhookSecret).update(body).digest('hex');
describe.skipIf(!enabled)('Razorpay payment verification', () => {
  it('creates a server-side Razorpay order with the calculated amount and returns no secret', async () => {
    await pool.query("UPDATE payments SET razorpay_order_id=NULL,status='failed' WHERE id=$1", [
      fixture.paymentId,
    ]);
    let sent;
    gateway.client.orders.create = async (payload) => {
      sent = payload;
      return { id: 'order_test_created' };
    };
    const order = (await pool.query('SELECT * FROM orders WHERE id=$1', [fixture.orderId])).rows[0];
    const result = await gateway.createOrderPayment({
      order,
      reservation: { reservationId: fixture.reservationId },
    });
    expect(sent).toMatchObject({ amount: 60000, currency: 'INR' });
    expect(result).toMatchObject({
      razorpayOrderId: 'order_test_created',
      keyId: 'rzp_test_key',
      method: 'upi',
    });
    expect(result).not.toHaveProperty('keySecret');
  });
  it('verifies successful callback and consumes reserved inventory once', async () => {
    const result = await gateway.verifyCheckout(fixture.userId, fixture.paymentId, {
      razorpay_order_id: 'order_test_123',
      razorpay_payment_id: 'pay_test_123',
      razorpay_signature: signature('order_test_123', 'pay_test_123'),
    });
    expect(result.paymentStatus).toBe('paid');
    expect(
      (
        await gateway.verifyCheckout(fixture.userId, fixture.paymentId, {
          razorpay_order_id: 'order_test_123',
          razorpay_payment_id: 'pay_test_123',
          razorpay_signature: signature('order_test_123', 'pay_test_123'),
        })
      ).idempotent,
    ).toBe(true);
    expect(
      (
        await pool.query(
          'SELECT remaining_quantity,reserved_quantity FROM inventory_batches WHERE variant_id=$1',
          [fixture.variantId],
        )
      ).rows[0],
    ).toMatchObject({ remaining_quantity: 4, reserved_quantity: 0 });
  });
  it('rejects invalid signature and releases reservation on trusted failed payment', async () => {
    await expect(
      gateway.verifyCheckout(fixture.userId, fixture.paymentId, {
        razorpay_order_id: 'order_test_123',
        razorpay_payment_id: 'pay_test_123',
        razorpay_signature: '0'.repeat(64),
      }),
    ).rejects.toMatchObject({ code: 'SIGNATURE_INVALID' });
    gateway.client.payments.fetch = async () => ({
      id: 'pay_test_fail',
      order_id: 'order_test_123',
      amount: 60000,
      currency: 'INR',
      status: 'failed',
      error_code: 'BAD_REQUEST_ERROR',
    });
    const result = await gateway.verifyCheckout(fixture.userId, fixture.paymentId, {
      razorpay_order_id: 'order_test_123',
      razorpay_payment_id: 'pay_test_fail',
      razorpay_signature: signature('order_test_123', 'pay_test_fail'),
    });
    expect(result.paymentStatus).toBe('failed');
    expect(
      (
        await pool.query('SELECT reserved_quantity FROM inventory_batches WHERE variant_id=$1', [
          fixture.variantId,
        ])
      ).rows[0].reserved_quantity,
    ).toBe(0);
  });
  it('deduplicates signed webhook retries and applies capture only once', async () => {
    const raw = Buffer.from(
      JSON.stringify({
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: 'pay_test_123',
              order_id: 'order_test_123',
              amount: 60000,
              currency: 'INR',
              status: 'captured',
            },
          },
        },
      }),
    );
    const args = { rawBody: raw, signature: webhookSignature(raw), eventId: 'evt_test_001' };
    expect((await gateway.handleWebhook(args)).received).toBe(true);
    expect((await gateway.handleWebhook(args)).duplicate).toBe(true);
    expect(
      (
        await pool.query(
          "SELECT COUNT(*)::int AS n FROM inventory_transactions WHERE transaction_type='sale'",
        )
      ).rows[0].n,
    ).toBe(1);
  });
  it('rejects a webhook with an invalid signature before recording it', async () => {
    const raw = Buffer.from(JSON.stringify({ event: 'payment.captured' }));
    await expect(
      gateway.handleWebhook({ rawBody: raw, signature: '0'.repeat(64), eventId: 'evt_bad_sig' }),
    ).rejects.toMatchObject({ code: 'INVALID_WEBHOOK_SIGNATURE' });
    expect(
      (await pool.query('SELECT COUNT(*)::int AS n FROM payment_webhook_events')).rows[0].n,
    ).toBe(0);
  });
  it('reacquires FEFO stock for a delayed successful payment after reservation release', async () => {
    await pool.query(
      "UPDATE inventory_reservations SET expires_at=now()-interval '1 minute' WHERE id=$1",
      [fixture.reservationId],
    );
    expect(await inventory.expireReservations()).toMatchObject({ released: 1 });
    expect(
      (await pool.query('SELECT status FROM payments WHERE id=$1', [fixture.paymentId])).rows[0]
        .status,
    ).toBe('abandoned');
    const result = await gateway.verifyCheckout(fixture.userId, fixture.paymentId, {
      razorpay_order_id: 'order_test_123',
      razorpay_payment_id: 'pay_test_123',
      razorpay_signature: signature('order_test_123', 'pay_test_123'),
    });
    expect(result.paymentStatus).toBe('paid');
    expect(
      (
        await pool.query(
          'SELECT status FROM inventory_reservations WHERE order_id=$1 ORDER BY created_at DESC LIMIT 1',
          [fixture.orderId],
        )
      ).rows[0].status,
    ).toBe('consumed');
  });
  it('keeps an explicitly cancelled order cancelled when a late payment arrives', async () => {
    await inventory.releaseReservation(fixture.reservationId, 'released');
    await pool.query("UPDATE orders SET status='cancelled',cancelled_at=now() WHERE id=$1", [
      fixture.orderId,
    ]);
    await pool.query(
      "INSERT INTO admin_audit_logs(id,actor_user_id,action,entity_type,entity_id,after_data) VALUES(gen_random_uuid(),$1,'order.admin_cancelled','order',$2,'{}'::jsonb)",
      [fixture.userId, fixture.orderId],
    );
    const result = await gateway.verifyCheckout(fixture.userId, fixture.paymentId, {
      razorpay_order_id: 'order_test_123',
      razorpay_payment_id: 'pay_test_123',
      razorpay_signature: signature('order_test_123', 'pay_test_123'),
    });
    expect(result).toMatchObject({
      paymentStatus: 'paid',
      orderStatus: 'cancelled',
      reconciliation: 'manual_refund_required',
    });
    expect(
      (await pool.query('SELECT status,payment_status FROM orders WHERE id=$1', [fixture.orderId]))
        .rows[0],
    ).toMatchObject({ status: 'cancelled', payment_status: 'paid' });
    expect(
      (
        await pool.query(
          'SELECT remaining_quantity,reserved_quantity FROM inventory_batches WHERE variant_id=$1',
          [fixture.variantId],
        )
      ).rows[0],
    ).toMatchObject({ remaining_quantity: 5, reserved_quantity: 0 });
  });
});
