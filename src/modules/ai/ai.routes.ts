import { Router } from 'express';
import { prisma } from '../../lib/prisma';
import { authenticate, requireRole } from '../../middleware/auth';
import { serializeCard } from '../../lib/serialize';
import { ApiError } from '../../lib/errors';
import { matchCity } from '../../lib/cities';

/**
 * Preview AI features: honest, deterministic heuristics behind a stable API
 * contract. Each one is replaceable by a real model without changing the
 * response shape. They never claim to be trained models.
 */
export const aiRouter = Router();

const TYPE_WORDS: Record<string, string> = {
  apartment: 'APARTMENT', شقة: 'APARTMENT', شقه: 'APARTMENT',
  villa: 'VILLA', فيلا: 'VILLA',
  studio: 'STUDIO', ستوديو: 'STUDIO',
  duplex: 'DUPLEX', دوبلكس: 'DUPLEX',
  penthouse: 'PENTHOUSE', بنتهاوس: 'PENTHOUSE',
  office: 'OFFICE', مكتب: 'OFFICE',
  land: 'LAND', أرض: 'LAND', ارض: 'LAND',
  commercial: 'COMMERCIAL', تجاري: 'COMMERCIAL',
};

const AR_DIGITS: Record<string, string> = {
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4', '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
};

/** Parse a natural-language query into structured filters (rule-based preview). */
export function parseSearchIntent(q: string): Record<string, unknown> {
  const lower = q.toLowerCase().replace(/[٠-٩]/g, (d) => AR_DIGITS[d]);
  const filters: Record<string, unknown> = {};

  for (const [word, type] of Object.entries(TYPE_WORDS)) {
    if (lower.includes(word)) { filters.type = type; break; }
  }
  const city = matchCity(lower);
  if (city) filters.city = city;
  if (/\brent|إيجار|ايجار|للإيجار|للايجار\b/.test(lower)) filters.purpose = 'RENT';
  if (/\bsale|buy|شراء|بيع|للبيع\b/.test(lower)) filters.purpose = 'SALE';

  const roomsMatch = lower.match(/(\d+)\s*(?:br|bed|bedroom|غرف|غرفة)/);
  if (roomsMatch) filters.rooms = Number(roomsMatch[1]);

  const under = lower.match(/(?:under|below|أقل من|اقل من|تحت|max)\s*([\d.,]+)\s*(m|k|million|مليون|ألف|الف)?/);
  if (under) {
    // commas are thousands separators; a dot is a decimal point ("2.5m" = 2,500,000)
    let n = Number(under[1].replace(/,/g, ''));
    const unit = under[2];
    if (unit && ['m', 'million', 'مليون'].includes(unit)) n *= 1_000_000;
    if (unit && ['k', 'ألف', 'الف'].includes(unit)) n *= 1_000;
    filters.maxPrice = n;
  }
  if (/furnished|مفروشة|مفروش/.test(lower)) filters.furnished = true;
  return filters;
}

