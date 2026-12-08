import { escapeLike } from '../../lib/like';
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { config } from '../../config';
import { runRetentionCleanup } from '../../lib/maintenance';
import { validate, rejectEmptyBody } from '../../lib/validate';
import { authenticate, requireRole } from '../../middleware/auth';
import { serializeUser, serializeCard, serializeProperty } from '../../lib/serialize';
import { sendListingApprovedEmail, sendListingRejectedEmail } from '../email/email.service';
import { pageParams, paginated } from '../../lib/pagination';
import { ApiError } from '../../lib/errors';
import { enumQuery } from '../../lib/enumParam';
import type { Prisma } from '@prisma/client';

const PROPERTY_STATUSES = ['DRAFT', 'PENDING', 'APPROVED', 'REJECTED', 'ARCHIVED'] as const;

export const adminRouter = Router();

/**
 * POST /api/v1/admin/maintenance/cleanup — retention cleanup for serverless.
 * There is no long-running process on Vercel, so the 24h interval started
 * by src/index.ts never runs there. Call this endpoint on a schedule
 * instead: Vercel Cron (Pro plan) or any external cron service, with
 * `Authorization: Bearer <CRON_SECRET>`. Without CRON_SECRET configured it
 * answers 503; a wrong secret answers 401. This route is registered before
 * the ADMIN JWT middleware below on purpose: cron has a secret, not a login.
 */
adminRouter.post('/maintenance/cleanup', async (req, res, next) => {
  try {
    const secret = config.maintenance.cronSecret;
    if (!secret) throw new ApiError('SERVICE_UNAVAILABLE', 'Maintenance cleanup is not configured (CRON_SECRET)');
    if ((req.headers.authorization ?? '') !== `Bearer ${secret}`) {
      throw ApiError.unauthorized('Invalid cron secret');
    }
    const result = await runRetentionCleanup();
    res.json({ cleanup: result });
  } catch (err) {
    next(err);
  }
});

adminRouter.use(authenticate, requireRole('ADMIN'));

adminRouter.get('/stats', async (_req, res, next) => {
  try {
    // UTC, like the owner stats buckets: local midnight shifts "new this
    // month" by a day at month boundaries depending on server timezone.
    const monthStart = new Date();
    monthStart.setUTCDate(1);
    monthStart.setUTCHours(0, 0, 0, 0);
    const [usersTotal, owners, newThisMonth, propertiesTotal, byStatus, pendingReviews, recent] = await Promise.all([
      prisma.user.count(),
      prisma.user.count({ where: { role: 'OWNER' } }),
      prisma.user.count({ where: { createdAt: { gte: monthStart } } }),
      prisma.property.count({ where: { status: { not: 'ARCHIVED' } } }),
      prisma.property.groupBy({ by: ['status'], _count: { status: true } }),
      prisma.property.count({ where: { status: 'PENDING' } }),
      prisma.property.findMany({
        where: { status: { not: 'ARCHIVED' } },
        orderBy: { createdAt: 'desc' },
        take: 5,
        include: {
          images: { orderBy: { order: 'asc' }, take: 1 },
          tour: { select: { id: true } },
          _count: { select: { favorites: true } },
        },
      }),
    ]);
    res.json({
      users: { total: usersTotal, owners, newThisMonth },
      properties: {
        total: propertiesTotal,
        byStatus: Object.fromEntries(byStatus.map((s) => [s.status, s._count.status])),
      },
      pendingReviews,
      recentProperties: recent.map(serializeCard),
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/users', async (req, res, next) => {
  try {
    const q = escapeLike(String(req.query.q ?? '').trim());
    const role = enumQuery(req.query.role, ['BUYER', 'OWNER', 'ADMIN'] as const, 'role');
    const where: Prisma.UserWhereInput = {};
    if (q) {
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { email: { contains: q, mode: 'insensitive' } },
        { phone: { contains: q } },
      ];
    }
    if (role) where.role = role;
    const { page, limit, skip } = pageParams(req, 20);
    const [total, rows] = await Promise.all([
      prisma.user.count({ where }),
      prisma.user.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take: limit }),
    ]);
    res.json(paginated(rows.map(serializeUser), total, { page, limit }));
  } catch (err) {
    next(err);
  }
});

const patchUserSchema = z.object({
  role: z.enum(['BUYER', 'OWNER', 'ADMIN']).optional(),
  banned: z.boolean().optional(),
});

