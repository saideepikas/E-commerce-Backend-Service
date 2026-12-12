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

export function createAuthController(authService) {
  return {
    signup: async (request, response) => {
      const data = await authService.signup(request.validatedBody);
      response.status(202).json({ data });
    },
    resendSignupOtp: async (request, response) => {
      const data = await authService.resendSignupOtp(request.validatedBody.email);
      response.status(202).json({ data });
    },
    verifySignupOtp: async (request, response) => {
      const data = await authService.verifySignupOtp(request.validatedBody);
      response.status(200).json({ data });
    },
    login: async (request, response) => {
      const result = await authService.login(request.validatedBody);
      setSession(response, result.session);
      response.status(200).json({
        data: {
          user: { id: result.user.id, email: result.user.email, role: result.user.role },
          session: {
            expiresAt: result.session.expiresAt,
            idleTimeoutSeconds: result.session.idleTimeoutSeconds,
          },
        },
      });
    },
    requestRecoveryOtp: async (request, response) => {
      const data = await authService.requestRecoveryOtp(request.validatedBody.email);
      response.status(202).json({ data });
    },
    verifyRecoveryOtp: async (request, response) => {
      const data = await authService.verifyRecoveryOtp(request.validatedBody);
      response.status(200).json({ data });
    },
    resetPassword: async (request, response) => {
      const data = await authService.resetPassword(request.validatedBody);
      response.status(200).json({ data });
    },
    me: (request, response) => {
      response.status(200).json({
        data: {
          user: request.auth.user,
          session: {
            expiresAt: request.auth.expiresAt,
            lastActivityAt: request.auth.lastActivityAt,
          },
        },
      });
    },
    logout: async (request, response) => {
      await authService.revokeSession(request.auth.sessionId);
      response.clearCookie(env.authCookieName, {
        httpOnly: true,
        secure: env.nodeEnv === 'production',
        sameSite: 'lax',
        path: '/api/v1',
      });
      response.status(204).end();
    },
  };
}