aiRouter.get('/search', async (req, res, next) => {
  try {
    const q = String(req.query.q ?? '').trim();
    if (q.length < 3) throw ApiError.validation('q must be at least 3 characters');
    const filters = parseSearchIntent(q);
    const where: Record<string, unknown> = { status: 'APPROVED' };
    if (filters.type) where.type = filters.type;
    if (filters.purpose) where.purpose = filters.purpose;
    // Same reading as the main search: "3 rooms" means 3 or more, not exactly 3.
    if (filters.rooms) where.rooms = { gte: filters.rooms };
    if (filters.furnished) where.furnished = true;
    if (filters.maxPrice) where.price = { lte: filters.maxPrice };
    if (filters.city) where.city = { contains: filters.city, mode: 'insensitive' };
    const rows = await prisma.property.findMany({
      where: where as never,
      include: {
        images: { orderBy: { order: 'asc' }, take: 1 },
        tour: { select: { id: true } },
        _count: { select: { favorites: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    const total = await prisma.property.count({ where: where as never });
    res.json({
      data: rows.map(serializeCard),
      pagination: { page: 1, limit: 20, total, totalPages: Math.max(1, Math.ceil(total / 20)) },
      parsed: { q, filters },
    });
  } catch (err) {
    next(err);
  }
});

const ROOM_KEYWORDS: Array<[RegExp, { ar: string; en: string }]> = [
  [/living|reception|معيشة|ريسبشن/i, { ar: 'غرفة المعيشة', en: 'Living Room' }],
  [/bed|نوم/i, { ar: 'غرفة النوم', en: 'Bedroom' }],
  [/kitchen|مطبخ/i, { ar: 'المطبخ', en: 'Kitchen' }],
  [/bath|حمام/i, { ar: 'الحمام', en: 'Bathroom' }],
  [/balcony|terrace|بلكونة|تراس/i, { ar: 'البلكونة', en: 'Balcony' }],
];

aiRouter.get('/room-recognition/:panoramaId', authenticate, async (req, res, next) => {
  try {
    const panorama = await prisma.panorama.findUnique({
      where: { id: req.params.panoramaId },
      include: { property: { select: { ownerId: true } } },
    });
    if (!panorama) throw ApiError.notFound('Panorama not found');
    if (req.user!.role !== 'ADMIN' && panorama.property.ownerId !== req.user!.id) throw ApiError.forbidden();
    // The stored file is always /uploads/<random-uuid>.png, so matching room
    // words against the URL could never hit anything and the endpoint always
    // answered "Living Room" at 0.4. The one real signal is the room name the
    // owner typed when the panorama was placed in a tour scene — match
    // against that first. No signal at all means an honest "unknown"
    // (name: null, confidence 0) instead of a confident-sounding guess.
    const scenes = await prisma.tourScene.findMany({
      where: { panoramaId: panorama.id },
      select: { nameAr: true, nameEn: true },
    });
    const labels = scenes.map((s) => `${s.nameAr} ${s.nameEn}`).join(' ');
    let suggestion: { name: { ar: string; en: string } | null; confidence: number } = { name: null, confidence: 0 };
    for (const [re, name] of ROOM_KEYWORDS) {
      if (re.test(labels)) { suggestion = { name, confidence: 0.8 }; break; }
    }
    if (!suggestion.name) {
      for (const [re, name] of ROOM_KEYWORDS) {
        if (re.test(panorama.url)) { suggestion = { name, confidence: 0.65 }; break; }
      }
    }
    res.json({ suggestion });
  } catch (err) {
    next(err);
  }
});

const AMENITY_KEYWORDS: Record<string, RegExp> = {
  parking: /parking|جراج|موقف/i,
  elevator: /elevator|lift|أسانسير|اسانسير|مصعد/i,
  pool: /pool|حمام سباحة|بيسين/i,
  garden: /garden|حديقة/i,
  security: /security|أمن|امن|حراسة/i,
  'air-conditioning': /a\/c|ac|air condition|تكييف/i,
  balcony: /balcony|بلكونة|شرفة/i,
  'sea-view': /sea view|فيو بحر|إطلالة بحرية|اطلالة بحرية/i,
};

aiRouter.post('/properties/:id/tags', authenticate, requireRole('OWNER', 'ADMIN'), async (req, res, next) => {
  try {
    const property = await prisma.property.findUnique({ where: { id: req.params.id } });
    if (!property) throw ApiError.notFound('Property not found');
    if (req.user!.role !== 'ADMIN' && property.ownerId !== req.user!.id) throw ApiError.forbidden();
    const text = `${property.titleAr} ${property.titleEn} ${property.descriptionAr} ${property.descriptionEn}`;
    const existing = new Set(property.amenities);
    const tags = Object.entries(AMENITY_KEYWORDS)
      .filter(([key, re]) => !existing.has(key) && re.test(text))
      .map(([key]) => key);
    res.json({ tags });
  } catch (err) {
    next(err);
  }
});

aiRouter.get('/properties/:id/quality-flags', authenticate, async (req, res, next) => {
  try {
    const property = await prisma.property.findUnique({
      where: { id: req.params.id },
      include: { _count: { select: { images: true } }, tour: { select: { id: true } } },
    });
    if (!property) throw ApiError.notFound('Property not found');
    if (req.user!.role !== 'ADMIN' && property.ownerId !== req.user!.id) throw ApiError.forbidden();

    const flags: Array<{ code: string; severity: 'info' | 'warning' | 'critical'; message: { ar: string; en: string } }> = [];
    let score = 100;

    if (property._count.images === 0) {
      flags.push({ code: 'MISSING_PHOTOS', severity: 'critical', message: { ar: 'لا توجد صور للإعلان', en: 'Listing has no photos' } });
      score -= 35;
    } else if (property._count.images < 4) {
      flags.push({ code: 'FEW_PHOTOS', severity: 'warning', message: { ar: 'أقل من 4 صور', en: 'Fewer than 4 photos' } });
      score -= 15;
    }
    const descLen = property.descriptionAr.length + property.descriptionEn.length;
    if (descLen < 120) {
      flags.push({ code: 'THIN_DESCRIPTION', severity: 'warning', message: { ar: 'الوصف قصير جداً', en: 'Description is too short' } });
      score -= 15;
    }
    if (!property.tour) {
      flags.push({ code: 'NO_TOUR', severity: 'info', message: { ar: 'لا توجد جولة افتراضية', en: 'No virtual tour' } });
      score -= 10;
    }
    if (property.lat == null || property.lng == null) {
      flags.push({ code: 'MISSING_LOCATION', severity: 'warning', message: { ar: 'الموقع غير محدد على الخريطة', en: 'Location is not pinned on the map' } });
      score -= 15;
    }
    if (property.amenities.length === 0) {
      flags.push({ code: 'MISSING_AMENITIES', severity: 'info', message: { ar: 'لم تُذكر مميزات', en: 'No amenities listed' } });
      score -= 10;
    }
    // The area-average comparison uses city/type/purpose only — it never
    // needed coordinates, so gating it on lat hid the flag from every
    // listing without a pinned location.
    {
      const peers = await prisma.property.aggregate({
        where: { status: 'APPROVED', city: property.city, type: property.type, purpose: property.purpose, id: { not: property.id } },
        _avg: { price: true },
      });
      const avg = Number(peers._avg.price ?? 0);
      if (avg > 0) {
        const ratio = Number(property.price) / avg;
        if (ratio > 2 || ratio < 0.4) {
          flags.push({
            code: 'PRICE_OUTLIER', severity: 'warning',
            message: { ar: 'السعر بعيد عن متوسط المنطقة', en: 'Price is far from the area average' },
          });
          score -= 10;
        }
      }
    }
    res.json({ score: Math.max(0, score), flags });
  } catch (err) {
    next(err);
  }
});
