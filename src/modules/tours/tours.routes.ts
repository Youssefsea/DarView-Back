import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { validate, rejectEmptyBody } from '../../lib/validate';
import { authenticate } from '../../middleware/auth';
import { serializeScene, serializeHotspot } from '../../lib/serialize';
import { ApiError } from '../../lib/errors';

export const toursRouter = Router();

export const MAX_SCENES_PER_TOUR = 60;
export const MAX_HOTSPOTS_PER_SCENE = 50;

const nameSchema = z.object({ ar: z.string().min(1).max(80), en: z.string().min(1).max(80) });

async function getOrCreateTour(propertyId: string) {
  const existing = await prisma.tour.findUnique({ where: { propertyId } });
  if (existing) return existing;
  return prisma.tour.create({ data: { propertyId } });
}

async function assertOwnsScene(userId: string, role: string, sceneId: string) {
  const scene = await prisma.tourScene.findUnique({
    where: { id: sceneId },
    include: { tour: { include: { property: true } }, hotspots: true },
  });
  if (!scene) throw ApiError.notFound('Scene not found');
  if (role !== 'ADMIN' && scene.tour.property.ownerId !== userId) {
    throw ApiError.forbidden('You do not own this tour');
  }
  return scene;
}

async function tourPayload(propertyId: string) {
  const tour = await prisma.tour.findUnique({
    where: { propertyId },
    include: { scenes: { include: { hotspots: true }, orderBy: { order: 'asc' } } },
  });
  if (!tour) return { id: null, propertyId, startSceneId: null, scenes: [] };
  const panoramaIds = tour.scenes.map((s) => s.panoramaId);
  const panoramas = await prisma.panorama.findMany({ where: { id: { in: panoramaIds } } });
  const urlById = new Map(panoramas.map((p) => [p.id, p.url]));
  return {
    id: tour.id,
    propertyId,
    startSceneId: tour.scenes[0]?.id ?? null,
    scenes: tour.scenes.map((s) => serializeScene(s, urlById.get(s.panoramaId) ?? '')),
  };
}

/**
 * GET /properties/:id/tour/manage — the owner's (or an admin's) view of the tour, in any status.
 * The public endpoint only answers for APPROVED listings, which is right for visitors but left
 * the editor reading "no tour yet" for a draft: rooms the owner had just added disappeared on
 * the next load, and the tour could only be built after approval.
 */
toursRouter.get('/properties/:id/tour/manage', authenticate, async (req, res, next) => {
  try {
    const property = await prisma.property.findUnique({ where: { id: req.params.id } });
    if (!property) throw ApiError.notFound('Property not found');
    if (req.user!.role !== 'ADMIN' && property.ownerId !== req.user!.id) {
      throw ApiError.forbidden('You do not own this listing');
    }
    res.json({ tour: await tourPayload(property.id) });
  } catch (err) {
    next(err);
  }
});

/** GET /properties/:id/tour — public viewer payload (approved listings only) */
toursRouter.get('/properties/:id/tour', async (req, res, next) => {
  try {
    const property = await prisma.property.findUnique({ where: { id: req.params.id } });
    if (!property || property.status !== 'APPROVED') throw ApiError.notFound('Property not found');
    res.json({ tour: await tourPayload(property.id) });
  } catch (err) {
    next(err);
  }
});

const createSceneSchema = z.object({
  name: nameSchema,
  panoramaId: z.string().uuid(),
  order: z.number().int().min(0).optional(),
  initialYaw: z.number().min(-Math.PI).max(Math.PI).default(0),
  initialPitch: z.number().min(-Math.PI / 2).max(Math.PI / 2).default(0),
});

