import { Router } from 'express';
import crypto from 'crypto';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { validate } from '../../lib/validate';
import { authenticate } from '../../middleware/auth';
import { hashPassword, verifyAgainstDummy, verifyPassword } from '../../lib/password';
import { signAccessToken, generateRefreshToken, hashRefreshToken } from '../../lib/jwt';
import { serializeUser } from '../../lib/serialize';
import { ApiError } from '../../lib/errors';
import { config } from '../../config';
import { sendVerificationEmail, sendPasswordResetEmail } from '../email/email.service';
import type { Response } from 'express';

export const authRouter = Router();

// The app dials these numbers and builds wa.me links from them, and the profile form has always
// demanded the international form. A local number like 01012345678 was accepted here, which created
// accounts that could not save their own profile and whose WhatsApp button went nowhere.
const phoneRegex = /^\+[0-9]{7,15}$/;

const registerSchema = z.object({
  name: z.string().min(2).max(80),
  email: z.string().email().max(255).transform((e) => e.toLowerCase()),
  phone: z.string().regex(phoneRegex, 'Phone must be E.164-ish, e.g. +201001234567'),
  password: z
    .string()
    .min(8)
    .max(72)
    .regex(/[A-Za-z]/, 'Password must contain a letter')
    .regex(/[0-9]/, 'Password must contain a digit'),
  role: z.enum(['BUYER', 'OWNER']).default('BUYER'),
});

const loginSchema = z.object({
  email: z.string().email().transform((e) => e.toLowerCase()),
  password: z.string().min(1),
});

// Cross-site refresh cookie: the web app and the API live on different
// subdomains of vercel.app, which is a public suffix, so they are cross-site
// and a SameSite=Lax cookie is never sent with fetch() calls — the session
// would be lost on every page reload. SameSite=None requires Secure, so it
// is only used when the cookie is Secure (production); plain-HTTP local dev
// keeps Lax (same-site there anyway).
function refreshCookieOptions(): { httpOnly: boolean; sameSite: 'none' | 'lax'; secure: boolean; path: string } {
  return {
    httpOnly: true,
    sameSite: config.jwt.cookieSecure ? 'none' : 'lax',
    secure: config.jwt.cookieSecure,
    path: '/api/v1/auth',
  };
}

function setRefreshCookie(res: Response, raw: string, expiresAt: Date) {
  res.cookie(config.jwt.refreshCookieName, raw, { ...refreshCookieOptions(), expires: expiresAt });
}

async function issueSession(res: Response, userId: string, role: 'BUYER' | 'OWNER' | 'ADMIN') {
  const accessToken = signAccessToken(userId, role);
  const { raw, hash } = generateRefreshToken();
  const expiresAt = new Date(Date.now() + config.jwt.refreshTtlDays * 24 * 3600 * 1000);
  await prisma.refreshToken.create({ data: { tokenHash: hash, userId, expiresAt } });
  setRefreshCookie(res, raw, expiresAt);
  return accessToken;
}

authRouter.post('/register', validate(registerSchema), async (req, res, next) => {
  try {
    const { name, email, phone, password, role } = req.body as z.infer<typeof registerSchema>;
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) throw ApiError.conflict('Email already registered');
    const user = await prisma.user.create({
      data: { name, email, phone, passwordHash: await hashPassword(password), role },
    });
    // Email verification is best-effort: a missing/failing provider must
    // never block registration. The user can request a new link anytime
    // via POST /auth/resend-verification.
    const raw = await createVerificationToken(user.id);
    await sendVerificationEmail(user, raw);
    const accessToken = await issueSession(res, user.id, user.role);
    res.status(201).json({ accessToken, user: serializeUser(user) });
  } catch (err) {
    next(err);
  }
});

// One-shot verification tokens live 24 hours. Same storage pattern as
// password-reset tokens: the raw value is emailed, only its sha256 is stored.
const VERIFY_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

async function createVerificationToken(userId: string): Promise<string> {
  const raw = crypto.randomBytes(32).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(raw).digest('hex');
  // One live token per user: drop any earlier unused ones.
  await prisma.emailVerificationToken.deleteMany({ where: { userId, usedAt: null } });
  await prisma.emailVerificationToken.create({
    data: { tokenHash, userId, expiresAt: new Date(Date.now() + VERIFY_TOKEN_TTL_MS) },
  });
  return raw;
}

