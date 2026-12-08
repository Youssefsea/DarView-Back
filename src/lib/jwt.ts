import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { config } from '../config';
import type { Role } from '@prisma/client';

export interface AccessTokenPayload {
  sub: string; // user id
  role: Role;
}

export function signAccessToken(userId: string, role: Role): string {
  return jwt.sign({ sub: userId, role }, config.jwt.secret, {
    expiresIn: config.jwt.accessTtlSeconds,
  });
}

export function verifyAccessToken(token: string): AccessTokenPayload {
  const payload = jwt.verify(token, config.jwt.secret) as jwt.JwtPayload;
  if (typeof payload.sub !== 'string' || typeof payload.role !== 'string') {
    throw new Error('Malformed token');
  }
  return { sub: payload.sub, role: payload.role as Role };
}

/** Opaque refresh token: raw value goes in the cookie, only its sha256 is stored. */
export function generateRefreshToken(): { raw: string; hash: string } {
  const raw = crypto.randomBytes(64).toString('base64url');
  return { raw, hash: hashRefreshToken(raw) };
}

export function hashRefreshToken(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}
