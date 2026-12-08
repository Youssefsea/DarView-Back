import type {
  Property, PropertyImage, User, Review, TourScene, Hotspot, Panorama, Notification, Prisma,
} from '@prisma/client';

export function serializeUser(u: User) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    phone: u.phone,
    whatsapp: u.whatsapp,
    bio: u.bio,
    avatarUrl: u.avatarUrl,
    role: u.role,
    banned: u.banned,
    emailVerified: u.emailVerified,
    createdAt: u.createdAt.toISOString(),
  };
}

export function serializePublicUser(u: User & { _count?: { properties?: number } }) {
  return {
    id: u.id,
    name: u.name,
    avatarUrl: u.avatarUrl,
    bio: u.bio,
    listingsCount: u._count?.properties ?? 0,
    memberSince: u.createdAt.toISOString(),
  };
}

type PropertyWithRelations = Property & {
  images?: PropertyImage[];
  panoramas?: Panorama[];
  owner?: User;
  tour?: { id: string } | null;
  _count?: { favorites?: number; reviews?: number };
};

export function serializeCard(p: PropertyWithRelations) {
  const images = (p.images ?? []).slice().sort((a, b) => a.order - b.order);
  return {
    id: p.id,
    title: { ar: p.titleAr, en: p.titleEn },
    price: Number(p.price),
    currency: p.currency,
    type: p.type,
    purpose: p.purpose,
    area: p.area,
    rooms: p.rooms,
    bathrooms: p.bathrooms,
    city: p.city,
    district: p.district,
    coverImageUrl: images[0]?.url ?? null,
    status: p.status,
    hasTour: Boolean(p.tour),
    ratingAvg: p.ratingAvg,
    ratingCount: p.ratingCount,
    viewCount: p.viewCount,
    favoriteCount: p._count?.favorites ?? 0,
    lat: p.lat,
    lng: p.lng,
    // A rejected listing told its owner it was rejected and nothing else: the reason an admin typed
    // lives on the row, and the owner's dashboard is where they look. Carry it with the card.
    rejectionReason: p.rejectionReason ?? null,
    createdAt: p.createdAt.toISOString(),
  };
}

export function serializeProperty(p: PropertyWithRelations & { owner: User }) {
  return {
    ...serializeCard(p),
    description: { ar: p.descriptionAr, en: p.descriptionEn },
    address: p.address,
    floor: p.floor,
    furnished: p.furnished,
    amenities: p.amenities,
    images: (p.images ?? [])
      .slice()
      .sort((a, b) => a.order - b.order)
      .map((i) => ({ id: i.id, url: i.url, order: i.order })),
    panoramas: (p.panoramas ?? []).map(serializePanorama),
    owner: serializePublicUser(p.owner),
    rejectionReason: p.rejectionReason,
    updatedAt: p.updatedAt.toISOString(),
  };
}

export function serializePanorama(p: Panorama) {
  return { id: p.id, url: p.url, width: p.width, height: p.height, createdAt: p.createdAt.toISOString() };
}

export function serializeScene(s: TourScene & { hotspots: Hotspot[] }, panoramaUrl: string) {
  return {
    id: s.id,
    name: { ar: s.nameAr, en: s.nameEn },
    order: s.order,
    panoramaId: s.panoramaId,
    panoramaUrl,
    initialYaw: s.initialYaw,
    initialPitch: s.initialPitch,
    hotspots: s.hotspots.map(serializeHotspot),
  };
}

export function serializeHotspot(h: Hotspot) {
  return {
    id: h.id,
    yaw: h.yaw,
    pitch: h.pitch,
    label: { ar: h.labelAr ?? '', en: h.labelEn ?? '' },
    targetSceneId: h.targetSceneId,
  };
}

export function serializeReview(r: Review & { user: User }) {
  return {
    id: r.id,
    rating: r.rating,
    comment: r.comment,
    author: serializePublicUser(r.user),
    createdAt: r.createdAt.toISOString(),
  };
}

export function serializeNotification(n: Notification) {
  return {
    id: n.id,
    type: n.type,
    title: { ar: n.titleAr, en: n.titleEn },
    body: { ar: n.bodyAr, en: n.bodyEn },
    data: n.data,
    readAt: n.readAt?.toISOString() ?? null,
    createdAt: n.createdAt.toISOString(),
  };
}

export type PropertyWhere = Prisma.PropertyWhereInput;