const verifyEmailSchema = z.object({
  token: z.string().min(1),
});

/**
 * POST /auth/verify-email — consume a verification token.
 * Single use, 24h. Sets emailVerified on the user. Login is not blocked
 * for unverified users (registration still issues a session), so this is
 * a trust flag the frontend can show, not a login gate.
 */
authRouter.post('/verify-email', validate(verifyEmailSchema), async (req, res, next) => {
  try {
    const { token } = req.body as z.infer<typeof verifyEmailSchema>;
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const stored = await prisma.emailVerificationToken.findUnique({ where: { tokenHash } });
    if (!stored || stored.usedAt || stored.expiresAt < new Date()) {
      throw ApiError.validation('Invalid or expired verification token');
    }
    await prisma.$transaction([
      prisma.user.update({ where: { id: stored.userId }, data: { emailVerified: true } }),
      prisma.emailVerificationToken.update({ where: { id: stored.id }, data: { usedAt: new Date() } }),
    ]);
    res.json({ message: 'Email verified successfully.' });
  } catch (err) {
    next(err);
  }
});

const resendVerificationSchema = z.object({
  email: z.string().email().transform((e) => e.toLowerCase()),
});

/**
 * POST /auth/resend-verification — send a fresh verification link.
 * Always answers 200 with the same message, so the endpoint cannot be
 * used to enumerate accounts. No-op when the account does not exist or
 * is already verified.
 */
