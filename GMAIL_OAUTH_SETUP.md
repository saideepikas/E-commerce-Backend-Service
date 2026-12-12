# Gmail OTP email setup

The API sends signup, password-recovery, and administrator login codes through the Gmail API. Set up a Google OAuth web client, then connect the sender mailbox through the admin API.

## Configure Google Cloud

1. Create or select a Google Cloud project and enable the Gmail API.
2. Configure the OAuth consent screen. For a personal Gmail account, use an External audience and add the sender address as a test user while the app is in Testing.
3. Add the `https://www.googleapis.com/auth/gmail.send` scope.
4. Create an OAuth client with type **Web application**. Add this authorized redirect URI, or the value configured as `GOOGLE_OAUTH_REDIRECT_URI` in `server/.env`:

   ```text
   http://127.0.0.1:4000/api/v1/admin/settings/integrations/gmail/callback
   ```

5. Save the client ID and secret. Keep the secret out of source control and browser code.

Google's current setup details are in the [Gmail API guide](https://developers.google.com/workspace/gmail/api/guides/sending), [server-side OAuth guide](https://developers.google.com/workspace/gmail/api/auth/web-server), and [OAuth testing documentation](https://developers.google.com/identity/protocols/oauth2).

## Connect the mailbox

This repository contains the API, not the Admin Profile web interface. Use an authenticated administrator session and the Gmail settings API under `/api/v1/admin/settings/integrations/gmail`:

- `PUT /` saves `clientId`, `clientSecret`, and `senderEmail`.
- `GET /connect` returns Google's authorization URL. Open it in the same browser session and approve Gmail send access.
- `GET /` reports whether the client is configured and the mailbox is connected.
- `POST /test-email` sends a test message; provide `recipientEmail`.
- `DELETE /connection` disconnects the mailbox.

The settings routes require administrator authentication. Write and delete requests also require the application's CSRF token. The OAuth secret and refresh token are stored in PostgreSQL, so protect access to the database and its backups.

After connecting, send a test email and check signup, password recovery, and administrator OTP delivery. If Google revokes or expires the authorization, connect the sender again. Review Google's current testing and verification requirements before production use.
