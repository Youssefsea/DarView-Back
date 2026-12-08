import { enumQuery } from '../../lib/enumParam';
import { matchCity } from '../../lib/cities';
import { escapeLike } from '../../lib/like';
import crypto from 'crypto';
import rateLimit from 'express-rate-limit';
import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { config } from '../../config';
import { rejectEmptyBody, validate } from '../../lib/validate';
import { authenticate, optionalAuth, requireRole } from '../../middleware/auth';
import { serializeCard, serializeProperty, serializeReview, serializePanorama } from '../../lib/serialize';
import { pageParams, paginated } from '../../lib/pagination';
import { ApiError } from '../../lib/errors';
import { langOf } from '../../lib/i18n';
import { imageUpload, panoramaUpload, storeUploadedFile, deleteStoredFile, validateUploadedImages } from '../../middleware/upload';
import { imageSize } from 'image-size';
import type { Prisma } from '@prisma/client';

export const MAX_IMAGES_PER_PROPERTY = 40;
export const MAX_PANORAMAS_PER_PROPERTY = 60;

export const propertiesRouter = Router();

const localized = z.object({ ar: z.string().min(1).max(4000), en: z.string().min(1).max(4000) });
const titleSchema = z.object({ ar: z.string().min(1).max(140), en: z.string().min(1).max(140) });

const propertyInputSchema = z.object({
  title: titleSchema,
  description: localized,
  type: z.enum(['APARTMENT', 'VILLA', 'STUDIO', 'DUPLEX', 'PENTHOUSE', 'OFFICE', 'LAND', 'COMMERCIAL']),
  purpose: z.enum(['SALE', 'RENT']),
  price: z.number().positive().max(1e12),
  currency: z.string().length(3).default('EGP'),
  area: z.number().positive().max(1e7),
  rooms: z.number().int().min(0).max(100),
  bathrooms: z.number().int().min(0).max(100),
  floor: z.number().int().min(-5).max(200).nullish(),
  furnished: z.boolean().default(false),
  amenities: z.array(z.string().min(1).max(40)).max(30).default([]),
  city: z.string().min(1).max(80),
  district: z.string().max(80).nullish(),
  address: z.string().min(1).max(255),
  lat: z.number().min(-90).max(90).nullish(),
  lng: z.number().min(-180).max(180).nullish(),
});

const propertyPatchSchema = propertyInputSchema.partial();

const parseNums = (v: string, n: number) => {
  const nums = v.split(',').map((x) => (x.trim() === '' ? NaN : Number(x)));
  return nums.length === n && nums.every(Number.isFinite) ? nums : null;
};
const inGeo = (lng: number, lat: number) => Math.abs(lng) <= 180 && Math.abs(lat) <= 90;
function validBbox(v: string) {
  const n = parseNums(v, 4);
  // Leaflet viewports can extend past +-180/90 when zoomed out, so range is clamped, not rejected.
  return !!n && n[0] <= n[2] && n[1] <= n[3];
}
function validNear(v: string) {
  const n = parseNums(v, 3);
  return !!n && inGeo(n[0], n[1]) && n[2] > 0 && n[2] <= 500;
}

// z.coerce.boolean() treats every non-empty string as true, so `?hasTour=false` and
// `?furnished=false` used to filter as if they were true. Parse the value explicitly.
const boolQuery = z.enum(['true', 'false', '1', '0']).optional().transform((v) => (v === undefined ? undefined : v === 'true' || v === '1'));

// A typed trailing space or a shared link such as `?city=Cairo%20` used to filter as an exact
// match for "Cairo " and return zero homes. Trim every free-text filter, and let a
// whitespace-only value mean "no filter" rather than "match a blank string".
const textQuery = (max: number) =>
  z.string().max(max).transform((v) => v.trim() || undefined).optional();

