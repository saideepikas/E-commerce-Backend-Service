import { timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';
import { createCsrfToken } from '../utils/tokens.js';

function equalToken(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || left.length !== right.length)
    return false;
  return timingSafeEqual(Buffer.from(left), Buffer.from(right));
}

export function createOriginGuard({ config = env } = {}) {
  return function originGuard(request, _response, next) {
    const origin = request.get('origin');
    if (origin && origin !== config.clientOrigin) {
      const error = new Error('Request origin is not allowed.');
      error.status = 403;
      error.code = 'ORIGIN_NOT_ALLOWED';
      next(error);
      return;
    }
    next();
  };
}

export function createCsrfGuard({ config = env } = {}) {
  return function csrfGuard(request, _response, next) {
    const expected = createCsrfToken(request.auth.sessionId);
    if (!equalToken(request.get('x-csrf-token'), expected)) {
      const error = new Error('A valid CSRF token is required.');
      error.status = 403;
      error.code = 'CSRF_INVALID';
      next(error);
      return;
    }
    const origin = request.get('origin');
    if (origin && origin !== config.clientOrigin) {
      const error = new Error('Request origin is not allowed.');
      error.status = 403;
      error.code = 'ORIGIN_NOT_ALLOWED';
      next(error);
      return;
    }
    next();
  };
}
