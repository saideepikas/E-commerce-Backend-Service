import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'inventory-test-jwt-secret'.padEnd(48, 'x');
process.env.OTP_PEPPER = 'inventory-test-otp-secret'.padEnd(48, 'y');
const [{ pool }, { env }, { createApp }, { runMigrations }, { seedAdmin }, { InventoryService }] =
  await Promise.all([
    import('../src/config/database.js'),
    import('../src/config/env.js'),
    import('../src/app.js'),
    import('../src/scripts/migrate.js'),
    import('../src/scripts/seed-admin.js'),
    import('../src/services/inventory.service.js'),
  ]);
const enabled = Boolean(process.env.DATABASE_URL);
let app,
  service,
  admin,
  csrf,
  ids = {},
  ready = false;
async function cleanup() {
  await pool.query(
    'TRUNCATE admin_alerts,inventory_transactions,reservation_allocations,inventory_reservations,order_items,orders,inventory_batches,product_variants,products RESTART IDENTITY CASCADE',
  );
}
beforeAll(async () => {
  if (!enabled) return;
  if (new URL(process.env.DATABASE_URL).pathname.replace(/^\//, '') !== 'mango_ecommerce_test')
    throw Error('Inventory tests require mango_ecommerce_test');
  await runMigrations(pool);
  ready = true;
}, 30000);
beforeEach(async () => {
  if (!enabled) return;
  await cleanup();
  app = createApp({ pool, config: env, mailer: { sendOtp: async () => {} } });
  service = new InventoryService({ pool });
  await seedAdmin(pool, { ...env, adminInitialPassword: 'admin' });
  admin = request.agent(app);
  const login = await admin
    .post('/api/v1/admin/auth/password')
    .send({ email: env.adminEmail, password: 'admin' });
  expect(login.status).toBe(200);
  csrf = login.headers['x-csrf-token'];
  const p = await pool.query(
    "INSERT INTO products(id,name,slug,is_active) VALUES(gen_random_uuid(),'Test Mango','test-mango',true) RETURNING id",
  );
  ids.product = p.rows[0].id;
  const v = await pool.query(
    "INSERT INTO product_variants(id,product_id,sku,grade,package_weight_grams,price_paise,is_active) VALUES(gen_random_uuid(),$1,'TEST-1KG','A',1000,10000,true) RETURNING id",
    [ids.product],
  );
  ids.variant = v.rows[0].id;
});
afterAll(async () => {
  try {
    if (ready) await cleanup();
  } finally {
    await pool.end();
  }
});
describe.skipIf(!enabled)('inventory management and concurrency', () => {
  it('receives, adjusts, lists, tracks, expires and alerts on stock with admin-only access', async () => {
    expect((await request(app).get('/api/v1/admin/inventory/batches')).status).toBe(401);
    const bad = await admin
      .post('/api/v1/admin/inventory/batches')
      .set('X-CSRF-Token', csrf)
      .send({ variantId: ids.variant, quantityPackages: 2, expiresAt: '2026-02-30' });
    expect(bad.status).toBe(400);
    const received = await admin
      .post('/api/v1/admin/inventory/batches')
      .set('X-CSRF-Token', csrf)
      .send({
        variantId: ids.variant,
        quantityPackages: 5,
        stockedInAt: '2026-01-01',
        expiresAt: '2027-01-01',
      });
    expect(received.status).toBe(201);
    const batch = received.body.data;
    ids.batch = batch.id;
    expect(batch.remaining_quantity).toBe(5);
    const listing = await admin.get('/api/v1/admin/inventory/batches?variantId=' + ids.variant);
    expect(listing.status).toBe(200);
    expect(listing.body.data[0].available_packages).toBe(5);
    const add = await admin
      .post(`/api/v1/admin/inventory/batches/${ids.batch}/adjustments`)
      .set('X-CSRF-Token', csrf)
      .send({ direction: 'add', quantityPackages: 3, reason: 'Additional received cartons' });
    expect(add.status).toBe(201);
    expect(add.body.data.remaining_quantity).toBe(8);
    const noReason = await admin
      .post(`/api/v1/admin/inventory/batches/${ids.batch}/adjustments`)
      .set('X-CSRF-Token', csrf)
      .send({ direction: 'remove', quantityPackages: 1 });
    expect(noReason.status).toBe(400);
    const remove = await admin
      .post(`/api/v1/admin/inventory/batches/${ids.batch}/adjustments`)
      .set('X-CSRF-Token', csrf)
      .send({ direction: 'remove', quantityPackages: 2, reason: 'Damaged packaging' });
    expect(remove.status).toBe(201);
    expect(remove.body.data.remaining_quantity).toBe(6);
    const movements = await admin.get(`/api/v1/admin/inventory/movements?batchId=${ids.batch}`);
    expect(movements.status).toBe(200);
    expect(movements.body.data).toHaveLength(3);
    await pool.query(
      'UPDATE inventory_batches SET remaining_quantity=1,expires_at=CURRENT_DATE+1 WHERE id=$1',
      [ids.batch],
    );
    const job = await service.runExpiryChecks();
    expect(job.nearExpiryBatches).toBe(1);
    let alerts = await admin.get('/api/v1/admin/inventory/alerts?type=near_expiry');
    expect(alerts.body.data).toHaveLength(1);
    const dismiss = await admin
      .post(`/api/v1/admin/inventory/alerts/${alerts.body.data[0].id}/dismiss`)
      .set('X-CSRF-Token', csrf)
      .send({});
    expect(dismiss.status).toBe(200);
    await service.runExpiryChecks();
    const lowStock = await admin.get('/api/v1/admin/inventory/alerts?type=low_stock');
    expect(lowStock.body.data.some((alert) => alert.variant_id === ids.variant)).toBe(true);
    const stillDismissed = await admin.get(
      '/api/v1/admin/inventory/alerts?type=near_expiry&dismissed=true',
    );
    expect(stillDismissed.body.data).toHaveLength(1);
    await pool.query('UPDATE inventory_batches SET expires_at=CURRENT_DATE-1 WHERE id=$1', [
      ids.batch,
    ]);
    const expired = await service.runExpiryChecks();
    expect(expired.expiredBatches).toBe(1);
    const expiredList = await admin.get('/api/v1/admin/inventory/batches?status=expired');
    expect(expiredList.body.data[0].sellable_packages).toBe(0);
    alerts = await admin.get('/api/v1/admin/inventory/alerts?type=expired_stock');
    expect(alerts.body.data).toHaveLength(1);
  });
  it('serializes simultaneous reservations, prevents oversell, and releases/consumes only once', async () => {
    await pool.query(
      "INSERT INTO inventory_batches(id,variant_id,batch_number,received_quantity,remaining_quantity,expires_at,status) VALUES(gen_random_uuid(),$1,'RACE-EARLY',1,1,CURRENT_DATE+2,'active'),(gen_random_uuid(),$1,'RACE-LATE',2,2,CURRENT_DATE+10,'active')",
      [ids.variant],
    );
    const user = await pool.query('SELECT id FROM users WHERE lower(email)=lower($1)', [
      env.adminEmail,
    ]);
    const customerId = user.rows[0].id;
    async function order() {
      const o = await pool.query(
        "INSERT INTO orders(id,order_number,user_id,recipient_name,delivery_phone,address_line1,city,state_code,postal_code,subtotal_paise,shipping_paise,total_paise) VALUES(gen_random_uuid(),$1,$2,'A','9999999999','Line','Town','AP','516269',10000,0,10000) RETURNING id",
        [`INV-${Math.random().toString(36).slice(2)}`, customerId],
      );
      const i = await pool.query(
        "INSERT INTO order_items(id,order_id,product_id,variant_id,product_name,sku,grade,package_weight_grams,unit_price_paise,quantity,line_total_paise) VALUES(gen_random_uuid(),$1,$2,$3,'Test Mango','TEST-1KG','A',1000,10000,2,20000) RETURNING id",
        [o.rows[0].id, ids.product, ids.variant],
      );
      return {
        orderId: o.rows[0].id,
        lines: [{ orderItemId: i.rows[0].id, variantId: ids.variant, quantity: 2 }],
      };
    }
    const [a, b] = await Promise.all([order(), order()]);
    const results = await Promise.allSettled([
      service.reserveForOrder(a),
      service.reserveForOrder(b),
    ]);
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(
      results.filter((x) => x.status === 'rejected' && x.reason.code === 'INSUFFICIENT_STOCK'),
    ).toHaveLength(1);
    const batch = await pool.query(
      'SELECT SUM(remaining_quantity)::int AS remaining_quantity,SUM(reserved_quantity)::int AS reserved_quantity FROM inventory_batches WHERE variant_id=$1',
      [ids.variant],
    );
    expect(batch.rows[0]).toMatchObject({ remaining_quantity: 3, reserved_quantity: 2 });
    const success = results.find((x) => x.status === 'fulfilled').value;
    const fefo = await pool.query(
      'SELECT b.batch_number,a.quantity FROM reservation_allocations a JOIN inventory_batches b ON b.id=a.batch_id WHERE a.reservation_id=$1 ORDER BY b.expires_at,b.stocked_in_at,b.id',
      [success.reservationId],
    );
    expect(fefo.rows.map((row) => row.batch_number)).toEqual(['RACE-EARLY', 'RACE-LATE']);
    const blockedRemoval = await admin
      .post(
        `/api/v1/admin/inventory/batches/${(await pool.query('SELECT id FROM inventory_batches WHERE variant_id=$1', [ids.variant])).rows[0].id}/adjustments`,
      )
      .set('X-CSRF-Token', csrf)
      .send({ direction: 'remove', quantityPackages: 2, reason: 'Must not remove reserved stock' });
    expect(blockedRemoval.status).toBe(409);
    await service.releaseReservation(success.reservationId);
    await service.releaseReservation(success.reservationId);
    const released = await pool.query(
      'SELECT SUM(reserved_quantity)::int AS reserved_quantity FROM inventory_batches WHERE variant_id=$1',
      [ids.variant],
    );
    expect(released.rows[0].reserved_quantity).toBe(0);
    const newOrder = await order();
    const reservation = await service.reserveForOrder(newOrder);
    await service.consumeReservation(reservation.reservationId);
    await service.consumeReservation(reservation.reservationId);
    const final = await pool.query(
      'SELECT SUM(remaining_quantity)::int AS remaining_quantity,SUM(reserved_quantity)::int AS reserved_quantity FROM inventory_batches WHERE variant_id=$1',
      [ids.variant],
    );
    expect(final.rows[0]).toMatchObject({ remaining_quantity: 1, reserved_quantity: 0 });
  });
});
