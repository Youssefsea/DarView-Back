import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { validate } from '../../lib/validate';
import { authenticate } from '../../middleware/auth';
import { serializeProperty } from '../../lib/serialize';
import { ApiError } from '../../lib/errors';

export const compareRouter = Router();

const fullInclude = {
  images: { orderBy: { order: 'asc' as const } },
  panoramas: true,
  tour: { select: { id: true } },
  owner: { include: { _count: { select: { properties: { where: { status: 'APPROVED' as const } } } } } },
  _count: { select: { favorites: true } },
};

/** GET /compare?ids=a,b,c — 2..4 approved properties + best-of matrix */
compareRouter.get('/compare', async (req, res, next) => {
  try {
    const ids = String(req.query.ids ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (new Set(ids).size !== ids.length) throw ApiError.validation('ids must not contain duplicates');
    if (ids.length < 2 || ids.length > 4 || !ids.every((id) => /^[0-9a-f-]{36}$/i.test(id))) {
      throw ApiError.validation('ids must be 2 to 4 comma-separated property UUIDs');
    }
    const rows = await prisma.property.findMany({
      where: { id: { in: ids }, status: 'APPROVED' },
      include: fullInclude,
    });
    // A saved comparison outlives the homes in it: an owner can archive one, or a listing can
    // leave the approved set. Failing the whole request left the visitor with an error and a
    // Reset that threw away the homes that still exist, so answer with what is there and name
    // what is not.
    const found = ids.filter((id) => rows.some((r) => r.id === id));
    const missing = ids.filter((id) => !found.includes(id));
    if (!found.length) throw ApiError.notFound('None of these properties were found or approved');
    const ordered = found.map((id) => rows.find((r) => r.id === id)!);
    const idx = {
      cheapest: 0,
      largest: 0,
      bestRated: 0,
      bestPricePerSqm: 0,
    };
    ordered.forEach((p, i) => {
      if (Number(p.price) < Number(ordered[idx.cheapest].price)) idx.cheapest = i;
      if (p.area > ordered[idx.largest].area) idx.largest = i;
      if (p.ratingAvg > ordered[idx.bestRated].ratingAvg) idx.bestRated = i;
      if (Number(p.price) / p.area < Number(ordered[idx.bestPricePerSqm].price) / ordered[idx.bestPricePerSqm].area) {
        idx.bestPricePerSqm = i;
      }
    });
    res.json({ properties: ordered.map(serializeProperty), best: idx, missing });
  } catch (err) {
    next(err);
  }
});

compareRouter.get('/comparisons', authenticate, async (req, res, next) => {
  try {
    const rows = await prisma.comparison.findMany({
      where: { userId: req.user!.id },
      orderBy: { createdAt: 'desc' },
    });
    res.json({
      comparisons: rows.map((c) => ({ id: c.id, name: c.name, propertyIds: c.propertyIds, createdAt: c.createdAt.toISOString() })),
    });
  } catch (err) {
    next(err);
  }
});

const saveSchema = z.object({
  name: z.string().max(80).optional(),
  propertyIds: z.array(z.string().uuid()).min(2).max(4),
});

compareRouter.post('/comparisons', authenticate, validate(saveSchema), async (req, res, next) => {
  try {
    const { name, propertyIds } = req.body as z.infer<typeof saveSchema>;
    const count = await prisma.property.count({ where: { id: { in: propertyIds }, status: 'APPROVED' } });
    if (count !== new Set(propertyIds).size || count !== propertyIds.length) {
      throw ApiError.validation('All propertyIds must be distinct approved properties');
    }
    const comparison = await prisma.comparison.create({
      data: { userId: req.user!.id, name: name ?? null, propertyIds },
    });
    res.status(201).json({
      comparison: { id: comparison.id, name: comparison.name, propertyIds: comparison.propertyIds, createdAt: comparison.createdAt.toISOString() },
    });
  } catch (err) {
    next(err);
  }
});

compareRouter.delete('/comparisons/:id', authenticate, async (req, res, next) => {
  try {
    const comparison = await prisma.comparison.findUnique({ where: { id: req.params.id } });
    if (!comparison || comparison.userId !== req.user!.id) throw ApiError.notFound('Comparison not found');
    await prisma.comparison.delete({ where: { id: comparison.id } });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});
