import { env } from '../config/env.js';
import { AppError } from '../utils/app-error.js';

function encodeMessage({ recipient, subject, text, sender }) {
  const message = [
    `From: MyMangoOrchard <${sender}>`,
    `To: ${recipient}`,
    `Subject: ${subject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    text,
  ].join('\r\n');
  return Buffer.from(message, 'utf8').toString('base64url');
}

export function createOtpMailer({ fetchImpl = fetch, config = env, credentialProvider } = {}) {
  async function sendMessage({ recipient, subject, text }) {
    const credentials = credentialProvider ? await credentialProvider() : config;
    const {
      googleOAuthClientId,
      googleOAuthClientSecret,
      googleOAuthRefreshToken,
      googleSenderEmail,
    } = credentials;
    if (!googleOAuthClientId || !googleOAuthClientSecret || !googleOAuthRefreshToken) {
      throw new AppError(503, 'EMAIL_NOT_CONFIGURED', 'Email OTP delivery is not configured.');
    }

    let accessToken;
    try {
      const tokenResponse = await fetchImpl('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: googleOAuthClientId,
          client_secret: googleOAuthClientSecret,
          refresh_token: googleOAuthRefreshToken,
          grant_type: 'refresh_token',
        }),
      });
      const tokenBody = await tokenResponse.json();
      if (!tokenResponse.ok || typeof tokenBody.access_token !== 'string') {
        throw new Error('Google token refresh failed');
      }
      accessToken = tokenBody.access_token;

      const sendResponse = await fetchImpl(
        'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${accessToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            raw: encodeMessage({
              recipient,
              sender: googleSenderEmail,
              subject,
              text,
            }),
          }),
        },
      );
      if (!sendResponse.ok) throw new Error('Gmail API rejected the OTP message');
    } catch {
      throw new AppError(502, 'EMAIL_DELIVERY_FAILED', 'The verification email could not be sent.');
    }
  }

  return {
    async sendOtp({ recipient, code, purpose }) {
      const label =
        purpose === 'signup'
          ? 'verify your email address'
          : purpose === 'customer_recovery'
            ? 'reset your customer password'
            : 'sign in to the administrator account';
      await sendMessage({
        recipient,
        subject: 'MyMangoOrchard verification code',
        text: `Use this code to ${label}: ${code}\n\nIt expires in 15 minutes. If you did not request it, ignore this email.`,
      });
    },
    async sendTestEmail({ recipient }) {
      await sendMessage({
        recipient,
        subject: 'MyMangoOrchard email configuration test',
        text: 'This message confirms that the MyMangoOrchard Gmail API configuration can send email.',
      });
    },
  };
}
