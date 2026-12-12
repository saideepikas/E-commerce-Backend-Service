import { describe, expect, it, vi } from 'vitest';
import { createOtpMailer } from '../src/services/otp-mailer.js';

const mailConfig = {
  googleOAuthClientId: 'client-id',
  googleOAuthClientSecret: 'client-secret',
  googleOAuthRefreshToken: 'refresh-token',
  googleSenderEmail: 'mymangoorchard@gmail.com',
};

describe('Google OAuth Gmail OTP mailer', () => {
  it('refreshes an OAuth access token and sends the OTP through Gmail API', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: 'short-lived-access-token' }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'gmail-message-id' }) });
    const mailer = createOtpMailer({ fetchImpl, config: mailConfig });

    await expect(
      mailer.sendOtp({ recipient: 'customer@example.com', code: '123456', purpose: 'signup' }),
    ).resolves.toBeUndefined();

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0][0]).toBe('https://oauth2.googleapis.com/token');
    expect(fetchImpl.mock.calls[1][0]).toBe(
      'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
    );
    expect(fetchImpl.mock.calls[1][1].headers.authorization).toBe(
      'Bearer short-lived-access-token',
    );
    const rawMessage = JSON.parse(fetchImpl.mock.calls[1][1].body).raw;
    const decodedMessage = Buffer.from(rawMessage, 'base64url').toString('utf8');
    expect(decodedMessage).toContain('To: customer@example.com');
    expect(decodedMessage).toContain('Use this code to verify your email address: 123456');
    expect(decodedMessage).toContain('It expires in 15 minutes.');
  });

  it('fails safely when the administrator has not configured OAuth credentials', async () => {
    const fetchImpl = vi.fn();
    const mailer = createOtpMailer({ fetchImpl, config: {} });

    await expect(
      mailer.sendOtp({ recipient: 'customer@example.com', code: '123456', purpose: 'signup' }),
    ).rejects.toMatchObject({ status: 503, code: 'EMAIL_NOT_CONFIGURED' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