/** POST /properties/:id/tour/scenes */
toursRouter.post(
  '/properties/:id/tour/scenes',
  authenticate,
  validate(createSceneSchema),
  async (req, res, next) => {
    try {
      const property = await prisma.property.findUnique({ where: { id: req.params.id } });
      if (!property) throw ApiError.notFound('Property not found');
      if (req.user!.role !== 'ADMIN' && property.ownerId !== req.user!.id) {
        throw ApiError.forbidden('You do not own this listing');
      }
      const input = req.body as z.infer<typeof createSceneSchema>;
      const panorama = await prisma.panorama.findFirst({ where: { id: input.panoramaId, propertyId: property.id } });
      if (!panorama) throw ApiError.validation('panoramaId must be a panorama uploaded to this property');
      const tour = await getOrCreateTour(property.id);
      if ((await prisma.tourScene.count({ where: { tourId: tour.id } })) >= MAX_SCENES_PER_TOUR) {
        throw ApiError.validation(`A tour can have at most ${MAX_SCENES_PER_TOUR} scenes`);
      }
      let order = input.order;
      if (order === undefined) {
        const agg = await prisma.tourScene.aggregate({ where: { tourId: tour.id }, _max: { order: true } });
        order = (agg._max.order ?? -1) + 1;
      } else {
        const clash = await prisma.tourScene.findUnique({ where: { tourId_order: { tourId: tour.id, order } } });
        if (clash) throw ApiError.conflict(`A scene already uses order ${order}`);
      }
      const scene = await prisma.tourScene.create({
        data: {
          tourId: tour.id,
          nameAr: input.name.ar,
          nameEn: input.name.en,
          panoramaId: panorama.id,
          order,
          initialYaw: input.initialYaw,
          initialPitch: input.initialPitch,
        },
        include: { hotspots: true },
      });
      res.status(201).json({ scene: serializeScene(scene, panorama.url) });
    } catch (err) {
      next(err);
    }
  },
);

const patchSceneSchema = z.object({
  name: nameSchema.optional(),
  panoramaId: z.string().uuid().optional(),
  order: z.number().int().min(0).optional(),
  initialYaw: z.number().min(-Math.PI).max(Math.PI).optional(),
  initialPitch: z.number().min(-Math.PI / 2).max(Math.PI / 2).optional(),
});

/** PATCH /tours/scenes/:sceneId */
toursRouter.patch('/tours/scenes/:sceneId', authenticate, validate(patchSceneSchema), rejectEmptyBody, async (req, res, next) => {
  try {
    const scene = await assertOwnsScene(req.user!.id, req.user!.role, req.params.sceneId);
    const input = req.body as z.infer<typeof patchSceneSchema>;
    const data: Record<string, unknown> = {};
    if (input.name) { data.nameAr = input.name.ar; data.nameEn = input.name.en; }
    if (input.initialYaw !== undefined) data.initialYaw = input.initialYaw;
    if (input.initialPitch !== undefined) data.initialPitch = input.initialPitch;
    let panoramaUrl: string | undefined;
    if (input.panoramaId) {
      const panorama = await prisma.panorama.findFirst({
        where: { id: input.panoramaId, propertyId: scene.tour.propertyId },
      });
      if (!panorama) throw ApiError.validation('panoramaId must belong to this property');
      data.panoramaId = panorama.id;
      panoramaUrl = panorama.url;
    }
    if (input.order !== undefined && input.order !== scene.order) {
      const clash = await prisma.tourScene.findUnique({ where: { tourId_order: { tourId: scene.tourId, order: input.order } } });
      if (clash) throw ApiError.conflict(`A scene already uses order ${input.order}`);
      data.order = input.order;
    }
    const updated = await prisma.tourScene.update({ where: { id: scene.id }, data, include: { hotspots: true } });
    if (!panoramaUrl) {
      const p = await prisma.panorama.findUnique({ where: { id: updated.panoramaId } });
      panoramaUrl = p?.url ?? '';
    }
    res.json({ scene: serializeScene(updated, panoramaUrl) });
  } catch (err) {
    next(err);
  }
});

