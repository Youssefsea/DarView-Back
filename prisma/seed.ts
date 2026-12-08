/**
 * Seed: admin, owners, a buyer, approved + pending listings with real
 * generated images/panoramas, a virtual tour with hotspots, reviews,
 * favorites and notifications. Idempotent: safe to re-run.
 */
import { PrismaClient } from '@prisma/client';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { hashPassword } from '../src/lib/password';
import { makePng } from '../src/lib/png';
import { syncPropertyRating } from '../src/modules/reviews/reviews.routes';

const prisma = new PrismaClient();
const UPLOAD_DIR = path.resolve(process.cwd(), process.env.UPLOAD_DIR ?? 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

function seedImage(width: number, height: number, rgb: [number, number, number]): string {
  const name = `seed-${crypto.randomUUID()}.png`;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), makePng(width, height, rgb));
  return `/uploads/${name}`;
}

const COLORS: Array<[number, number, number]> = [
  [88, 101, 242], [87, 171, 90], [240, 138, 93], [254, 231, 92], [237, 66, 69], [155, 89, 182],
];

async function main() {
  const adminEmail = process.env.SEED_ADMIN_EMAIL ?? 'admin@darview.local';
  const adminPassword = process.env.SEED_ADMIN_PASSWORD ?? 'Admin1234';

  const admin = await prisma.user.upsert({
    where: { email: adminEmail },
    update: {},
    create: {
      name: 'DarView Admin', email: adminEmail, phone: '+201000000001',
      role: 'ADMIN', passwordHash: await hashPassword(adminPassword),
    },
  });
  const owner = await prisma.user.upsert({
    where: { email: 'owner@darview.local' },
    update: {},
    create: {
      name: 'Karim Mostafa', email: 'owner@darview.local', phone: '+201001234567',
      whatsapp: '+201001234567', role: 'OWNER',
      bio: 'Cairo-based property owner', passwordHash: await hashPassword('Owner1234'),
    },
  });
  const owner2 = await prisma.user.upsert({
    where: { email: 'owner2@darview.local' },
    update: {},
    create: {
      name: 'Mona Adel', email: 'owner2@darview.local', phone: '+201112345678',
      whatsapp: '+201112345678', role: 'OWNER', passwordHash: await hashPassword('Owner1234'),
    },
  });
  await prisma.user.upsert({
    where: { email: 'buyer@darview.local' },
    update: {},
    create: {
      name: 'Omar Hany', email: 'buyer@darview.local', phone: '+201223456789',
      role: 'BUYER', passwordHash: await hashPassword('Buyer1234'),
    },
  });

  const existing = await prisma.property.count();
  if (existing > 0) {
    console.log(`Seed: ${existing} properties already exist, skipping listing seed (users ensured).`);
    return;
  }

  const listings = [
    {
      ownerId: owner.id, status: 'APPROVED' as const,
      titleAr: 'شقة فاخرة في التجمع الخامس', titleEn: 'Luxury apartment in New Cairo',
      descriptionAr: 'شقة 180 متر في كمبوند راقٍ، تشطيب سوبر لوكس، قريبة من الجامعة الأمريكية. أمن 24 ساعة وجراج خاص.',
      descriptionEn: '180 sqm apartment in a premium compound, super lux finishing, near AUC. 24/7 security and private parking.',
      type: 'APARTMENT' as const, purpose: 'SALE' as const, price: 4_500_000, area: 180, rooms: 3, bathrooms: 2, floor: 4,
      furnished: true, amenities: ['parking', 'elevator', 'security', 'air-conditioning'],
      city: 'New Cairo', district: 'Fifth Settlement', address: 'Compound Palm Hills, 90 Street', lat: 30.0201, lng: 31.4376,
    },
    {
      ownerId: owner.id, status: 'APPROVED' as const,
      titleAr: 'فيلا مستقلة في الشيخ زايد', titleEn: 'Standalone villa in Sheikh Zayed',
      descriptionAr: 'فيلا 400 متر بحديقة خاصة وحمام سباحة في كمبوند متكامل الخدمات.',
      descriptionEn: '400 sqm standalone villa with private garden and pool in a full-service compound.',
      type: 'VILLA' as const, purpose: 'SALE' as const, price: 18_000_000, area: 400, rooms: 5, bathrooms: 4, floor: 0,
      furnished: false, amenities: ['pool', 'garden', 'parking', 'security'],
      city: 'Sheikh Zayed', district: 'Beverly Hills', address: 'Beverly Hills Compound', lat: 30.0444, lng: 30.9757,
    },
    {
      ownerId: owner.id, status: 'PENDING' as const,
      titleAr: 'ستوديو للإيجار في مدينة نصر', titleEn: 'Studio for rent in Nasr City',
      descriptionAr: 'ستوديو مفروش بالكامل، قريب من المترو.',
      descriptionEn: 'Fully furnished studio close to the metro.',
      type: 'STUDIO' as const, purpose: 'RENT' as const, price: 9000, area: 45, rooms: 1, bathrooms: 1, floor: 2,
      furnished: true, amenities: ['elevator', 'air-conditioning'],
      city: 'Cairo', district: 'Nasr City', address: 'Abbas El Akkad St.', lat: 30.0511, lng: 31.3467,
    },
    {
      ownerId: owner2.id, status: 'APPROVED' as const,
      titleAr: 'دوبلكس بإطلالة بحرية في الإسكندرية', titleEn: 'Sea-view duplex in Alexandria',
      descriptionAr: 'دوبلكس 250 متر على البحر مباشرة، فيو مفتوح.',
      descriptionEn: '250 sqm duplex directly on the sea with an open view.',
      type: 'DUPLEX' as const, purpose: 'SALE' as const, price: 7_200_000, area: 250, rooms: 4, bathrooms: 3, floor: 8,
      furnished: true, amenities: ['sea-view', 'elevator', 'parking'],
      city: 'Alexandria', district: 'Stanley', address: 'Stanley Bay', lat: 31.2156, lng: 29.9553,
    },
    {
      ownerId: owner2.id, status: 'APPROVED' as const,
      titleAr: 'شقة للإيجار في أكتوبر', titleEn: 'Apartment for rent in 6th of October',
      descriptionAr: 'شقة 140 متر مفروشة، قريبة من مول العرب.',
      descriptionEn: '140 sqm furnished apartment near Mall of Arabia.',
      type: 'APARTMENT' as const, purpose: 'RENT' as const, price: 15000, area: 140, rooms: 2, bathrooms: 2, floor: 3,
      furnished: true, amenities: ['parking', 'security', 'air-conditioning'],
      city: '6th of October', district: '12th District', address: 'Near Mall of Arabia', lat: 29.9727, lng: 30.9445,
    },
  ];

  for (const [i, l] of listings.entries()) {
    const images = [0, 1, 2].map((j) => ({
      url: seedImage(1280, 720, COLORS[(i + j) % COLORS.length]),
      order: j,
    }));
    const property = await prisma.property.create({
      data: {
        ...l,
        images: { create: images },
        panoramas: i === 0 ? { create: [{ url: seedImage(2048, 1024, COLORS[3]), width: 2048, height: 1024 }, { url: seedImage(2048, 1024, COLORS[4]), width: 2048, height: 1024 }] } : undefined,
      },
      include: { panoramas: true },
    });
    if (i === 0) {
      // virtual tour: living room <-> bedroom
      const tour = await prisma.tour.create({ data: { propertyId: property.id } });
      const living = await prisma.tourScene.create({
        data: { tourId: tour.id, nameAr: 'غرفة المعيشة', nameEn: 'Living Room', panoramaId: property.panoramas[0].id, order: 0, initialYaw: 0, initialPitch: 0 },
      });
      const bedroom = await prisma.tourScene.create({
        data: { tourId: tour.id, nameAr: 'غرفة النوم', nameEn: 'Bedroom', panoramaId: property.panoramas[1].id, order: 1 },
      });
      await prisma.hotspot.create({
        data: { sceneId: living.id, yaw: 1.2, pitch: -0.1, labelAr: 'إلى غرفة النوم', labelEn: 'To bedroom', targetSceneId: bedroom.id },
      });
      await prisma.hotspot.create({
        data: { sceneId: bedroom.id, yaw: -1.8, pitch: 0.05, labelAr: 'إلى المعيشة', labelEn: 'To living room', targetSceneId: living.id },
      });
    }
  }

  const buyer = await prisma.user.findUnique({ where: { email: 'buyer@darview.local' } });
  const first = await prisma.property.findFirst({ where: { status: 'APPROVED' }, orderBy: { price: 'asc' } });
  if (buyer && first) {
    await prisma.review.create({
      data: { userId: buyer.id, propertyId: first.id, rating: 5, comment: 'Great finishing and location.' },
    });
    await syncPropertyRating(first.id);
    await prisma.favorite.create({ data: { userId: buyer.id, propertyId: first.id } });
    await prisma.notification.create({
      data: {
        userId: first.ownerId, type: 'NEW_REVIEW',
        titleAr: 'تقييم جديد على إعلانك', titleEn: 'New review on your listing',
        bodyAr: `حصل "${first.titleAr}" على تقييم 5/5.`,
        bodyEn: `"${first.titleEn}" received a 5/5 review.`,
        data: { propertyId: first.id },
      },
    });
  }

  console.log(`Seed done. Admin: ${admin.email} / ${adminPassword}`);
  console.log('Owner: owner@darview.local / Owner1234  |  Buyer: buyer@darview.local / Buyer1234');
}

main().finally(() => prisma.$disconnect());
