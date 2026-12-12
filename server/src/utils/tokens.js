import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';

export function requireAuthSecrets() {
  if (env.jwtSecret.length < 32 || env.otpPepper.length < 32) {
    const error = new Error(
      'Authentication secrets are not configured. Set JWT_SECRET and OTP_PEPPER.',
    );
    error.status = 503;
    error.code = 'AUTH_NOT_CONFIGURED';
    throw error;
  }
}

export function hashOtp(otp) {
  requireAuthSecrets();
  return createHmac('sha256', env.otpPepper).update(otp).digest('hex');
}

export function hashRecoveryToken(token) {
  requireAuthSecrets();
  return createHmac('sha256', env.otpPepper).update(`recovery:${token}`).digest('hex');
}

export function compareHexHash(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || left.length !== right.length)
    return false;
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

export function createSessionToken(userId, sessionId, expiresIn = '30m') {
  requireAuthSecrets();
  return jwt.sign({ sub: userId, jti: sessionId }, env.jwtSecret, {
    algorithm: 'HS256',
    expiresIn,
    issuer: 'mymango-orchard-api',
    audience: 'mymango-orchard-web',
  });
}

export function verifySessionToken(token) {
  requireAuthSecrets();
  return jwt.verify(token, env.jwtSecret, {
    algorithms: ['HS256'],
    issuer: 'mymango-orchard-api',
    audience: 'mymango-orchard-web',
  });
}

export function createCsrfToken(sessionId) {
  requireAuthSecrets();
  return createHmac('sha256', env.jwtSecret).update(`csrf:${sessionId}`).digest('hex');
}

export function generateOtp() {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

export function newId() {
  return randomUUID();
}
