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

// Do not allow browsers/proxies to cache authentication responses or tokens.
authRouter.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  next();
});

// The profile form and WhatsApp links require an international phone number.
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

/**
 * In production, the frontend and API may be on different Vercel sites.
 * SameSite=None is therefore required for cross-site fetch requests, and
 * browsers require Secure whenever SameSite=None is used.
 *
 * Local HTTP development keeps SameSite=Lax unless cookieSecure is enabled.
 */
function refreshCookieOptions(): {
  httpOnly: boolean;
  sameSite: 'none' | 'lax';
  secure: boolean;
  path: string;
} {
  const secure = config.env === 'production' || config.jwt.cookieSecure;

  return {
    httpOnly: true,
    sameSite: secure ? 'none' : 'lax',
    secure,
    path: '/api/v1/auth',
  };
}

function setRefreshCookie(res: Response, raw: string, expiresAt: Date) {
  res.cookie(config.jwt.refreshCookieName, raw, {
    ...refreshCookieOptions(),
    expires: expiresAt,
  });
}

function clearRefreshCookie(res: Response) {
  // The path and security attributes must match the original cookie.
  res.clearCookie(config.jwt.refreshCookieName, refreshCookieOptions());
}

/**
 * Creates a new login session. When the browser already has a refresh token,
 * revoke that token and create the new one in the same DB transaction.
 * Other devices' sessions are deliberately left untouched.
 */
async function issueSession(
  res: Response,
  userId: string,
  role: 'BUYER' | 'OWNER' | 'ADMIN',
  previousRefreshToken?: string,
) {
  const accessToken = signAccessToken(userId, role);
  const { raw, hash } = generateRefreshToken();
  const expiresAt = new Date(Date.now() + config.jwt.refreshTtlDays * 24 * 60 * 60 * 1000);

  await prisma.$transaction(async (tx) => {
    if (previousRefreshToken) {
      await tx.refreshToken.updateMany({
        where: {
          tokenHash: hashRefreshToken(previousRefreshToken),
          revokedAt: null,
        },
        data: { revokedAt: new Date() },
      });
    }

    await tx.refreshToken.create({
      data: { tokenHash: hash, userId, expiresAt },
    });
  });

  // Set the cookie only after the database transaction has committed.
  setRefreshCookie(res, raw, expiresAt);
  return accessToken;
}

// One-shot verification tokens live 24 hours. Only their SHA-256 hashes are stored.
const VERIFY_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

async function createVerificationToken(userId: string): Promise<string> {
  const raw = crypto.randomBytes(32).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(raw).digest('hex');

  await prisma.emailVerificationToken.deleteMany({
    where: { userId, usedAt: null },
  });

  await prisma.emailVerificationToken.create({
    data: {
      tokenHash,
      userId,
      expiresAt: new Date(Date.now() + VERIFY_TOKEN_TTL_MS),
    },
  });

  return raw;
}

authRouter.post('/register', validate(registerSchema), async (req, res, next) => {
  try {
    const { name, email, phone, password, role } = req.body as z.infer<typeof registerSchema>;
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) throw ApiError.conflict('Email already registered');

    const user = await prisma.user.create({
      data: {
        name,
        email,
        phone,
        passwordHash: await hashPassword(password),
        role,
      },
    });

    // Email delivery is best-effort. A mail-provider outage must not leave
    // the user created but unable to complete registration/login.
    const verificationRaw = await createVerificationToken(user.id);
    try {
      await sendVerificationEmail(user, verificationRaw);
    } catch (emailError) {
      console.error('Failed to send verification email after registration:', emailError);
    }

    const previousRefreshToken = req.cookies?.[config.jwt.refreshCookieName] as string | undefined;
    const accessToken = await issueSession(res, user.id, user.role, previousRefreshToken);

    res.status(201).json({ accessToken, user: serializeUser(user) });
  } catch (err) {
    next(err);
  }
});

const verifyEmailSchema = z.object({
  token: z.string().min(1),
});

