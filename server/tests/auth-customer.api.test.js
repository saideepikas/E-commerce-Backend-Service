import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-only-jwt-secret-'.padEnd(48, 'x');
process.env.OTP_PEPPER = 'test-only-otp-pepper-'.padEnd(48, 'y');

const [{ pool }, { env }, { createApp }, { runMigrations }, { seedAdmin }] = await Promise.all([
  import('../src/config/database.js'),
  import('../src/config/env.js'),
  import('../src/app.js'),
  import('../src/scripts/migrate.js'),
  import('../src/scripts/seed-admin.js'),
]);

let mailbox;
let app;
let databaseReady = false;

async function createVerifiedCustomer({
  email = 'customer@example.com',
  password = 'customer-pass-123',
} = {}) {
  const agent = request.agent(app);
  const signup = await agent
    .post('/api/v1/auth/customers/signup')
    .send({ email, password, phone: '+919999999999' });
  expect(signup.status).toBe(202);
  const sentCode = mailbox.at(-1).code;
  const verify = await agent
    .post('/api/v1/auth/customers/signup/verify-otp')
    .send({ email, otp: sentCode });
  expect(verify.status).toBe(200);
  const login = await agent.post('/api/v1/auth/login').send({ email, password });
  expect(login.status).toBe(200);
  return { agent, csrf: login.headers['x-csrf-token'], user: login.body.data.user };
}