const searchSchema = z.object({
  q: textQuery(120),
  city: textQuery(80),
  district: textQuery(80),
  type: z.enum(['APARTMENT', 'VILLA', 'STUDIO', 'DUPLEX', 'PENTHOUSE', 'OFFICE', 'LAND', 'COMMERCIAL']).optional(),
  purpose: z.enum(['SALE', 'RENT']).optional(),
  minPrice: z.coerce.number().finite().min(0).optional(),
  maxPrice: z.coerce.number().finite().min(0).optional(),
  minArea: z.coerce.number().finite().min(0).optional(),
  maxArea: z.coerce.number().finite().min(0).optional(),
  rooms: z.coerce.number().int().min(0).optional(),
  furnished: boolQuery,
  amenities: textQuery(300),
  bbox: z.string().max(80).refine(validBbox, 'bbox must be minLng,minLat,maxLng,maxLat with min <= max').optional(),
  near: z.string().max(80).refine(validNear, 'near must be lng,lat,radiusKm with 0 < radiusKm <= 500').optional(),
  hasTour: boolQuery,
  sort: z.enum(['newest', 'price_asc', 'price_desc', 'area_desc', 'rating']).default('newest'),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

function toData(input: z.infer<typeof propertyInputSchema>) {
  return {
    titleAr: input.title.ar,
    titleEn: input.title.en,
    descriptionAr: input.description.ar,
    descriptionEn: input.description.en,
    type: input.type,
    purpose: input.purpose,
    price: input.price,
    currency: input.currency,
    area: input.area,
    rooms: input.rooms,
    bathrooms: input.bathrooms,
    floor: input.floor ?? null,
    furnished: input.furnished,
    amenities: input.amenities,
    city: input.city,
    district: input.district ?? null,
    address: input.address,
    lat: input.lat ?? null,
    lng: input.lng ?? null,
  };
}

function buildWhere(query: z.infer<typeof searchSchema>): Prisma.PropertyWhereInput {
  const where: Prisma.PropertyWhereInput = { status: 'APPROVED' };
  if (query.q) {
    const q = escapeLike(query.q);
    where.OR = [
      { titleAr: { contains: q, mode: 'insensitive' } },
      { titleEn: { contains: q, mode: 'insensitive' } },
      { descriptionAr: { contains: q, mode: 'insensitive' } },
      { descriptionEn: { contains: q, mode: 'insensitive' } },
      { city: { contains: q, mode: 'insensitive' } },
      { district: { contains: q, mode: 'insensitive' } },
      { address: { contains: q, mode: 'insensitive' } },
    ];
    // Listings store city in English, so an Arabic place name ("القاهرة", "الجيزة") matched no
    // row at all while the same place in English matched thousands. Read the city out of the term
    // and match the name the database holds.
    const city = matchCity(query.q);
    if (city) where.OR.push({ city: { contains: city, mode: 'insensitive' } });
  }
  if (query.city) where.city = { equals: query.city, mode: 'insensitive' };
  if (query.district) where.district = { equals: query.district, mode: 'insensitive' };
  if (query.type) where.type = query.type;
  if (query.purpose) where.purpose = query.purpose;
  if (query.minPrice || query.maxPrice) {
    where.price = {};
    if (query.minPrice) (where.price as Prisma.DecimalFilter).gte = query.minPrice;
    if (query.maxPrice) (where.price as Prisma.DecimalFilter).lte = query.maxPrice;
  }
  if (query.minArea || query.maxArea) {
    where.area = {};
    if (query.minArea) where.area.gte = query.minArea;
    if (query.maxArea) where.area.lte = query.maxArea;
  }
  // The search filter offers "2+", "3+", "4+" - at least that many bedrooms - and an exact match
  // made "2+" mean exactly two, so a visitor looking for two or more never saw the larger homes.
  // The demo's mock already read it this way.
  if (query.rooms !== undefined) where.rooms = { gte: query.rooms };
  if (query.furnished !== undefined) where.furnished = query.furnished;
  if (query.amenities) {
    const list = query.amenities.split(',').map((s) => s.trim()).filter(Boolean);
    if (list.length) where.amenities = { hasEvery: list };
  }
  if (query.hasTour === true) where.tour = { isNot: null };
  else if (query.hasTour === false) where.tour = { is: null };
  if (query.bbox) {
    const nums = query.bbox.split(',').map(Number);
    if (nums.length === 4 && nums.every(Number.isFinite)) {
      const clamp = (v: number, lim: number) => Math.max(-lim, Math.min(lim, v));
      const [minLng, minLat, maxLng, maxLat] = [clamp(nums[0], 180), clamp(nums[1], 90), clamp(nums[2], 180), clamp(nums[3], 90)];
      where.lng = { gte: minLng, lte: maxLng };
      where.lat = { gte: minLat, lte: maxLat };
    }
  } else if (query.near) {
    const nums = query.near.split(',').map(Number);
    if (nums.length === 3 && nums.every(Number.isFinite)) {
      const [lng, lat, radiusKm] = nums;
      const dLat = radiusKm / 111;
      const dLng = radiusKm / (111 * Math.max(0.1, Math.cos((lat * Math.PI) / 180)));
      where.lat = { gte: lat - dLat, lte: lat + dLat };
      where.lng = { gte: lng - dLng, lte: lng + dLng };
    }
  }
  return where;
}

const orderByFor = (sort: string): Prisma.PropertyOrderByWithRelationInput =>
  sort === 'price_asc' ? { price: 'asc' }
  : sort === 'price_desc' ? { price: 'desc' }
  : sort === 'area_desc' ? { area: 'desc' }
  : sort === 'rating' ? { ratingAvg: 'desc' }
  : { createdAt: 'desc' };

const cardInclude = {
  images: { orderBy: { order: 'asc' as const }, take: 1 },
  tour: { select: { id: true } },
  _count: { select: { favorites: true } },
};

/** GET /properties — public search */
propertiesRouter.get('/', validate(searchSchema, 'query'), async (req, res, next) => {
  try {
    const query = req.query as unknown as z.infer<typeof searchSchema>;
    const where = buildWhere(query);
    const { page, limit, skip } = pageParams(req);
    const [total, rows] = await Promise.all([
      prisma.property.count({ where }),
      prisma.property.findMany({ where, include: cardInclude, orderBy: orderByFor(query.sort), skip, take: limit }),
    ]);
    res.json(paginated(rows.map((p) => serializeCard(p)), total, { page, limit }));
  } catch (err) {
    next(err);
  }
});

/** GET /properties/mine — owner list (declared before /:id) */
propertiesRouter.get('/mine', authenticate, requireRole('OWNER', 'ADMIN'), async (req, res, next) => {
  try {
    const status = enumQuery(req.query.status, ['DRAFT', 'PENDING', 'APPROVED', 'REJECTED', 'ARCHIVED'] as const, 'status');
    const where: Prisma.PropertyWhereInput = { ownerId: req.user!.id };
    // Archived listings are the owner's soft-deleted ones: hidden unless asked for explicitly.
    where.status = status ?? { not: 'ARCHIVED' };
    const { page, limit, skip } = pageParams(req);
    const [total, rows] = await Promise.all([
      prisma.property.count({ where }),
      prisma.property.findMany({ where, include: cardInclude, orderBy: { createdAt: 'desc' }, skip, take: limit }),
    ]);
    res.json(paginated(rows.map((p) => serializeCard(p)), total, { page, limit }));
  } catch (err) {
    next(err);
  }
});

/** POST /properties — create (OWNER) */
propertiesRouter.post('/', authenticate, requireRole('OWNER', 'ADMIN'), validate(propertyInputSchema), async (req, res, next) => {
  try {
    const input = req.body as z.infer<typeof propertyInputSchema>;
    const property = await prisma.property.create({
      data: { ...toData(input), ownerId: req.user!.id },
      include: { images: true, panoramas: true, tour: { select: { id: true } }, owner: true, _count: { select: { favorites: true } } },
    });
    res.status(201).json({ property: serializeProperty(property) });
  } catch (err) {
    next(err);
  }
});

async function loadProperty(id: string) {
  return prisma.property.findUnique({
    where: { id },
    include: {
      images: { orderBy: { order: 'asc' } },
      panoramas: true,
      tour: { select: { id: true } },
      owner: { include: { _count: { select: { properties: { where: { status: 'APPROVED' } } } } } },
      _count: { select: { favorites: true } },
    },
  });
}

/** GET /properties/:id — public for APPROVED; owner/admin for own */
propertiesRouter.get('/:id', optionalAuth, async (req, res, next) => {
  try {
    const property = await loadProperty(req.params.id);
    if (!property || property.status === 'ARCHIVED') throw ApiError.notFound('Property not found');
    const isOwner = req.user?.id === property.ownerId;
    const isAdmin = req.user?.role === 'ADMIN';
    if (property.status !== 'APPROVED' && !isOwner && !isAdmin) {
      throw ApiError.notFound('Property not found'); // do not leak existence
    }
    // Record the view, deduplicated: the owner/admin viewing their own listing
    // never counts, and the same viewer (user id, or ip+UA hash when anonymous)
    // counts at most once per 6 hours so refreshes don't inflate owner stats.
    if (!isOwner && !isAdmin) {
      const viewerKey = req.user?.id
        ?? crypto.createHash('sha256').update(`${req.ip}|${req.headers['user-agent'] ?? ''}`).digest('hex').slice(0, 32);
      const recentWindow = new Date(Date.now() - 6 * 3600 * 1000);
      // Serialize per (listing, viewer): parallel loads from one visitor would all pass the
      // "not seen" check before any insert landed. The advisory lock lives until the transaction ends.
      const counted = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`view:${property.id}:${viewerKey}`}))`;
        const seen = await tx.propertyView.findFirst({
          where: { propertyId: property.id, viewerKey, createdAt: { gte: recentWindow } },
          select: { id: true },
        });
        if (seen) return false;
        await tx.property.update({ where: { id: property.id }, data: { viewCount: { increment: 1 } } });
        await tx.propertyView.create({ data: { propertyId: property.id, viewerKey } });
        return true;
      });
      if (counted) property.viewCount += 1;
    }
    let isFavorite = false;
    if (req.user) {
      const fav = await prisma.favorite.findUnique({
        where: { userId_propertyId: { userId: req.user.id, propertyId: property.id } },
      });
      isFavorite = Boolean(fav);
    }
    res.json({ property: serializeProperty(property), isFavorite });
  } catch (err) {
    next(err);
  }
});

async function mustOwn(req: { user?: { id: string; role: string } }, id: string) {
  const property = await prisma.property.findUnique({ where: { id } });
  if (!property) throw ApiError.notFound('Property not found');
  if (req.user!.role !== 'ADMIN' && property.ownerId !== req.user!.id) {
    throw ApiError.forbidden('You do not own this listing');
  }
  return property;
}

/**
 * Ownership gate that runs BEFORE multer in the upload routes. Multer writes
 * files to disk the moment it runs, so checking ownership after it meant a
 * refused request (403/404) left orphan files on disk that nothing ever
 * cleaned up. This runs first; the handler still calls mustOwn for the row.
 */
async function requireOwnProperty(req: Request, _res: Response, next: NextFunction) {
  try {
    await mustOwn(req, req.params.id);
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * PATCH /properties/:id — partial edit.
 * Editing an APPROVED listing sends it back to PENDING for re-review: an
 * admin-approved price, title or photo set must not be silently replaceable
 * while the listing stays live. The owner re-submits from the dashboard
 * (submit works from REJECTED too, and PENDING is the review queue).
 */
propertiesRouter.patch('/:id', authenticate, validate(propertyPatchSchema), rejectEmptyBody, async (req, res, next) => {
  try {
    const existing = await mustOwn(req, req.params.id);
    const input = req.body as z.infer<typeof propertyPatchSchema>;
    const data: Record<string, unknown> = {};
    if (input.title) { data.titleAr = input.title.ar; data.titleEn = input.title.en; }
    if (input.description) { data.descriptionAr = input.description.ar; data.descriptionEn = input.description.en; }
    for (const key of ['type', 'purpose', 'price', 'currency', 'area', 'rooms', 'bathrooms', 'furnished', 'amenities', 'city', 'address'] as const) {
      if (input[key] !== undefined) data[key] = input[key];
    }
    for (const key of ['floor', 'district', 'lat', 'lng'] as const) {
      if (input[key] !== undefined) data[key] = input[key] ?? null;
    }
    if (existing.status === 'APPROVED') {
      data.status = 'PENDING';
      data.rejectionReason = null;
    }
    const property = await prisma.property.update({
      where: { id: req.params.id },
      data,
      include: { images: { orderBy: { order: 'asc' } }, panoramas: true, tour: { select: { id: true } }, owner: true, _count: { select: { favorites: true } } },
    });
    res.json({ property: serializeProperty(property) });
  } catch (err) {
    next(err);
  }
});

/** DELETE /properties/:id — archive */
propertiesRouter.delete('/:id', authenticate, async (req, res, next) => {
  try {
    await mustOwn(req, req.params.id);
    await prisma.property.update({ where: { id: req.params.id }, data: { status: 'ARCHIVED' } });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

/** POST /properties/:id/submit — DRAFT/REJECTED -> PENDING */
propertiesRouter.post('/:id/submit', authenticate, async (req, res, next) => {
  try {
    const property = await mustOwn(req, req.params.id);
    if (!['DRAFT', 'REJECTED'].includes(property.status)) {
      throw ApiError.conflict(`Cannot submit a listing in status ${property.status}`);
    }
    const imageCount = await prisma.propertyImage.count({ where: { propertyId: property.id } });
    if (imageCount === 0) throw ApiError.validation('Add at least one photo before submitting');
    const updated = await prisma.property.update({
      where: { id: property.id },
      data: { status: 'PENDING', rejectionReason: null },
      include: { images: { orderBy: { order: 'asc' } }, panoramas: true, tour: { select: { id: true } }, owner: true, _count: { select: { favorites: true } } },
    });
    res.json({ property: serializeProperty(updated) });
  } catch (err) {
    next(err);
  }
});

// Contact reveals the owner's phone and inflates inquiry stats on every call:
// keep it public per contract, but throttle per IP well below the global limit.
const contactLimiter = rateLimit({
  windowMs: 60_000,
  limit: config.rateLimit.contactMaxPerMin,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => config.env === 'test',
  message: { error: { code: 'RATE_LIMITED', message: 'Too many contact requests, try again shortly' } },
});

/**
 * GET /properties/:id/contact — public; records an inquiry.
 * The owner's own preview (and an admin's) is not a buyer asking: counting it inflated the
 * Inquiries number on the owner dashboard every time they looked at their own listing.
 */
propertiesRouter.get('/:id/contact', contactLimiter, optionalAuth, async (req, res, next) => {
  try {
    const property = await prisma.property.findUnique({ where: { id: req.params.id }, include: { owner: true } });
    if (!property || property.status !== 'APPROVED') throw ApiError.notFound('Property not found');
    const self = req.user && (req.user.id === property.ownerId || req.user.role === 'ADMIN');
    if (!self) await prisma.contactEvent.create({ data: { propertyId: property.id } });
    const whatsapp = (property.owner.whatsapp ?? property.owner.phone).replace(/[^0-9]/g, '');
    const lang = langOf(req);
    const title = lang === 'ar' ? property.titleAr : property.titleEn;
    const message =
      lang === 'ar'
        ? `مرحباً، رأيت إعلانك "${title}" على DarView وأريد الاستفسار.`
        : `Hello, I saw your listing "${title}" on DarView and would like to ask about it.`;
    res.json({
      phone: property.owner.phone,
      whatsapp: property.owner.whatsapp ?? property.owner.phone,
      whatsappUrl: `https://wa.me/${whatsapp}?text=${encodeURIComponent(message)}`,
      ownerName: property.owner.name,
    });
  } catch (err) {
    next(err);
  }
});

