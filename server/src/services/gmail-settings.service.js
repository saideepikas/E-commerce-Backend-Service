import { createHash, randomBytes } from 'node:crypto';
import { env } from '../config/env.js';
import { AppError } from '../utils/app-error.js';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const GOOGLE_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';

function safeStatus(row, config) {
  const clientId = row?.google_oauth_client_id;
  const clientSecret = row?.google_oauth_client_secret;
  const refreshToken = row?.google_oauth_refresh_token;
  return {
    configured: Boolean(clientId && clientSecret),
    connected: Boolean(refreshToken),
    clientId: clientId || null,
    senderEmail: row?.google_sender_email || 'mymangoorchard@gmail.com',
    redirectUri: config.googleOAuthRedirectUri,
    connectedAt: row?.google_connected_at || null,
    updatedAt: row?.updated_at || null,
  };
}

export class GmailSettingsService {
  constructor({ pool, config = env, fetchImpl = fetch }) {
    this.pool = pool;
    this.config = config;
    this.fetch = fetchImpl;
  }

  async #getRow(client = this.pool) {
    const result = await client.query('SELECT * FROM integration_settings WHERE id = 1');
    return result.rows[0] || null;
  }

  async getStatus() {
    return safeStatus(await this.#getRow(), this.config);
  }

  async saveConfiguration(adminUserId, { clientId, clientSecret, senderEmail }) {
    await this.pool.query(
      `INSERT INTO integration_settings
       (id, google_oauth_client_id, google_oauth_client_secret, google_sender_email, updated_by)
       VALUES (1, $1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET
         google_oauth_client_id = EXCLUDED.google_oauth_client_id,
         google_oauth_client_secret = EXCLUDED.google_oauth_client_secret,
         google_oauth_refresh_token = NULL,
         google_sender_email = EXCLUDED.google_sender_email,
         google_connected_at = NULL,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()`,
      [clientId, clientSecret, senderEmail, adminUserId],
    );
    return this.getStatus();
  }

  async getCredentials() {
    const row = await this.#getRow();
    return {
      googleOAuthClientId: row?.google_oauth_client_id || '',
      googleOAuthClientSecret: row?.google_oauth_client_secret || '',
      googleOAuthRefreshToken: row?.google_oauth_refresh_token || '',
      googleSenderEmail: row?.google_sender_email || 'mymangoorchard@gmail.com',
    };
  }

  async beginConnection(adminSessionId) {
    const credentials = await this.getCredentials();
    if (!credentials.googleOAuthClientId || !credentials.googleOAuthClientSecret) {
      throw new AppError(
        409,
        'GMAIL_CLIENT_NOT_CONFIGURED',
        'Configure the Google OAuth client before connecting Gmail.',
      );
    }
    const state = randomBytes(32).toString('base64url');
    const stateHash = createHash('sha256').update(state).digest('hex');
    await this.pool.query(
      `INSERT INTO google_oauth_states (state_hash, admin_session_id, expires_at)
       VALUES ($1, $2, now() + interval '10 minutes')`,
      [stateHash, adminSessionId],
    );
    const url = new URL(GOOGLE_AUTH_URL);
    url.search = new URLSearchParams({
      client_id: credentials.googleOAuthClientId,
      redirect_uri: this.config.googleOAuthRedirectUri,
      response_type: 'code',
      scope: GOOGLE_SEND_SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      state,
    }).toString();
    return url.toString();
  }

  async completeConnection({ adminSessionId, state, code, providerError }) {
    if (providerError)
      throw new AppError(409, 'OAUTH_DENIED', 'Google authorization was not completed.');
    if (!state || !code)
      throw new AppError(400, 'INVALID_OAUTH_STATE', 'Google authorization response is invalid.');

    const stateHash = createHash('sha256').update(state).digest('hex');
    const row = await this.pool.connect();
    let integration;
    try {
      await row.query('BEGIN');
      const stateResult = await row.query(
        `SELECT state_hash FROM google_oauth_states
         WHERE state_hash = $1 AND admin_session_id = $2 AND consumed_at IS NULL AND expires_at > now()
         FOR UPDATE`,
        [stateHash, adminSessionId],
      );
      if (!stateResult.rowCount)
        throw new AppError(
          400,
          'INVALID_OAUTH_STATE',
          'Google authorization state is invalid or expired.',
        );
      integration = await this.#getRow(row);
      if (!integration?.google_oauth_client_id || !integration?.google_oauth_client_secret) {
        throw new AppError(
          409,
          'GMAIL_CLIENT_NOT_CONFIGURED',
          'Configure the Google OAuth client before connecting Gmail.',
        );
      }
      await row.query('UPDATE google_oauth_states SET consumed_at = now() WHERE state_hash = $1', [
        stateHash,
      ]);
      await row.query('COMMIT');
    } catch (error) {
      await row.query('ROLLBACK');
      throw error;
    } finally {
      row.release();
    }

    try {
      const tokenResponse = await this.fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: integration.google_oauth_client_id,
          client_secret: integration.google_oauth_client_secret,
          redirect_uri: this.config.googleOAuthRedirectUri,
          grant_type: 'authorization_code',
        }),
      });
      const tokenBody = await tokenResponse.json();
      const refreshToken = tokenBody.refresh_token || integration.google_oauth_refresh_token;
      if (!tokenResponse.ok || typeof tokenBody.access_token !== 'string' || !refreshToken) {
        throw new Error('OAuth token exchange failed');
      }
      await this.pool.query(
        `UPDATE integration_settings SET google_oauth_refresh_token = $1, google_connected_at = now(), updated_at = now()
         WHERE id = 1`,
        [refreshToken],
      );
      return this.getStatus();
    } catch {
      throw new AppError(
        502,
        'OAUTH_TOKEN_EXCHANGE_FAILED',
        'Google authorization could not be completed. Start the connection again.',
      );
    }
  }

  async sendTestEmail(recipientEmail, mailer) {
    const credentials = await this.getCredentials();
    if (!credentials.googleOAuthRefreshToken) {
      throw new AppError(
        409,
        'GMAIL_NOT_CONNECTED',
        'Connect the Gmail account before sending a test message.',
      );
    }
    await mailer.sendTestEmail({ recipient: recipientEmail });
    const [local, domain] = recipientEmail.split('@');
    return {
      accepted: true,
      recipientMasked: `${local[0]}${'*'.repeat(Math.max(1, local.length - 1))}@${domain}`,
      sentAt: new Date().toISOString(),
    };
  }

  async disconnect() {
    const credentials = await this.getCredentials();
    if (credentials.googleOAuthRefreshToken) {
      try {
        const response = await this.fetch(GOOGLE_REVOKE_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: credentials.googleOAuthRefreshToken }),
        });
        if (!response.ok) throw new Error('OAuth revoke failed');
      } catch {
        throw new AppError(
          502,
          'OAUTH_REVOKE_FAILED',
          'Google authorization could not be revoked.',
        );
      }
    }
    await this.pool.query(
      `UPDATE integration_settings SET google_oauth_refresh_token = NULL, google_connected_at = NULL, updated_at = now()
       WHERE id = 1`,
    );
  }
}
