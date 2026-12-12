import { env } from '../config/env.js';

function setSession(response, session) {
  response.cookie(env.authCookieName, session.token, {
    httpOnly: true,
    secure: env.nodeEnv === 'production',
    sameSite: 'lax',
    path: '/api/v1',
    maxAge: env.sessionIdleMinutes * 60 * 1000,
  });
  response.setHeader('X-CSRF-Token', session.csrfToken);
}

export function createAdminAuthController(authService) {
  return {
    passwordLogin: async (request, response) => {
      const result = await authService.login({ ...request.validatedBody, admin: true });
      setSession(response, result.session);
      response.status(200).json({
        data: {
          user: { id: result.user.id, email: result.user.email, role: 'admin' },
          session: {
            expiresAt: result.session.expiresAt,
            idleTimeoutSeconds: result.session.idleTimeoutSeconds,
          },
        },
      });
    },
    requestOtp: async (_request, response) => {
      const data = await authService.requestAdminOtp();
      response.status(202).json({ data });
    },
    verifyOtp: async (request, response) => {
      const result = await authService.verifyAdminOtp(request.validatedBody);
      setSession(response, result.session);
      response.status(200).json({
        data: {
          user: { id: result.user.id, email: result.user.email, role: 'admin' },
          session: {
            expiresAt: result.session.expiresAt,
            idleTimeoutSeconds: result.session.idleTimeoutSeconds,
          },
        },
      });
    },
  };
}
