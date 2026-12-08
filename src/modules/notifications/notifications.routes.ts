import { Router } from 'express';
import { prisma } from '../../lib/prisma';
import { authenticate } from '../../middleware/auth';
import { serializeNotification } from '../../lib/serialize';
import { pageParams, paginated } from '../../lib/pagination';
import { ApiError } from '../../lib/errors';

export const notificationsRouter = Router();

notificationsRouter.get('/', authenticate, async (req, res, next) => {
  try {
    const unreadOnly = String(req.query.unreadOnly ?? '') === 'true';
    const where = { userId: req.user!.id, ...(unreadOnly ? { readAt: null } : {}) };
    const { page, limit, skip } = pageParams(req);
    const [total, rows, unreadCount] = await Promise.all([
      prisma.notification.count({ where }),
      prisma.notification.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take: limit }),
      prisma.notification.count({ where: { userId: req.user!.id, readAt: null } }),
    ]);
    // A notification points at a listing by id. By the time it is read the listing may have been
    // archived, rejected or deleted, and the link then lands on "This property is not available."
    // with no reason. Tell the client whether the target can be opened, and why not.
    const ids = Array.from(new Set(rows.map((n) => (n.data as { propertyId?: unknown } | null)?.propertyId).filter((v): v is string => typeof v === 'string')));
    const targets = ids.length
      ? await prisma.property.findMany({ where: { id: { in: ids } }, select: { id: true, status: true, ownerId: true } })
      : [];
    const byId = new Map(targets.map((p) => [p.id, p]));
    const describe = (n: (typeof rows)[number]) => {
      const pid = (n.data as { propertyId?: unknown } | null)?.propertyId;
      if (typeof pid !== 'string') return { propertyStatus: null, propertyAvailable: null };
      const target = byId.get(pid);
      const status = target?.status ?? null;
      // An ARCHIVED listing 404s for everyone, its owner included, so the row cannot link there.
      const available = !!target && status !== 'ARCHIVED' && (status === 'APPROVED' || target.ownerId === req.user!.id || req.user!.role === 'ADMIN');
      return { propertyStatus: status, propertyAvailable: available };
    };
    res.json({
      ...paginated(rows.map((n) => ({ ...serializeNotification(n), ...describe(n) })), total, { page, limit }),
      unreadCount,
    });
  } catch (err) {
    next(err);
  }
});

notificationsRouter.patch('/:id/read', authenticate, async (req, res, next) => {
  try {
    const notification = await prisma.notification.findUnique({ where: { id: req.params.id } });
    if (!notification || notification.userId !== req.user!.id) throw ApiError.notFound('Notification not found');
    const updated = await prisma.notification.update({
      where: { id: notification.id },
      data: { readAt: notification.readAt ?? new Date() },
    });
    res.json({ notification: serializeNotification(updated) });
  } catch (err) {
    next(err);
  }
});

notificationsRouter.post('/read-all', authenticate, async (req, res, next) => {
  try {
    const result = await prisma.notification.updateMany({
      where: { userId: req.user!.id, readAt: null },
      data: { readAt: new Date() },
    });
    res.json({ updated: result.count });
  } catch (err) {
    next(err);
  }
});
