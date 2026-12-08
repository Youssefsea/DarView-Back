import { Router } from 'express';
import { prisma } from '../../lib/prisma';
import { authenticate, requireRole } from '../../middleware/auth';

export const ownerStatsRouter = Router();

/** GET /owner/stats — per-listing performance + last-30-days activity (OWNER) */
ownerStatsRouter.get('/stats', authenticate, requireRole('OWNER', 'ADMIN'), async (req, res, next) => {
  try {
    const ownerId = req.user!.id;
    const properties = await prisma.property.findMany({
      where: { ownerId, status: { not: 'ARCHIVED' } },
      include: { _count: { select: { favorites: true, views: true, contactEvents: true, reviews: true } } },
      orderBy: { createdAt: 'desc' },
    });
    const ids = properties.map((p) => p.id);

    // Bucket in UTC end-to-end: mixing local midnight (setHours) with UTC keys
    // (toISOString) shifts every bucket by the server offset and drops today's
    // events when local time has already crossed into the next UTC day.
    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    since.setUTCDate(since.getUTCDate() - 29);

    const [views, inquiries] = await Promise.all([
      prisma.propertyView.findMany({ where: { propertyId: { in: ids }, createdAt: { gte: since } }, select: { createdAt: true } }),
      prisma.contactEvent.findMany({ where: { propertyId: { in: ids }, createdAt: { gte: since } }, select: { createdAt: true } }),
    ]);

    const dayKey = (d: Date) => d.toISOString().slice(0, 10);
    const viewsByDay: Array<{ date: string; views: number; inquiries: number }> = [];
    for (let i = 0; i < 30; i++) {
      const d = new Date(since);
      d.setUTCDate(d.getUTCDate() + i);
      viewsByDay.push({ date: dayKey(d), views: 0, inquiries: 0 });
    }
    const indexByDate = new Map(viewsByDay.map((d, i) => [d.date, i]));
    for (const v of views) {
      const i = indexByDate.get(dayKey(v.createdAt));
      if (i !== undefined) viewsByDay[i].views++;
    }
    for (const c of inquiries) {
      const i = indexByDate.get(dayKey(c.createdAt));
      if (i !== undefined) viewsByDay[i].inquiries++;
    }

    res.json({
      totals: {
        listings: properties.length,
        views: properties.reduce((s, p) => s + p.viewCount, 0),
        favorites: properties.reduce((s, p) => s + p._count.favorites, 0),
        inquiries: properties.reduce((s, p) => s + p._count.contactEvents, 0),
        reviews: properties.reduce((s, p) => s + p._count.reviews, 0),
      },
      perListing: properties.map((p) => ({
        propertyId: p.id,
        title: { ar: p.titleAr, en: p.titleEn },
        status: p.status,
        views: p.viewCount,
        favorites: p._count.favorites,
        inquiries: p._count.contactEvents,
        ratingAvg: p.ratingAvg,
        ratingCount: p.ratingCount,
      })),
      viewsByDay,
    });
  } catch (err) {
    next(err);
  }
});
