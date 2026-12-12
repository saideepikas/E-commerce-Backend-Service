import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'analytics-test-jwt-secret'.padEnd(48, 'x');
process.env.OTP_PEPPER = 'analytics-test-otp-secret'.padEnd(48, 'y');
const [{ pool }, { env }, { createApp }, { runMigrations }, { seedAdmin }] = await Promise.all([
  import('../src/config/database.js'),
  import('../src/config/env.js'),
  import('../src/app.js'),
  import('../src/scripts/migrate.js'),
  import('../src/scripts/seed-admin.js'),
]);
const enabled = Boolean(process.env.DATABASE_URL);
let app,
  admin,
  userId,
  productIds = {},
  variantIds = {},
  ready = false;
async function clean() {
  await pool.query(
    'TRUNCATE admin_audit_logs,payments,order_items,orders,product_variants,products RESTART IDENTITY CASCADE',
  );
}
beforeAll(async () => {
  if (!enabled) return;
  if (new URL(process.env.DATABASE_URL).pathname.replace(/^\//, '') !== 'mango_ecommerce_test')
    throw Error('Analytics tests require mango_ecommerce_test');
  await runMigrations(pool);
  ready = true;
}, 30000);
beforeEach(async () => {
  if (!enabled) return;
  await clean();
  await seedAdmin(pool, { ...env, adminInitialPassword: 'admin' });
  app = createApp({ pool, config: env, mailer: { sendOtp: async () => {} } });
  admin = request.agent(app);
  const login = await admin
    .post('/api/v1/admin/auth/password')
    .send({ email: env.adminEmail, password: 'admin' });
  expect(login.status).toBe(200);
  userId = (await pool.query('SELECT id FROM users WHERE lower(email)=lower($1)', [env.adminEmail]))
    .rows[0].id;
  for (const [name, slug, sku] of [
    ['Banganapalli', 'banganapalli-analytics', 'BA-1KG'],
    ['Alphonso', 'alphonso-analytics', 'AL-500G'],
  ]) {
    const p = await pool.query(
      'INSERT INTO products(id,name,slug) VALUES(gen_random_uuid(),$1,$2) RETURNING id',
      [name, slug],
    );
    productIds[name] = p.rows[0].id;
    const grams = name === 'Banganapalli' ? 1000 : 500;
    const v = await pool.query(
      "INSERT INTO product_variants(id,product_id,sku,grade,package_weight_grams,price_paise) VALUES(gen_random_uuid(),$1,$2,'A',$3,10000) RETURNING id",
      [p.rows[0].id, sku, grams],
    );
    variantIds[name] = v.rows[0].id;
  }
  const scenarios = [
    {
      number: 'AN-PAID-REFUND',
      status: 'refund_processed',
      pay: 'partially_refunded',
      total: 200000,
      refund: 50000,
      refundStatus: 'processed',
      date: 'CURRENT_DATE',
    },
    {
      number: 'AN-FAILED',
      status: 'cancelled',
      pay: 'failed',
      total: 100000,
      refund: 0,
      date: 'CURRENT_DATE',
    },
    {
      number: 'AN-PENDING',
      status: 'pending_payment',
      pay: 'pending',
      total: 50000,
      refund: 0,
      date: 'CURRENT_DATE',
    },
    {
      number: 'AN-DELIVERED',
      status: 'delivered',
      pay: 'paid',
      total: 100000,
      refund: 0,
      date: 'CURRENT_DATE-1',
    },
  ];
  for (const [index, s] of scenarios.entries()) {
    const order = await pool.query(
      `INSERT INTO orders(id,order_number,user_id,status,payment_status,subtotal_paise,shipping_paise,total_paise,recipient_name,delivery_phone,address_line1,city,state_code,postal_code,refund_amount_paise,refund_status,created_at) VALUES(gen_random_uuid(),$1,$2,$3,$4,$5,0,$5,'Analytics Buyer','9999999999','Street','Rayachoty','AP','516269',$6,$7,timezone('Asia/Kolkata',(${s.date})::date)::timestamp AT TIME ZONE 'Asia/Kolkata') RETURNING id`,
      [s.number, userId, s.status, s.pay, s.total, s.refund, s.refundStatus || null],
    );
    if (s.pay === 'partially_refunded' || s.pay === 'paid') {
      await pool.query(
        "INSERT INTO payments(id,order_id,attempt_number,amount_paise,status,method,paid_at) VALUES(gen_random_uuid(),$1,1,$2,'captured','upi',now())",
        [order.rows[0].id, s.total],
      );
    }
    const varName = index === 1 ? 'Alphonso' : 'Banganapalli';
    const qty = index === 1 ? 5 : index === 3 ? 1 : 1;
    const lineAmount = index === 1 ? 50000 : index === 3 ? 100000 : index === 2 ? 50000 : 120000;
    const unitPrice = lineAmount / qty;
    await pool.query(
      "INSERT INTO order_items(id,order_id,product_id,variant_id,product_name,sku,grade,package_weight_grams,unit_price_paise,quantity,line_total_paise) VALUES(gen_random_uuid(),$1,$2,$3,$4,$5,'A',$6,$7,$8,$9)",
      [
        order.rows[0].id,
        productIds[varName],
        variantIds[varName],
        varName,
        varName === 'Banganapalli' ? 'BA-1KG' : 'AL-500G',
        varName === 'Banganapalli' ? 1000 : 500,
        unitPrice,
        qty,
        lineAmount,
      ],
    );
  }
});
afterAll(async () => {
  try {
    if (ready) await clean();
  } finally {
    await pool.end();
  }
});

describe.skipIf(!enabled)('admin analytics', () => {
  it('matches manually calculated overview, variety/package totals and trends; excludes failed/unpaid sales', async () => {
    expect((await request(app).get('/api/v1/admin/analytics')).status).toBe(401);
    expect((await admin.get('/api/v1/admin/analytics?from=2026-01-01&to=2026-01-31')).status).toBe(
      200,
    );
    const response = await admin.get(
      '/api/v1/admin/analytics?from=2020-01-01&to=2035-12-31&interval=daily',
    );
    expect(response.status).toBe(200);
    const { overview, products, packageSizes, trends } = response.body.data;
    expect(overview).toMatchObject({
      total_orders: 4,
      successful_orders: 2,
      pending_orders: 1,
      dispatched_orders: 0,
      completed_orders: 1,
      cancelled_orders: 1,
      gross_order_value_paise: 450000,
      successful_payment_value_paise: 300000,
      refund_value_paise: 50000,
      net_sales_paise: 250000,
    });
    expect(products).toEqual([
      { product_name: 'Banganapalli', quantity_sold: 2, sales_value_paise: 220000 },
    ]);
    expect(packageSizes).toEqual([
      { package_weight_grams: 1000, quantity_sold: 2, sales_value_paise: 220000 },
    ]);
    expect(trends).toHaveLength(2);
    expect(trends.reduce((sum, row) => sum + row.sales_paise, 0)).toBe(300000);
    expect(trends.reduce((sum, row) => sum + row.refunds_paise, 0)).toBe(50000);
    for (const interval of ['weekly', 'monthly']) {
      const grouped = await admin.get(
        `/api/v1/admin/analytics?from=2020-01-01&to=2035-12-31&interval=${interval}`,
      );
      expect(grouped.status).toBe(200);
      expect(grouped.body.data.trends).toHaveLength(1);
      expect(grouped.body.data.trends[0].sales_paise).toBe(300000);
    }
    expect((await admin.get('/api/v1/admin/analytics?from=2030-02-01&to=2030-01-01')).status).toBe(
      400,
    );
  });
});
