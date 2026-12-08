import { Router } from 'express';
import { prisma } from '../../lib/prisma';
import { authenticate } from '../../middleware/auth';
import { serializeCard } from '../../lib/serialize';
import { pageParams, paginated } from '../../lib/pagination';
import { ApiError } from '../../lib/errors';

export const favoritesRouter = Router();

favoritesRouter.get('/', authenticate, async (req, res, next) => {
  try {
    const { page, limit, skip } = pageParams(req);
    const where = { userId: req.user!.id, property: { status: 'APPROVED' as const } };
    const [total, rows] = await Promise.all([
      prisma.favorite.count({ where }),
      prisma.favorite.findMany({
        where,
        include: {
          property: {
            include: {
              images: { orderBy: { order: 'asc' }, take: 1 },
              tour: { select: { id: true } },
              _count: { select: { favorites: true } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
    ]);
    res.json(paginated(rows.map((f) => serializeCard(f.property)), total, { page, limit }));
  } catch (err) {
    next(err);
  }
});

async function approvedProperty(id: string) {
  const property = await prisma.property.findUnique({ where: { id } });
  if (!property || property.status !== 'APPROVED') throw ApiError.notFound('Property not found');
  return property;
}

/**
 * GET /favorites/ids — every saved property id for the caller, unpaged.
 * The heart on a card needs to know whether THIS home is saved. Reading that from the paged list
 * meant asking for 50 rows, so a buyer with more than 50 saved homes saw unsaved hearts on the rest.
 */
favoritesRouter.get('/ids', authenticate, async (req, res, next) => {
  try {
    const rows = await prisma.favorite.findMany({
      where: { userId: req.user!.id, property: { status: 'APPROVED' } },
      select: { propertyId: true },
    });
    res.json({ ids: rows.map((r) => r.propertyId) });
  } catch (err) {
    next(err);
  }
});

favoritesRouter.put('/:propertyId', authenticate, async (req, res, next) => {
  try {
    const property = await approvedProperty(req.params.propertyId);
    const existing = await prisma.favorite.findUnique({
      where: { userId_propertyId: { userId: req.user!.id, propertyId: property.id } },
    });
    if (!existing) {
      await prisma.favorite.create({ data: { userId: req.user!.id, propertyId: property.id } });
      if (property.ownerId !== req.user!.id) {
        await prisma.notification.create({
          data: {
            userId: property.ownerId,
            type: 'NEW_FAVORITE',
            titleAr: 'إعلانك أُضيف إلى المفضلة',
            titleEn: 'Your listing was favorited',
            bodyAr: `أحد المستخدمين أضاف "${property.titleAr}" إلى مفضلته.`,
            bodyEn: `Someone added "${property.titleEn}" to their favorites.`,
            data: { propertyId: property.id },
          },
        });
      }
    }
    res.json({ isFavorite: true });
  } catch (err) {
    next(err);
  }
});

favoritesRouter.delete('/:propertyId', authenticate, async (req, res, next) => {
  try {
    await prisma.favorite.deleteMany({ where: { userId: req.user!.id, propertyId: req.params.propertyId } });
    res.json({ isFavorite: false });
  } catch (err) {
    next(err);
  }
});