/** POST /properties/:id/images — upload gallery photos */
propertiesRouter.post('/:id/images', authenticate, requireOwnProperty, imageUpload.array('files', 10), async (req, res, next) => {
  try {
    await validateUploadedImages(req);
    const property = await mustOwn(req, req.params.id);
    const files = (req.files as Express.Multer.File[]) ?? [];
    if (!files.length) throw ApiError.validation('No files uploaded (field: files)');
    const existing = await prisma.propertyImage.count({ where: { propertyId: property.id } });
    if (existing + files.length > MAX_IMAGES_PER_PROPERTY) {
      // Nothing was persisted yet (uploads are buffered in memory until
      // stored), so an over-limit request leaves nothing behind.
      throw ApiError.validation(`A listing can have at most ${MAX_IMAGES_PER_PROPERTY} photos (${existing} already uploaded)`);
    }
    const maxOrder = await prisma.propertyImage.aggregate({ where: { propertyId: property.id }, _max: { order: true } });
    let order = (maxOrder._max.order ?? -1) + 1;
    const created = [];
    for (const file of files) {
      created.push(
        await prisma.propertyImage.create({
          data: { propertyId: property.id, url: await storeUploadedFile(file), order: order++ },
        }),
      );
    }
    res.status(201).json({ images: created.map((i) => ({ id: i.id, url: i.url, order: i.order })) });
  } catch (err) {
    next(err);
  }
});