/** Consume a verification token exactly once and mark the account verified. */
authRouter.post('/verify-email', validate(verifyEmailSchema), async (req, res, next) => {
  try {
    const { token } = req.body as z.infer<typeof verifyEmailSchema>;
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const stored = await prisma.emailVerificationToken.findUnique({ where: { tokenHash } });
    const now = new Date();

    if (!stored || stored.usedAt || stored.expiresAt <= now) {
      throw ApiError.validation('Invalid or expired verification token');
    }

    await prisma.$transaction(async (tx) => {
      // Conditional update prevents two concurrent requests consuming one token.
      const consumed = await tx.emailVerificationToken.updateMany({
        where: {
          id: stored.id,
          usedAt: null,
          expiresAt: { gt: now },
        },
        data: { usedAt: now },
      });

      if (consumed.count !== 1) {
        throw ApiError.validation('Invalid or expired verification token');
      }

      await tx.user.update({
        where: { id: stored.userId },
        data: { emailVerified: true },
      });
    });

    res.json({ message: 'Email verified successfully.' });
  } catch (err) {
    next(err);
  }
});

const resendVerificationSchema = z.object({
  email: z.string().email().transform((e) => e.toLowerCase()),
});

authRouter.post('/resend-verification', validate(resendVerificationSchema), async (req, res, next) => {
  try {
    const { email } = req.body as z.infer<typeof resendVerificationSchema>;
    const user = await prisma.user.findUnique({ where: { email } });

    if (user && !user.emailVerified) {
      const raw = await createVerificationToken(user.id);
      await sendVerificationEmail(user, raw);
    }

    // Same response whether the account exists or not, to prevent enumeration.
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
    const ok = user
      ? await verifyPassword(password, user.passwordHash)
      : await verifyAgainstDummy(password);

    if (!user || !ok) {
      throw ApiError.unauthorized('Invalid email or password');
    }

    if (user.banned) {
      throw ApiError.forbidden('This account has been suspended');
    }

    const previousRefreshToken = req.cookies?.[config.jwt.refreshCookieName] as string | undefined;
    const accessToken = await issueSession(res, user.id, user.role, previousRefreshToken);

    res.json({ accessToken, user: serializeUser(user) });
  } catch (err) {
    next(err);
  }
});

// One-shot password-reset tokens live one hour. Only their hashes are stored.
const RESET_TOKEN_TTL_MS = 60 * 60 * 1000;

const forgotPasswordSchema = z.object({
  email: z.string().email().transform((e) => e.toLowerCase()),
});