beforeAll(async () => {
  if (!process.env.DATABASE_URL)
    throw new Error('Set DATABASE_URL to a disposable PostgreSQL test database.');
  const testDatabaseName = new URL(process.env.DATABASE_URL).pathname.replace(/^\//, '');
  if (testDatabaseName !== 'mango_ecommerce_test') {
    throw new Error(
      'Refusing to run destructive API tests unless DATABASE_URL targets mango_ecommerce_test.',
    );
  }
  await runMigrations(pool);
  databaseReady = true;
}, 30_000);

beforeEach(async () => {
  await pool.query(
    `TRUNCATE password_recovery_grants, email_otp_challenges, auth_sessions,
      customer_addresses, users RESTART IDENTITY CASCADE`,
  );
  mailbox = [];
  app = createApp({
    pool,
    config: env,
    mailer: { sendOtp: async (message) => mailbox.push(message) },
  });
  await seedAdmin(pool, { ...env, adminInitialPassword: 'admin' });
});

afterAll(async () => {
  try {
    if (databaseReady) {
      await pool.query(
        `TRUNCATE password_recovery_grants, email_otp_challenges, auth_sessions,
          customer_addresses, users RESTART IDENTITY CASCADE`,
      );
    }
  } finally {
    await pool.end();
  }
});

describe('authentication and customer API', () => {
  it('registers email-only customers with bcrypt password hash and a hashed OTP', async () => {
    const signup = await request(app).post('/api/v1/auth/customers/signup').send({
      email: 'Fresh.Customer@Example.com',
      password: 'customer-pass-123',
      phone: '+919999999999',
    });

    expect(signup.status).toBe(202);
    expect(signup.body.data.emailMasked).toBe('f*************@example.com');
    expect(mailbox).toHaveLength(1);
    expect(signup.body).not.toHaveProperty('data.otp');

    const stored = await pool.query(
      `SELECT u.email, u.role, u.password_hash, u.email_verified_at, o.otp_hash
       FROM users u JOIN email_otp_challenges o ON o.user_id = u.id
       WHERE lower(u.email) = 'fresh.customer@example.com'`,
    );
    expect(stored.rows[0].email).toBe('fresh.customer@example.com');
    expect(stored.rows[0].role).toBe('customer');
    expect(stored.rows[0].password_hash).not.toBe('customer-pass-123');
    expect(stored.rows[0].password_hash).toMatch(/^\$2[aby]\$/);
    expect(stored.rows[0].otp_hash).not.toBe(mailbox[0].code);
    expect(stored.rows[0].email_verified_at).toBeNull();
  });

  it('rejects public role assignment and the allowlisted admin email', async () => {
    const escalation = await request(app).post('/api/v1/auth/customers/signup').send({
      email: 'attacker@example.com',
      password: 'customer-pass-123',
      phone: '+919999999999',
      role: 'admin',
    });
    expect(escalation.status).toBe(400);

    const adminSignup = await request(app)
      .post('/api/v1/auth/customers/signup')
      .send({ email: env.adminEmail, password: 'customer-pass-123', phone: '+919999999999' });
    expect(adminSignup.status).toBe(409);
    const admins = await pool.query("SELECT id FROM users WHERE role = 'admin'");
    expect(admins.rowCount).toBe(1);
  });

  it('verifies signup OTP once, rejects unverified login, then supports password login and logout', async () => {
    const agent = request.agent(app);
    await agent
      .post('/api/v1/auth/customers/signup')
      .send({ email: 'verify@example.com', password: 'customer-pass-123', phone: '+919999999999' });

    const incorrectOtp = mailbox[0].code === '000000' ? '000001' : '000000';
    const invalid = await agent
      .post('/api/v1/auth/customers/signup/verify-otp')
      .send({ email: 'verify@example.com', otp: incorrectOtp });
    expect(invalid.status).toBe(400);

    const otp = mailbox[0].code;
    const verified = await agent
      .post('/api/v1/auth/customers/signup/verify-otp')
      .send({ email: 'verify@example.com', otp });
    expect(verified.status).toBe(200);
    expect(verified.body.data.authenticated).toBe(false);

    const reused = await agent
      .post('/api/v1/auth/customers/signup/verify-otp')
      .send({ email: 'verify@example.com', otp });
    expect(reused.status).toBe(409);

    const login = await agent
      .post('/api/v1/auth/login')
      .send({ email: 'verify@example.com', password: 'customer-pass-123' });
    expect(login.status).toBe(200);
    expect(login.headers['set-cookie'].join(';')).toContain('HttpOnly');
    expect(login.headers['x-csrf-token']).toBeTruthy();
    expect((await agent.get('/api/v1/auth/me')).body.data.user.role).toBe('customer');

    const logout = await agent
      .post('/api/v1/auth/logout')
      .set('x-csrf-token', login.headers['x-csrf-token']);
    expect(logout.status).toBe(204);
    expect((await agent.get('/api/v1/auth/me')).status).toBe(401);
  });

  it('limits OTP resend and rejects an expired challenge', async () => {
    await request(app)
      .post('/api/v1/auth/customers/signup')
      .send({ email: 'expiry@example.com', password: 'customer-pass-123', phone: '+919999999999' });
    const resend = await request(app)
      .post('/api/v1/auth/customers/signup/resend-otp')
      .send({ email: 'expiry@example.com' });
    expect(resend.status).toBe(409);

    await pool.query("UPDATE email_otp_challenges SET expires_at = now() - interval '1 minute'");
    const verify = await request(app)
      .post('/api/v1/auth/customers/signup/verify-otp')
      .send({ email: 'expiry@example.com', otp: mailbox[0].code });
    expect(verify.status).toBe(410);
  });

  it('recovers a password with a single-use email OTP and invalidates prior sessions', async () => {
    const { agent } = await createVerifiedCustomer({ email: 'recover@example.com' });
    const recoveryRequest = await request(app)
      .post('/api/v1/auth/password-recovery/request-otp')
      .send({ email: 'recover@example.com' });
    expect(recoveryRequest.status).toBe(202);
    const otp = mailbox.at(-1).code;
    const verify = await request(app)
      .post('/api/v1/auth/password-recovery/verify-otp')
      .send({ email: 'recover@example.com', otp });
    expect(verify.status).toBe(200);
    expect(verify.body.data.recoveryToken).toBeTruthy();

    const reset = await request(app).post('/api/v1/auth/password-recovery/reset').send({
      recoveryToken: verify.body.data.recoveryToken,
      newPassword: 'new-customer-pass-456',
      confirmPassword: 'new-customer-pass-456',
    });
    expect(reset.status).toBe(200);
    expect((await agent.get('/api/v1/auth/me')).status).toBe(401);
    expect(
      (
        await request(app)
          .post('/api/v1/auth/login')
          .send({ email: 'recover@example.com', password: 'customer-pass-123' })
      ).status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .post('/api/v1/auth/login')
          .send({ email: 'recover@example.com', password: 'new-customer-pass-456' })
      ).status,
    ).toBe(200);
  });

  it('restricts profile and single-address access to the authenticated customer and enforces CSRF', async () => {
    const first = await createVerifiedCustomer({ email: 'first@example.com' });
    const second = await createVerifiedCustomer({ email: 'second@example.com' });

    const address = {
      recipientName: 'First Customer',
      phone: '+919999999999',
      addressLine1: '12 Orchard Road',
      city: 'Tirupati',
      stateCode: 'AP',
      postalCode: '517501',
    };
    const noCsrf = await first.agent.put('/api/v1/customers/me/address').send(address);
    expect(noCsrf.status).toBe(403);

    const saved = await first.agent
      .put('/api/v1/customers/me/address')
      .set('x-csrf-token', first.csrf)
      .send(address);
    expect(saved.status).toBe(200);
    expect(saved.body.data.recipientName).toBe('First Customer');
    const ownAddress = await first.agent.get('/api/v1/customers/me/address');
    expect(ownAddress.body.data.id).toBe(saved.body.data.id);
    expect((await second.agent.get('/api/v1/customers/me/address')).body.data).toBeNull();

    const updated = await first.agent
      .put('/api/v1/customers/me/address')
      .set('x-csrf-token', first.csrf)
      .send({ ...address, recipientName: 'Updated Name' });
    expect(updated.body.data.id).toBe(saved.body.data.id);
    expect(updated.body.data.recipientName).toBe('Updated Name');

    const profile = await first.agent
      .patch('/api/v1/customers/me')
      .set('x-csrf-token', first.csrf)
      .send({ phone: '+919888888888' });
    expect(profile.status).toBe(200);
    expect(profile.body.data.phone).toBe('+919888888888');
  });

  it('prevents customers from using admin profile endpoints and authenticates the admin by password or OTP', async () => {
    const customer = await createVerifiedCustomer();
    const forbidden = await customer.agent
      .put('/api/v1/admin/profile/password')
      .set('x-csrf-token', customer.csrf)
      .send({
        currentPassword: 'customer-pass-123',
        newPassword: 'new-admin-pass-456',
        confirmPassword: 'new-admin-pass-456',
      });
    expect(forbidden.status).toBe(403);

    const adminAgent = request.agent(app);
    const badEmail = await adminAgent
      .post('/api/v1/admin/auth/password')
      .send({ email: 'other@example.com', password: 'admin' });
    expect(badEmail.status).toBe(401);
    const passwordLogin = await adminAgent
      .post('/api/v1/admin/auth/password')
      .send({ email: env.adminEmail, password: 'admin' });
    expect(passwordLogin.status).toBe(200);
    expect(passwordLogin.body.data.user.role).toBe('admin');

    const otpAgent = request.agent(app);
    const requested = await otpAgent.post('/api/v1/admin/auth/request-otp').send({});
    expect(requested.status).toBe(202);
    expect(mailbox.at(-1).recipient).toBe(env.adminEmail);
    const adminOtp = mailbox.at(-1).code;
    const otpLogin = await otpAgent
      .post('/api/v1/admin/auth/verify-otp')
      .send({ challengeId: requested.body.data.challengeId, otp: adminOtp });
    expect(otpLogin.status).toBe(200);
    expect(otpLogin.body.data.user.role).toBe('admin');

    const change = await adminAgent
      .put('/api/v1/admin/profile/password')
      .set('x-csrf-token', passwordLogin.headers['x-csrf-token'])
      .send({
        currentPassword: 'admin',
        newPassword: 'changed-admin-pass-789',
        confirmPassword: 'changed-admin-pass-789',
      });
    expect(change.status).toBe(200);
  });
});