/** PATCH /properties/:id/images/reorder */
propertiesRouter.patch(
  '/:id/images/reorder',
  authenticate,
  validate(z.object({ imageIds: z.array(z.string().uuid()).min(1) })),
  async (req, res, next) => {
    try {
      const property = await mustOwn(req, req.params.id);
      const { imageIds } = req.body as { imageIds: string[] };
      const existing = await prisma.propertyImage.findMany({ where: { propertyId: property.id } });
      const existingIds = new Set(existing.map((i) => i.id));
      if (imageIds.length !== existing.length || !imageIds.every((id) => existingIds.has(id))) {
        throw ApiError.validation('imageIds must contain exactly the current images of this property');
      }
      await prisma.$transaction(
        imageIds.map((id, idx) =>
          // two-phase to respect the (propertyId, order) unique constraint
          prisma.propertyImage.update({ where: { id }, data: { order: 1000 + idx } }),
        ),
      );
      await prisma.$transaction(
        imageIds.map((id, idx) => prisma.propertyImage.update({ where: { id }, data: { order: idx } })),
      );
      const images = await prisma.propertyImage.findMany({ where: { propertyId: property.id }, orderBy: { order: 'asc' } });
      res.json({ images: images.map((i) => ({ id: i.id, url: i.url, order: i.order })) });
    } catch (err) {
      next(err);
    }
  },
);