adminRouter.patch('/users/:id', validate(patchUserSchema), rejectEmptyBody, async (req, res, next) => {
  try {
    const input = req.body as z.infer<typeof patchUserSchema>;
    if (req.params.id === req.user!.id && (input.role !== undefined && input.role !== 'ADMIN' || input.banned === true)) {
      throw ApiError.conflict('Admins cannot demote or ban themselves');
    }
    const user = await prisma.user.update({ where: { id: req.params.id }, data: input }).catch(() => null);
    if (!user) throw ApiError.notFound('User not found');
    if (input.banned) {
      await prisma.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
    }
    res.json({ user: serializeUser(user) });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/properties', async (req, res, next) => {
  try {
    const status = enumQuery(req.query.status, PROPERTY_STATUSES, 'status') ?? 'PENDING';
    const where: Prisma.PropertyWhereInput = { status };
    const { page, limit, skip } = pageParams(req, 20);
    const [total, rows] = await Promise.all([
      prisma.property.count({ where }),
      prisma.property.findMany({
        where,
        orderBy: { createdAt: 'asc' },
        skip,
        take: limit,
        include: {
          images: { orderBy: { order: 'asc' }, take: 1 },
          tour: { select: { id: true } },
          _count: { select: { favorites: true } },
        },
      }),
    ]);
    res.json(paginated(rows.map(serializeCard), total, { page, limit }));
  } catch (err) {
    next(err);
  }
});

const propertyWithOwner = {
  images: { orderBy: { order: 'asc' as const } },
  panoramas: true,
  tour: { select: { id: true } },
  owner: { include: { _count: { select: { properties: { where: { status: 'APPROVED' as const } } } } } },
  _count: { select: { favorites: true } },
};

adminRouter.post('/properties/:id/approve', async (req, res, next) => {
  try {
    const property = await prisma.property.findUnique({ where: { id: req.params.id } });
    if (!property) throw ApiError.notFound('Property not found');
    if (property.status !== 'PENDING') throw ApiError.conflict(`Cannot approve a listing in status ${property.status}`);
    const updated = await prisma.property.update({
      where: { id: property.id },
      data: { status: 'APPROVED', rejectionReason: null },
      include: propertyWithOwner,
    });
    await prisma.notification.create({
      data: {
        userId: property.ownerId,
        type: 'LISTING_APPROVED',
        titleAr: 'تمت الموافقة على إعلانك',
        titleEn: 'Your listing was approved',
        bodyAr: `إعلان "${property.titleAr}" أصبح متاحاً الآن على المنصة.`,
        bodyEn: `Your listing "${property.titleEn}" is now live on DarView.`,
        data: { propertyId: property.id },
      },
    });
    // Email is best-effort (logged + skipped when no provider is configured).
    await sendListingApprovedEmail({
      ownerName: updated.owner.name,
      ownerEmail: updated.owner.email,
      titleAr: property.titleAr,
      titleEn: property.titleEn,
      propertyId: property.id,
    });
    res.json({ property: serializeProperty(updated) });
  } catch (err) {
    next(err);
  }
});

adminRouter.post(
  '/properties/:id/reject',
  validate(z.object({ reason: z.string().min(3).max(500) })),
  async (req, res, next) => {
    try {
      const property = await prisma.property.findUnique({ where: { id: req.params.id } });
      if (!property) throw ApiError.notFound('Property not found');
      if (property.status !== 'PENDING') throw ApiError.conflict(`Cannot reject a listing in status ${property.status}`);
      const { reason } = req.body as { reason: string };
      const updated = await prisma.property.update({
        where: { id: property.id },
        data: { status: 'REJECTED', rejectionReason: reason },
        include: propertyWithOwner,
      });
      await prisma.notification.create({
        data: {
          userId: property.ownerId,
          type: 'LISTING_REJECTED',
          titleAr: 'تم رفض إعلانك',
          titleEn: 'Your listing was rejected',
          bodyAr: `إعلان "${property.titleAr}" رُفض. السبب: ${reason}`,
          bodyEn: `Your listing "${property.titleEn}" was rejected. Reason: ${reason}`,
          data: { propertyId: property.id },
        },
      });
      // Email is best-effort (logged + skipped when no provider is configured).
      await sendListingRejectedEmail(
        {
          ownerName: updated.owner.name,
          ownerEmail: updated.owner.email,
          titleAr: property.titleAr,
          titleEn: property.titleEn,
          propertyId: property.id,
        },
        reason,
      );
      res.json({ property: serializeProperty(updated) });
    } catch (err) {
      next(err);
    }
  },
);