/** DELETE /tours/scenes/:sceneId */
toursRouter.delete('/tours/scenes/:sceneId', authenticate, async (req, res, next) => {
  try {
    const scene = await assertOwnsScene(req.user!.id, req.user!.role, req.params.sceneId);
    // hotspots.targetSceneId has no foreign key, so links from OTHER rooms to this one would be
    // left dangling (a dead arrow in the viewer). The editor's confirm promises they go too.
    await prisma.$transaction([
      prisma.hotspot.deleteMany({ where: { targetSceneId: scene.id } }),
      prisma.tourScene.delete({ where: { id: scene.id } }),
    ]);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

const hotspotSchema = z.object({
  yaw: z.number().min(-Math.PI).max(Math.PI),
  pitch: z.number().min(-Math.PI / 2).max(Math.PI / 2),
  label: z.object({ ar: z.string().max(80).default(''), en: z.string().max(80).default('') }).optional(),
  targetSceneId: z.string().uuid(),
});

/** POST /tours/scenes/:sceneId/hotspots */
toursRouter.post('/tours/scenes/:sceneId/hotspots', authenticate, validate(hotspotSchema), async (req, res, next) => {
  try {
    const scene = await assertOwnsScene(req.user!.id, req.user!.role, req.params.sceneId);
    const input = req.body as z.infer<typeof hotspotSchema>;
    const target = await prisma.tourScene.findUnique({ where: { id: input.targetSceneId } });
    if (!target || target.tourId !== scene.tourId) {
      throw ApiError.validation('targetSceneId must be a scene in the same tour');
    }
    if ((await prisma.hotspot.count({ where: { sceneId: scene.id } })) >= MAX_HOTSPOTS_PER_SCENE) {
      throw ApiError.validation(`A scene can have at most ${MAX_HOTSPOTS_PER_SCENE} hotspots`);
    }
    const hotspot = await prisma.hotspot.create({
      data: {
        sceneId: scene.id,
        yaw: input.yaw,
        pitch: input.pitch,
        labelAr: input.label?.ar ?? '',
        labelEn: input.label?.en ?? '',
        targetSceneId: target.id,
      },
    });
    res.status(201).json({ hotspot: serializeHotspot(hotspot) });
  } catch (err) {
    next(err);
  }
});

// label fields have no default on PATCH, so sending only {en} must not wipe the Arabic label
const patchHotspotSchema = hotspotSchema.partial().extend({
  label: z.object({ ar: z.string().max(80).optional(), en: z.string().max(80).optional() }).optional(),
});

/** PATCH /tours/hotspots/:hotspotId */
toursRouter.patch('/tours/hotspots/:hotspotId', authenticate, validate(patchHotspotSchema), rejectEmptyBody, async (req, res, next) => {
  try {
    const hotspot = await prisma.hotspot.findUnique({ where: { id: req.params.hotspotId }, include: { scene: true } });
    if (!hotspot) throw ApiError.notFound('Hotspot not found');
    await assertOwnsScene(req.user!.id, req.user!.role, hotspot.sceneId);
    const input = req.body as z.infer<typeof patchHotspotSchema>;
    const data: Record<string, unknown> = {};
    if (input.yaw !== undefined) data.yaw = input.yaw;
    if (input.pitch !== undefined) data.pitch = input.pitch;
    if (input.label?.ar !== undefined) data.labelAr = input.label.ar;
    if (input.label?.en !== undefined) data.labelEn = input.label.en;
    if (input.targetSceneId) {
      const target = await prisma.tourScene.findUnique({ where: { id: input.targetSceneId } });
      if (!target || target.tourId !== hotspot.scene.tourId) {
        throw ApiError.validation('targetSceneId must be a scene in the same tour');
      }
      data.targetSceneId = target.id;
    }
    const updated = await prisma.hotspot.update({ where: { id: hotspot.id }, data });
    res.json({ hotspot: serializeHotspot(updated) });
  } catch (err) {
    next(err);
  }
});

/** DELETE /tours/hotspots/:hotspotId */
toursRouter.delete('/tours/hotspots/:hotspotId', authenticate, async (req, res, next) => {
  try {
    const hotspot = await prisma.hotspot.findUnique({ where: { id: req.params.hotspotId } });
    if (!hotspot) throw ApiError.notFound('Hotspot not found');
    await assertOwnsScene(req.user!.id, req.user!.role, hotspot.sceneId);
    await prisma.hotspot.delete({ where: { id: hotspot.id } });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});