authRouter.post('/resend-verification', validate(resendVerificationSchema), async (req, res, next) => {
  try {
    const { email } = req.body as z.infer<typeof resendVerificationSchema>;
    const user = await prisma.user.findUnique({ where: { email } });
    if (user && !user.emailVerified) {
      const raw = await createVerificationToken(user.id);
      await sendVerificationEmail(user, raw);
    }
    res.json({
      message: 'If an account exists for this email and is not yet verified, a verification link has been sent.',
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/login', validate(loginSchema), async (req, res, next) => {
  try {
    const { email, password } = req.body as z.infer<typeof loginSchema>;
    const user = await prisma.user.findUnique({ where: { email } });
    const ok = user ? await verifyPassword(password, user.passwordHash) : await verifyAgainstDummy(password);
    if (!user || !ok) {
      throw ApiError.unauthorized('Invalid email or password');
    }
    if (user.banned) throw ApiError.forbidden('This account has been suspended');
    const accessToken = await issueSession(res, user.id, user.role);
    const refreshToken = req.cookies?.[config.jwt.refreshCookieName] as string | undefined;
    if (refreshToken) {
      // If the user already had a refresh token, revoke it. This is not strictly necessary, but it
      // keeps the database cleaner and avoids having multiple valid refresh tokens for the same user.
      await prisma.refreshToken.updateMany({
        where: { tokenHash: hashRefreshToken(refreshToken) },
        data: { revokedAt: new Date() },
      });
    }

    res.json({ accessToken, user: serializeUser(user) });
  } catch (err) {
    next(err);
  }
});

// One-shot reset tokens live 1 hour. The raw value is delivered to the user;
// only its sha256 is stored, exactly like refresh tokens.
const RESET_TOKEN_TTL_MS = 60 * 60 * 1000;

const forgotPasswordSchema = z.object({
  email: z.string().email().transform((e) => e.toLowerCase()),
});

/**
 * POST /auth/forgot-password — request a password reset.
 * Always answers 200 with the same message, whether or not the email is
 * registered, so the endpoint cannot be used to enumerate accounts.
 * The reset link is emailed via Resend when RESEND_API_KEY is set. Outside
 * production the token is also returned once in the response so the flow
 * stays usable and testable without a mail provider.
 */
authRouter.post('/forgot-password', validate(forgotPasswordSchema), async (req, res, next) => {
  try {
    const { email } = req.body as z.infer<typeof forgotPasswordSchema>;
    const user = await prisma.user.findUnique({ where: { email } });
    let resetToken: string | undefined;
    if (user) {
      const raw = crypto.randomBytes(32).toString('base64url');
      const tokenHash = crypto.createHash('sha256').update(raw).digest('hex');
      // One live token per user: drop any earlier unused ones.
      await prisma.passwordResetToken.deleteMany({ where: { userId: user.id, usedAt: null } });
      await prisma.passwordResetToken.create({
        data: { tokenHash, userId: user.id, expiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS) },
      });
      await sendPasswordResetEmail(user, raw);
      if (config.env !== 'production') resetToken = raw;
    }
    res.json({
      message: 'If an account exists for this email, a password reset link has been sent.',
      ...(resetToken ? { resetToken } : {}),
    });
  } catch (err) {
    next(err);
  }
});

const resetPasswordSchema = z.object({
  token: z.string().min(1),
  password: z
    .string()
    .min(8)
    .max(72)
    .regex(/[A-Za-z]/, 'Password must contain a letter')
    .regex(/[0-9]/, 'Password must contain a digit'),
});

/**
 * POST /auth/reset-password — consume a reset token and set a new password.
 * The token is single-use and expires after 1 hour. On success every
 * refresh token of the user is revoked, so all sessions must log in again
 * with the new password (a reset may mean the old credentials leaked).
 */
authRouter.post('/reset-password', validate(resetPasswordSchema), async (req, res, next) => {
  try {
    const { token, password } = req.body as z.infer<typeof resetPasswordSchema>;
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const stored = await prisma.passwordResetToken.findUnique({ where: { tokenHash } });
    if (!stored || stored.usedAt || stored.expiresAt < new Date()) {
      throw ApiError.validation('Invalid or expired reset token');
    }
    await prisma.$transaction([
      prisma.user.update({ where: { id: stored.userId }, data: { passwordHash: await hashPassword(password) } }),
      prisma.passwordResetToken.update({ where: { id: stored.id }, data: { usedAt: new Date() } }),
      prisma.refreshToken.updateMany({ where: { userId: stored.userId, revokedAt: null }, data: { revokedAt: new Date() } }),
    ]);
    res.json({ message: 'Password has been reset. Please log in with your new password.' });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/refresh', async (req, res, next) => {
  try {
    const raw = req.cookies?.[config.jwt.refreshCookieName] as string | undefined;
    if (!raw) throw ApiError.unauthorized('No refresh token');
    const stored = await prisma.refreshToken.findUnique({
      where: { tokenHash: hashRefreshToken(raw) },
      include: { user: true },
    });
    if (stored && stored.revokedAt) {
      // Reuse of an already-rotated token means the raw token leaked: kill the
      // whole session family so the legitimate user's other devices force re-login.
      await prisma.refreshToken.updateMany({
        where: { userId: stored.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      throw ApiError.unauthorized('Refresh token reuse detected; all sessions revoked');
    }
    if (!stored || stored.expiresAt < new Date()) {
      throw ApiError.unauthorized('Refresh token expired or revoked');
    }
    if (stored.user.banned) throw ApiError.forbidden('This account has been suspended');
    // rotate
    const { raw: newRaw, hash: newHash } = generateRefreshToken();
    const expiresAt = new Date(Date.now() + config.jwt.refreshTtlDays * 24 * 3600 * 1000);
    const replacement = await prisma.refreshToken.create({
      data: { tokenHash: newHash, userId: stored.userId, expiresAt },
    });
    await prisma.refreshToken.update({
      where: { id: stored.id },
      data: { revokedAt: new Date(), replacedBy: replacement.id },
    });
    setRefreshCookie(res, newRaw, expiresAt);
    const accessToken = signAccessToken(stored.user.id, stored.user.role);
    res.json({ accessToken, user: serializeUser(stored.user) });
  } catch (err) {
    next(err);
  }
});

// No bearer required: an expired access token must not leave the refresh cookie alive after "log out".
authRouter.post('/logout', async (req, res, next) => {
  try {
    const raw = req.cookies?.[config.jwt.refreshCookieName] as string | undefined;
    if (raw) {
      await prisma.refreshToken.updateMany({
        where: { tokenHash: hashRefreshToken(raw) },
        data: { revokedAt: new Date() },
      });
    }
    // Clear with the same attributes the cookie was set with, or the
    // browser keeps the Secure / SameSite=None cookie after "log out".
    res.clearCookie(config.jwt.refreshCookieName, refreshCookieOptions());
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

authRouter.get('/me', authenticate, async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user) throw ApiError.notFound('User not found');
    res.json({ user: serializeUser(user) });
  } catch (err) {
    next(err);
  }
});