authRouter.post('/forgot-password', validate(forgotPasswordSchema), async (req, res, next) => {
  try {
    const { email } = req.body as z.infer<typeof forgotPasswordSchema>;
    const user = await prisma.user.findUnique({ where: { email } });
    let resetToken: string | undefined;

    if (user) {
      const raw = crypto.randomBytes(32).toString('base64url');
      const tokenHash = crypto.createHash('sha256').update(raw).digest('hex');

      await prisma.passwordResetToken.deleteMany({
        where: { userId: user.id, usedAt: null },
      });

      await prisma.passwordResetToken.create({
        data: {
          tokenHash,
          userId: user.id,
          expiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS),
        },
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

authRouter.post('/reset-password', validate(resetPasswordSchema), async (req, res, next) => {
  try {
    const { token, password } = req.body as z.infer<typeof resetPasswordSchema>;
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const stored = await prisma.passwordResetToken.findUnique({ where: { tokenHash } });
    const now = new Date();

    if (!stored || stored.usedAt || stored.expiresAt <= now) {
      throw ApiError.validation('Invalid or expired reset token');
    }

    const passwordHash = await hashPassword(password);

    await prisma.$transaction(async (tx) => {
      // Consume the reset token conditionally to prevent concurrent reuse.
      const consumed = await tx.passwordResetToken.updateMany({
        where: {
          id: stored.id,
          usedAt: null,
          expiresAt: { gt: now },
        },
        data: { usedAt: now },
      });

      if (consumed.count !== 1) {
        throw ApiError.validation('Invalid or expired reset token');
      }

      await tx.user.update({
        where: { id: stored.userId },
        data: { passwordHash },
      });

      // A password reset ends all active sessions for this account.
      await tx.refreshToken.updateMany({
        where: { userId: stored.userId, revokedAt: null },
        data: { revokedAt: now },
      });
    });

    clearRefreshCookie(res);
    res.json({ message: 'Password has been reset. Please log in with your new password.' });
  } catch (err) {
    next(err);
  }
});

/**
 * Refresh access token and rotate the refresh token.
 * The old token is claimed with a conditional update inside the same
 * transaction that creates its replacement. Only one concurrent request
 * can successfully rotate a given token; a losing request cannot create
 * an orphan replacement token.
 *
 * We intentionally do not revoke every session belonging to the user when
 * an already-rotated token is presented. Without a session-family column in
 * the Prisma schema, doing that would log out unrelated devices and can turn
 * two nearly simultaneous browser refreshes into a global logout.
 */
authRouter.post('/refresh', async (req, res, next) => {
  try {
    const raw = req.cookies?.[config.jwt.refreshCookieName] as string | undefined;
    if (!raw) {
      throw ApiError.unauthorized('No refresh token');
    }

    const tokenHash = hashRefreshToken(raw);
    const now = new Date();

    const session = await prisma.$transaction(async (tx) => {
      const stored = await tx.refreshToken.findUnique({
        where: { tokenHash },
        include: { user: true },
      });

      if (!stored) {
        clearRefreshCookie(res);
        throw ApiError.unauthorized('Refresh token not found');
      }

      // A rotated token can be submitted by another tab/request that started
      // before the first refresh completed. Reject it, but do not clear the
      // browser cookie or revoke other device sessions.
      if (stored.revokedAt) {
        throw ApiError.unauthorized('Refresh token has already been used');
      }

      if (stored.expiresAt <= now) {
        clearRefreshCookie(res);
        throw ApiError.unauthorized('Refresh token expired');
      }

      if (stored.user.banned) {
        clearRefreshCookie(res);
        throw ApiError.forbidden('This account has been suspended');
      }

      const { raw: newRaw, hash: newHash } = generateRefreshToken();
      const expiresAt = new Date(Date.now() + config.jwt.refreshTtlDays * 24 * 60 * 60 * 1000);

      const replacement = await tx.refreshToken.create({
        data: {
          tokenHash: newHash,
          userId: stored.userId,
          expiresAt,
        },
      });

      // Atomic compare-and-set: if another request already rotated this row,
      // count will be zero and throwing rolls back the replacement creation.
      const claimed = await tx.refreshToken.updateMany({
        where: {
          id: stored.id,
          revokedAt: null,
          expiresAt: { gt: now },
        },
        data: {
          revokedAt: now,
          replacedBy: replacement.id,
        },
      });

      if (claimed.count !== 1) {
        throw ApiError.unauthorized('Refresh token has already been used');
      }

      return {
        newRaw,
        expiresAt,
        user: stored.user,
        accessToken: signAccessToken(stored.user.id, stored.user.role),
      };
    });

    // Set cookie only after rotation has committed successfully.
    setRefreshCookie(res, session.newRaw, session.expiresAt);
    res.json({
      accessToken: session.accessToken,
      user: serializeUser(session.user),
    });
  } catch (err) {
    next(err);
  }
});

// Logout does not require a valid access token; it revokes the refresh cookie.
authRouter.post('/logout', async (req, res, next) => {
  try {
    const raw = req.cookies?.[config.jwt.refreshCookieName] as string | undefined;

    if (raw) {
      await prisma.refreshToken.updateMany({
        where: {
          tokenHash: hashRefreshToken(raw),
          revokedAt: null,
        },
        data: { revokedAt: new Date() },
      });
    }

    clearRefreshCookie(res);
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
