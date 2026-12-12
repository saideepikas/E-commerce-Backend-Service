import bcrypt from 'bcrypt';
import { randomBytes, randomUUID } from 'node:crypto';
import { env } from '../config/env.js';
import { AppError } from '../utils/app-error.js';
import {
  compareHexHash,
  createCsrfToken,
  createSessionToken,
  generateOtp,
  hashOtp,
  hashRecoveryToken,
  newId,
} from '../utils/tokens.js';
import { withTransaction } from '../utils/transaction.js';

const PASSWORD_COST = 12;
const ACTIVE_OTP_LIMIT = 5;
const RECOVERY_GRANT_MINUTES = 10;

function toSafeUser(row) {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    phone: row.phone ?? null,
    emailVerifiedAt: row.email_verified_at,
    createdAt: row.created_at,
  };
}

function challengeError(row) {
  if (!row)
    return new AppError(404, 'CHALLENGE_NOT_AVAILABLE', 'Verification challenge is not available.');
  if (row.consumed_at)
    return new AppError(409, 'OTP_ALREADY_USED', 'This verification code has already been used.');
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    return new AppError(410, 'OTP_EXPIRED', 'This verification code has expired.');
  }
  if (row.attempt_count >= ACTIVE_OTP_LIMIT) {
    return new AppError(
      429,
      'TOO_MANY_ATTEMPTS',
      'Too many verification attempts. Request a new code.',
    );
  }
  return null;
}

export class AuthService {
  constructor({ pool, mailer, config = env }) {
    this.pool = pool;
    this.mailer = mailer;
    this.config = config;
    this.dummyPasswordHash = bcrypt.hash(randomUUID(), PASSWORD_COST);
  }