/** DELETE /properties/:id/images/:imageId */
propertiesRouter.delete('/:id/images/:imageId', authenticate, async (req, res, next) => {
  try {
    const property = await mustOwn(req, req.params.id);
    const image = await prisma.propertyImage.findFirst({ where: { id: req.params.imageId, propertyId: property.id } });
    if (!image) throw ApiError.notFound('Image not found');
    await prisma.propertyImage.delete({ where: { id: image.id } });
    await deleteStoredFile(image.url);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

/** POST /properties/:id/panoramas — upload a 360 equirectangular image */
propertiesRouter.post('/:id/panoramas', authenticate, requireOwnProperty, panoramaUpload.single('file'), async (req, res, next) => {
  try {
    await validateUploadedImages(req);
    const property = await mustOwn(req, req.params.id);
    const file = req.file;
    if (!file) throw ApiError.validation('No file uploaded (field: file)');
    if ((await prisma.panorama.count({ where: { propertyId: property.id } })) >= MAX_PANORAMAS_PER_PROPERTY) {
      // Nothing was persisted yet (uploads are buffered in memory until
      // stored), so an over-limit request leaves nothing behind.
      throw ApiError.validation(`A listing can have at most ${MAX_PANORAMAS_PER_PROPERTY} panoramas`);
    }
    let width = 0;
    let height = 0;
    try {
      const dim = imageSize(file.buffer);
      width = dim.width ?? 0;
      height = dim.height ?? 0;
    } catch {
      throw ApiError.validation('Could not read image dimensions');
    }
    if (!width || !height || width / height < 1.9) {
      throw ApiError.validation('Panorama must be equirectangular with at least a 2:1 aspect ratio', {
        file: [`got ${width}x${height}`],
      });
    }
    const panorama = await prisma.panorama.create({
      data: { propertyId: property.id, url: await storeUploadedFile(file), width, height },
    });
    res.status(201).json({ panorama: serializePanorama(panorama) });
  } catch (err) {
    next(err);
  }
});

/** GET /properties/:id/reviews — public, and names the caller's own review when signed in.
 *  The page of reviews cannot answer "did I already review this home?": a reader whose review
 *  has been pushed past the first page was offered the review form again, and posting it failed
 *  with a conflict. The caller's own review (and the page it sits on) now comes with the list. */
propertiesRouter.get('/:id/reviews', optionalAuth, async (req, res, next) => {
  try {
    const property = await prisma.property.findUnique({ where: { id: req.params.id } });
    if (!property || property.status !== 'APPROVED') throw ApiError.notFound('Property not found');
    const { page, limit, skip } = pageParams(req);
    const reviewer = req.user?.id;
    const [total, rows, mine] = await Promise.all([
      prisma.review.count({ where: { propertyId: property.id } }),
      prisma.review.findMany({
        where: { propertyId: property.id },
        include: { user: { include: { _count: { select: { properties: { where: { status: 'APPROVED' } } } } } } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
      }),
      reviewer
        ? prisma.review.findUnique({
            where: { userId_propertyId: { userId: reviewer, propertyId: property.id } },
            include: { user: { include: { _count: { select: { properties: { where: { status: 'APPROVED' } } } } } } },
          })
        : null,
    ]);
    // The list is newest first (then by id), so the reviews before the caller's are the ones ranked
    // ahead of it. Counting them gives the page the caller's review is on.
    let minePage: number | null = null;
    if (mine) {
      const newer = await prisma.review.count({
        where: {
          propertyId: property.id,
          OR: [{ createdAt: { gt: mine.createdAt } }, { createdAt: mine.createdAt, id: { gt: mine.id } }],
        },
      });
      minePage = Math.floor(newer / limit) + 1;
    }
    res.json({ ...paginated(rows.map(serializeReview), total, { page, limit }), averageRating: property.ratingAvg, mine: mine ? serializeReview(mine) : null, minePage });
  } catch (err) {
    next(err);
  }
});
