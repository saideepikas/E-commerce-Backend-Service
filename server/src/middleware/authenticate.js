import { env } from '../config/env.js';
import { createSessionToken, createCsrfToken, verifySessionToken } from '../utils/tokens.js';
import { AppError } from '../utils/app-error.js';

export function createAuthenticate({ pool, config = env }) {
  return async function authenticate(request, response, next) {
    const token = request.cookies?.[config.authCookieName];
    if (!token) {
      const error = new Error('Authentication is required.');
      error.status = 401;
      error.code = 'SESSION_INVALID';
      next(error);
      return;
    }

    let claims;
    try {
      claims = verifySessionToken(token);
      if (typeof claims.sub !== 'string' || typeof claims.jti !== 'string')
        throw new Error('invalid claims');
    } catch {
      const error = new Error('Session is invalid, expired, or revoked.');
      error.status = 401;
      error.code = 'SESSION_INVALID';
      next(error);
      return;
    }

    try {
      const touched = await pool.query(
        `UPDATE auth_sessions s SET
           last_activity_at = now(),
           expires_at = now() + ($3 * interval '1 minute')
         FROM users u
         WHERE s.id = $1 AND s.user_id = $2 AND u.id = s.user_id
           AND s.revoked_at IS NULL AND s.expires_at > now()
           AND u.is_active = TRUE
           AND (u.role = 'admin' OR u.email_verified_at IS NOT NULL)
         RETURNING s.id, s.user_id, s.last_activity_at, s.expires_at,
                   u.email, u.role, u.phone, u.email_verified_at, u.created_at`,
        [claims.jti, claims.sub, config.sessionIdleMinutes],
      );
      const session = touched.rows[0];
      if (
        !session ||
        (session.role === 'admin' && session.email.toLowerCase() !== config.adminEmail)
      ) {
        throw new AppError(401, 'SESSION_INVALID', 'Session is invalid, expired, or revoked.');
      }

      const renewedToken = createSessionToken(session.user_id, session.id);
      response.cookie(config.authCookieName, renewedToken, {
        httpOnly: true,
        secure: config.nodeEnv === 'production',
        sameSite: 'lax',
        path: '/api/v1',
        maxAge: config.sessionIdleMinutes * 60 * 1000,
      });
      response.setHeader('X-CSRF-Token', createCsrfToken(session.id));
      request.auth = {
        sessionId: session.id,
        user: {
          id: session.user_id,
          email: session.email,
          role: session.role,
          phone: session.phone,
          emailVerifiedAt: session.email_verified_at,
          createdAt: session.created_at,
        },
        lastActivityAt: session.last_activity_at,
        expiresAt: session.expires_at,
      };
      next();
    } catch (error) {
      next(error);
    }
  };
}
