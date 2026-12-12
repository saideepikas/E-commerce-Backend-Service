import { describe, expect, it, vi } from 'vitest';
import { GmailSettingsService } from '../src/services/gmail-settings.service.js';

function makePool() {
  const integration = {
    id: 1,
    google_oauth_client_id: 'web-client-id.apps.googleusercontent.com',
    google_oauth_client_secret: 'client-secret-value',
    google_oauth_refresh_token: null,
    google_sender_email: 'mymangoorchard@gmail.com',
    google_connected_at: null,
    updated_at: new Date('2026-12-12T00:00:00Z'),
  };
  let oauthState;

  return {
    integration,
    async query(sql, values = []) {
      if (sql.includes('SELECT * FROM integration_settings')) {
        return { rows: [integration], rowCount: 1 };
      }
      if (sql.includes('UPDATE integration_settings SET google_oauth_refresh_token')) {
        integration.google_oauth_refresh_token = values[0];
        integration.google_connected_at = new Date();
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO google_oauth_states')) {
        oauthState = { hash: values[0], sessionId: values[1], consumed: false };
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    async connect() {
      return {
        async query(sql, values = []) {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK')
            return { rows: [], rowCount: 0 };
          if (sql.includes('SELECT state_hash FROM google_oauth_states')) {
            const valid =
              oauthState?.hash === values[0] &&
              oauthState.sessionId === values[1] &&
              !oauthState.consumed;
            return {
              rows: valid ? [{ state_hash: oauthState.hash }] : [],
              rowCount: valid ? 1 : 0,
            };
          }
          if (sql.includes('SELECT * FROM integration_settings')) {
            return { rows: [integration], rowCount: 1 };
          }
          if (sql.includes('UPDATE google_oauth_states SET consumed_at')) {
            oauthState.consumed = true;
            return { rows: [], rowCount: 1 };
          }
          throw new Error(`Unexpected client query: ${sql}`);
        },
        release() {},
      };
    },
  };
}

describe('Gmail OAuth settings', () => {
  it('creates a short-lived session-bound OAuth state and stores the refresh token after callback', async () => {
    const pool = makePool();
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        access_token: 'temporary-access-token',
        refresh_token: 'long-lived-refresh-token',
      }),
    });
    const service = new GmailSettingsService({
      pool,
      fetchImpl,
      config: {
        googleOAuthRedirectUri:
          'http://127.0.0.1:4000/api/v1/admin/settings/integrations/gmail/callback',
      },
    });

    const authorizationUrl = await service.beginConnection('admin-session-id');
    const parsed = new URL(authorizationUrl);
    const state = parsed.searchParams.get('state');
    expect(parsed.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/gmail.send');
    expect(parsed.searchParams.get('access_type')).toBe('offline');
    expect(parsed.searchParams.get('redirect_uri')).toBe(
      'http://127.0.0.1:4000/api/v1/admin/settings/integrations/gmail/callback',
    );

    const result = await service.completeConnection({
      adminSessionId: 'admin-session-id',
      state,
      code: 'one-time-code',
    });
    expect(result.connected).toBe(true);
    expect(result.clientId).toBe('web-client-id.apps.googleusercontent.com');
    expect(result).not.toHaveProperty('clientSecret');
    expect(result).not.toHaveProperty('refreshToken');
    expect(pool.integration.google_oauth_refresh_token).toBe('long-lived-refresh-token');
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://oauth2.googleapis.com/token',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('rejects a state issued for another administrator session before exchanging a code', async () => {
    const pool = makePool();
    const fetchImpl = vi.fn();
    const service = new GmailSettingsService({
      pool,
      fetchImpl,
      config: {
        googleOAuthRedirectUri:
          'http://127.0.0.1:4000/api/v1/admin/settings/integrations/gmail/callback',
      },
    });
    const authorizationUrl = await service.beginConnection('admin-session-id');
    const state = new URL(authorizationUrl).searchParams.get('state');
    await expect(
      service.completeConnection({
        adminSessionId: 'different-session-id',
        state,
        code: 'one-time-code',
      }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_OAUTH_STATE' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