  async #insertSession(client, user) {
    const sessionId = newId();
    await client.query(
      `INSERT INTO auth_sessions (id, user_id, last_activity_at, expires_at)
       VALUES ($1, $2, now(), now() + ($3 * interval '1 minute'))`,
      [sessionId, user.id, this.config.sessionIdleMinutes],
    );
    return {
      token: createSessionToken(user.id, sessionId),
      csrfToken: this.#csrf(sessionId),
      expiresAt: new Date(Date.now() + this.config.sessionIdleMinutes * 60_000).toISOString(),
      idleTimeoutSeconds: this.config.sessionIdleMinutes * 60,
    };
  }

  #csrf(sessionId) {
    return createCsrfToken(sessionId);
  }

  async #sendOtp({ email, purpose, userId, challengeId }) {
    const now = Date.now();
    const result = await withTransaction(this.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `otp:${purpose}:${email.toLowerCase()}`,
      ]);
      const previous = await client.query(
        `SELECT sent_at, consumed_at FROM email_otp_challenges
         WHERE lower(email) = lower($1) AND purpose = $2
         ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [email, purpose],
      );
      const last = previous.rows[0];
      if (
        last &&
        !last.consumed_at &&
        now - new Date(last.sent_at).getTime() < this.config.otpResendSeconds * 1000
      ) {
        return {
          error: new AppError(
            409,
            'RESEND_TOO_SOON',
            'Wait before requesting another verification code.',
          ),
        };
      }

      await client.query(
        `UPDATE email_otp_challenges
         SET expires_at = now(), consumed_at = COALESCE(consumed_at, now())
         WHERE lower(email) = lower($1) AND purpose = $2 AND consumed_at IS NULL`,
        [email, purpose],
      );
      const code = generateOtp();
      const id = challengeId || newId();
      const inserted = await client.query(
        `INSERT INTO email_otp_challenges
         (id, user_id, email, purpose, otp_hash, sent_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, now(), now() + ($6 * interval '1 minute'))
         RETURNING id, sent_at, expires_at`,
        [id, userId ?? null, email, purpose, hashOtp(code), this.config.otpExpiryMinutes],
      );
      return { id, code, row: inserted.rows[0] };
    });

    if (result.error) throw result.error;
    if (result.code) {
      await this.mailer.sendOtp({ recipient: email, code: result.code, purpose });
    }
    return result;
  }

  async signup({ email, password, phone }) {
    const normalizedEmail = email.trim().toLowerCase();
    if (normalizedEmail === this.config.adminEmail) {
      throw new AppError(
        409,
        'EMAIL_ALREADY_REGISTERED',
        'This email cannot be registered as a customer.',
      );
    }
    const passwordHash = await bcrypt.hash(password, PASSWORD_COST);
    const user = await withTransaction(this.pool, async (client) => {
      const inserted = await client.query(
        `INSERT INTO users (id, email, password_hash, role, phone)
         VALUES ($1, $2, $3, 'customer', $4)
         RETURNING id, email, role, phone, email_verified_at, created_at`,
        [newId(), normalizedEmail, passwordHash, phone ?? null],
      );
      return inserted.rows[0];
    }).catch((error) => {
      if (error.code === '23505') {
        throw new AppError(
          409,
          'EMAIL_ALREADY_REGISTERED',
          'An account already exists for this email.',
        );
      }
      throw error;
    });

    const challenge = await this.#sendOtp({
      email: normalizedEmail,
      purpose: 'signup',
      userId: user.id,
    });
    return {
      challengeId: challenge.id,
      emailMasked: this.#maskEmail(normalizedEmail),
      expiresAt: challenge.row.expires_at,
      resendAvailableAt: new Date(
        new Date(challenge.row.sent_at).getTime() + this.config.otpResendSeconds * 1000,
      ),
    };
  }

  async resendSignupOtp(email) {
    const normalizedEmail = email.trim().toLowerCase();
    const result = await this.pool.query(
      `SELECT id FROM users WHERE lower(email) = lower($1) AND role = 'customer'
       AND email_verified_at IS NULL AND is_active = TRUE`,
      [normalizedEmail],
    );
    if (!result.rowCount)
      throw new AppError(
        404,
        'CHALLENGE_NOT_AVAILABLE',
        'Verification challenge is not available.',
      );
    const challenge = await this.#sendOtp({
      email: normalizedEmail,
      purpose: 'signup',
      userId: result.rows[0].id,
    });
    return {
      challengeId: challenge.id,
      emailMasked: this.#maskEmail(normalizedEmail),
      expiresAt: challenge.row.expires_at,
      resendAvailableAt: new Date(
        new Date(challenge.row.sent_at).getTime() + this.config.otpResendSeconds * 1000,
      ),
    };
  }

  async verifySignupOtp({ email, otp }) {
    const normalizedEmail = email.trim().toLowerCase();
    const outcome = await withTransaction(this.pool, async (client) => {
      const result = await client.query(
        `SELECT id, user_id, otp_hash, expires_at, consumed_at, attempt_count
         FROM email_otp_challenges
         WHERE lower(email) = lower($1) AND purpose = 'signup'
         ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [normalizedEmail],
      );
      const challenge = result.rows[0];
      const unavailable = challengeError(challenge);
      if (unavailable) return { error: unavailable };
      if (!compareHexHash(challenge.otp_hash, hashOtp(otp))) {
        await client.query(
          'UPDATE email_otp_challenges SET attempt_count = attempt_count + 1 WHERE id = $1',
          [challenge.id],
        );
        return { error: new AppError(400, 'INVALID_OTP', 'The verification code is invalid.') };
      }
      await client.query('UPDATE email_otp_challenges SET consumed_at = now() WHERE id = $1', [
        challenge.id,
      ]);
      const userResult = await client.query(
        `UPDATE users SET email_verified_at = now(), updated_at = now()
         WHERE id = $1 AND role = 'customer' AND email_verified_at IS NULL AND is_active = TRUE
         RETURNING id, email, role, phone, email_verified_at, created_at`,
        [challenge.user_id],
      );
      if (!userResult.rowCount)
        return {
          error: new AppError(409, 'ACCOUNT_STATE_CONFLICT', 'Account verification state changed.'),
        };
      return { user: toSafeUser(userResult.rows[0]) };
    });
    if (outcome.error) throw outcome.error;
    return { user: outcome.user, authenticated: false };
  }

  async login({ email, password, admin = false }) {
    const normalizedEmail = email.trim().toLowerCase();
    if (admin && normalizedEmail !== this.config.adminEmail) {
      await bcrypt.compare(password, await this.dummyPasswordHash);
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
    }
    const result = await this.pool.query(
      `SELECT id, email, password_hash, role, phone, email_verified_at, is_active, created_at
       FROM users WHERE lower(email) = lower($1) LIMIT 1`,
      [normalizedEmail],
    );
    const row = result.rows[0];
    const matches = await bcrypt.compare(
      password,
      row?.password_hash || (await this.dummyPasswordHash),
    );
    if (!row || !matches)
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
    if (!row.is_active) throw new AppError(403, 'ACCOUNT_DISABLED', 'This account is disabled.');
    if (admin) {
      if (row.role !== 'admin' || row.email.toLowerCase() !== this.config.adminEmail) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
      }
    } else {
      if (row.role !== 'customer')
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
      if (!row.email_verified_at)
        throw new AppError(403, 'EMAIL_NOT_VERIFIED', 'Verify your email before signing in.');
    }
    const session = await withTransaction(this.pool, async (client) => {
      await client.query(
        'UPDATE users SET last_login_at = now(), updated_at = now() WHERE id = $1',
        [row.id],
      );
      return this.#insertSession(client, row);
    });
    return { user: toSafeUser(row), session };
  }

  async requestRecoveryOtp(email) {
    const normalizedEmail = email.trim().toLowerCase();
    const result = await this.pool.query(
      `SELECT id FROM users WHERE lower(email) = lower($1) AND role = 'customer'
       AND email_verified_at IS NOT NULL AND is_active = TRUE`,
      [normalizedEmail],
    );
    if (result.rowCount) {
      try {
        await this.#sendOtp({
          email: normalizedEmail,
          purpose: 'customer_recovery',
          userId: result.rows[0].id,
        });
      } catch {
        // Keep account existence private; this endpoint always returns the same response.
      }
    }
    return {
      message: 'If the account is eligible, a recovery code has been sent.',
      expiresInSeconds: 900,
      resendAvailableInSeconds: 30,
    };
  }

  async verifyRecoveryOtp({ email, otp }) {
    const normalizedEmail = email.trim().toLowerCase();
    const outcome = await withTransaction(this.pool, async (client) => {
      const result = await client.query(
        `SELECT id, user_id, otp_hash, expires_at, consumed_at, attempt_count
         FROM email_otp_challenges
         WHERE lower(email) = lower($1) AND purpose = 'customer_recovery'
         ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [normalizedEmail],
      );
      const challenge = result.rows[0];
      const unavailable = challengeError(challenge);
      if (unavailable) return { error: unavailable };
      if (!compareHexHash(challenge.otp_hash, hashOtp(otp))) {
        await client.query(
          'UPDATE email_otp_challenges SET attempt_count = attempt_count + 1 WHERE id = $1',
          [challenge.id],
        );
        return { error: new AppError(400, 'INVALID_OTP', 'The verification code is invalid.') };
      }
      await client.query('UPDATE email_otp_challenges SET consumed_at = now() WHERE id = $1', [
        challenge.id,
      ]);
      const grant = randomBytes(32).toString('base64url');
      const expiresAt = new Date(Date.now() + RECOVERY_GRANT_MINUTES * 60_000);
      await client.query(
        `INSERT INTO password_recovery_grants (id, user_id, token_hash, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [newId(), challenge.user_id, hashRecoveryToken(grant), expiresAt],
      );
      return { grant, expiresAt };
    });
    if (outcome.error) throw outcome.error;
    return { recoveryToken: outcome.grant, expiresAt: outcome.expiresAt };
  }

  async resetPassword({ recoveryToken, newPassword }) {
    const passwordHash = await bcrypt.hash(newPassword, PASSWORD_COST);
    const outcome = await withTransaction(this.pool, async (client) => {
      const result = await client.query(
        `SELECT id, user_id, expires_at, consumed_at FROM password_recovery_grants
         WHERE token_hash = $1 FOR UPDATE`,
        [hashRecoveryToken(recoveryToken)],
      );
      const grant = result.rows[0];
      if (!grant)
        return { error: new AppError(401, 'INVALID_RECOVERY_TOKEN', 'Recovery token is invalid.') };
      if (grant.consumed_at)
        return {
          error: new AppError(409, 'RECOVERY_TOKEN_USED', 'Recovery token has already been used.'),
        };
      if (new Date(grant.expires_at).getTime() <= Date.now()) {
        return {
          error: new AppError(410, 'RECOVERY_TOKEN_EXPIRED', 'Recovery token has expired.'),
        };
      }
      await client.query('UPDATE password_recovery_grants SET consumed_at = now() WHERE id = $1', [
        grant.id,
      ]);
      await client.query('UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2', [
        passwordHash,
        grant.user_id,
      ]);
      await client.query(
        'UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
        [grant.user_id],
      );
      return {};
    });
    if (outcome.error) throw outcome.error;
    return { message: 'Password updated. Please sign in.' };
  }

  async requestAdminOtp() {
    const result = await this.pool.query(
      `SELECT id FROM users WHERE lower(email) = lower($1) AND role = 'admin' AND is_active = TRUE`,
      [this.config.adminEmail],
    );
    if (!result.rowCount)
      throw new AppError(
        503,
        'ADMIN_NOT_PROVISIONED',
        'Administrator account has not been provisioned.',
      );
    const challenge = await this.#sendOtp({
      email: this.config.adminEmail,
      purpose: 'admin_login',
      userId: result.rows[0].id,
    });
    return {
      challengeId: challenge.id,
      emailMasked: this.#maskEmail(this.config.adminEmail),
      expiresAt: challenge.row.expires_at,
      resendAvailableAt: new Date(
        new Date(challenge.row.sent_at).getTime() + this.config.otpResendSeconds * 1000,
      ),
    };
  }

  async verifyAdminOtp({ challengeId, otp }) {
    const outcome = await withTransaction(this.pool, async (client) => {
      const result = await client.query(
        `SELECT id, user_id, email, otp_hash, expires_at, consumed_at, attempt_count
         FROM email_otp_challenges WHERE id = $1 AND purpose = 'admin_login' FOR UPDATE`,
        [challengeId],
      );
      const challenge = result.rows[0];
      const unavailable = challengeError(challenge);
      if (unavailable) return { error: unavailable };
      if (challenge.email.toLowerCase() !== this.config.adminEmail) {
        return {
          error: new AppError(403, 'ADMIN_ACCESS_DENIED', 'Administrator access is not allowed.'),
        };
      }
      if (!compareHexHash(challenge.otp_hash, hashOtp(otp))) {
        await client.query(
          'UPDATE email_otp_challenges SET attempt_count = attempt_count + 1 WHERE id = $1',
          [challenge.id],
        );
        return { error: new AppError(400, 'INVALID_OTP', 'The verification code is invalid.') };
      }
      const userResult = await client.query(
        `SELECT id, email, role, phone, email_verified_at, created_at
         FROM users WHERE id = $1 AND lower(email) = lower($2) AND role = 'admin' AND is_active = TRUE`,
        [challenge.user_id, this.config.adminEmail],
      );
      if (!userResult.rowCount)
        return {
          error: new AppError(403, 'ADMIN_ACCESS_DENIED', 'Administrator access is not allowed.'),
        };
      await client.query('UPDATE email_otp_challenges SET consumed_at = now() WHERE id = $1', [
        challenge.id,
      ]);
      const session = await this.#insertSession(client, userResult.rows[0]);
      return { user: toSafeUser(userResult.rows[0]), session };
    });
    if (outcome.error) throw outcome.error;
    return { user: outcome.user, session: outcome.session };
  }

  async getProfile(userId) {
    const result = await this.pool.query(
      `SELECT id, email, role, phone, email_verified_at, created_at
       FROM users WHERE id = $1 AND is_active = TRUE`,
      [userId],
    );
    if (!result.rowCount) throw new AppError(404, 'USER_NOT_FOUND', 'User profile was not found.');
    return toSafeUser(result.rows[0]);
  }

  async updateProfile(userId, { phone }) {
    const result = await this.pool.query(
      `UPDATE users SET phone = $1, updated_at = now()
       WHERE id = $2 AND role = 'customer' AND is_active = TRUE
       RETURNING id, email, role, phone, email_verified_at, created_at`,
      [phone ?? null, userId],
    );
    if (!result.rowCount)
      throw new AppError(404, 'USER_NOT_FOUND', 'Customer profile was not found.');
    return toSafeUser(result.rows[0]);
  }

  async getAddress(userId) {
    const result = await this.pool.query(
      `SELECT id, recipient_name, phone, address_line1, address_line2, city, state_code, postal_code,
              created_at, updated_at
       FROM customer_addresses WHERE user_id = $1`,
      [userId],
    );
    return result.rows[0] ? this.#toAddress(result.rows[0]) : null;
  }

  async saveAddress(userId, address) {
    const result = await this.pool.query(
      `INSERT INTO customer_addresses
       (id, user_id, recipient_name, phone, address_line1, address_line2, city, state_code, postal_code)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (user_id) DO UPDATE SET
         recipient_name = EXCLUDED.recipient_name,
         phone = EXCLUDED.phone,
         address_line1 = EXCLUDED.address_line1,
         address_line2 = EXCLUDED.address_line2,
         city = EXCLUDED.city,
         state_code = EXCLUDED.state_code,
         postal_code = EXCLUDED.postal_code,
         updated_at = now()
       RETURNING id, recipient_name, phone, address_line1, address_line2, city, state_code, postal_code,
                 created_at, updated_at`,
      [
        newId(),
        userId,
        address.recipientName,
        address.phone,
        address.addressLine1,
        address.addressLine2 ?? null,
        address.city,
        address.stateCode,
        address.postalCode,
      ],
    );
    return this.#toAddress(result.rows[0]);
  }

  async changeAdminPassword(userId, { currentPassword, newPassword }, sessionId) {
    const result = await this.pool.query(
      `SELECT id, password_hash FROM users
       WHERE id = $1 AND lower(email) = lower($2) AND role = 'admin' AND is_active = TRUE`,
      [userId, this.config.adminEmail],
    );
    if (
      !result.rowCount ||
      !(await bcrypt.compare(currentPassword, result.rows[0].password_hash))
    ) {
      throw new AppError(401, 'CURRENT_PASSWORD_INVALID', 'Current password is incorrect.');
    }
    const passwordHash = await bcrypt.hash(newPassword, PASSWORD_COST);
    await withTransaction(this.pool, async (client) => {
      await client.query('UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2', [
        passwordHash,
        userId,
      ]);
      await client.query(
        `UPDATE auth_sessions SET revoked_at = now()
         WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL`,
        [userId, sessionId],
      );
    });
    return { message: 'Password changed.' };
  }

  async revokeSession(sessionId) {
    await this.pool.query(
      'UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1',
      [sessionId],
    );
  }

  #toAddress(row) {
    return {
      id: row.id,
      recipientName: row.recipient_name,
      phone: row.phone,
      addressLine1: row.address_line1,
      addressLine2: row.address_line2,
      city: row.city,
      stateCode: row.state_code.trim(),
      postalCode: row.postal_code.trim(),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  #maskEmail(email) {
    const [localPart, domain] = email.split('@');
    return `${localPart[0]}${'*'.repeat(Math.max(1, localPart.length - 1))}@${domain}`;
  }
}
