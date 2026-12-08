import fs from 'fs';
import path from 'path';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

// env is set by tests/setup.ts (globalSetup) before modules load
import { createApp } from '../src/app';
import { prisma } from '../src/lib/prisma';
import { makePng } from '../src/lib/png';
import { runRetentionCleanup } from '../src/lib/maintenance';

let app: Express;

const OWNER = { name: 'Test Owner', email: 'owner@test.dev', phone: '+201000000001', password: 'Passw0rd1', role: 'OWNER' };
const BUYER = { name: 'Test Buyer', email: 'buyer@test.dev', phone: '+201000000002', password: 'Passw0rd1', role: 'BUYER' };
const ADMIN = { name: 'Admin', email: 'admin@test.dev', phone: '+201000000003', password: 'Passw0rd1', role: 'BUYER' };

async function register(user: typeof OWNER) {
  const res = await request(app).post('/api/v1/auth/register').send(user);
  expect(res.status).toBe(201);
  return { token: res.body.accessToken as string, user: res.body.user, cookies: res.headers['set-cookie'] };
}

async function makeAdmin(email: string) {
  await prisma.user.update({ where: { email }, data: { role: 'ADMIN' } });
}

const LISTING = {
  title: { ar: 'شقة اختبار', en: 'Test Apartment' },
  description: { ar: 'وصف عربي للاختبار يكفي للحد الأدنى', en: 'An English description long enough for tests' },
  type: 'APARTMENT', purpose: 'SALE', price: 1_000_000, area: 120, rooms: 2, bathrooms: 1,
  city: 'Cairo', address: '1 Test Street', lat: 30.04, lng: 31.23, amenities: ['parking'],
};

async function approvedListing(ownerToken: string, adminToken: string) {
  const created = await request(app)
    .post('/api/v1/properties').set('Authorization', `Bearer ${ownerToken}`).send(LISTING);
  expect(created.status).toBe(201);
  const id = created.body.property.id as string;
  await request(app)
    .post(`/api/v1/properties/${id}/images`).set('Authorization', `Bearer ${ownerToken}`)
    .attach('files', makePng(64, 32, [10, 20, 30]), { filename: 'a.png', contentType: 'image/png' });
  const submitted = await request(app)
    .post(`/api/v1/properties/${id}/submit`).set('Authorization', `Bearer ${ownerToken}`);
  expect(submitted.status).toBe(200);
  const approved = await request(app)
    .post(`/api/v1/admin/properties/${id}/approve`).set('Authorization', `Bearer ${adminToken}`);
  expect(approved.status).toBe(200);
  return id;
}

beforeAll(async () => {
  app = createApp();
});

beforeEach(async () => {
  await prisma.hotspot.deleteMany();
  await prisma.tourScene.deleteMany();
  await prisma.tour.deleteMany();
  await prisma.propertyImage.deleteMany();
  await prisma.panorama.deleteMany();
  await prisma.propertyView.deleteMany();
  await prisma.contactEvent.deleteMany();
  await prisma.favorite.deleteMany();
  await prisma.review.deleteMany();
  await prisma.notification.deleteMany();
  await prisma.comparison.deleteMany();
  await prisma.refreshToken.deleteMany();
  await prisma.passwordResetToken.deleteMany();
  await prisma.property.deleteMany();
  await prisma.user.deleteMany();
});

describe('phone format', () => {
  // A local number cannot be dialled from a wa.me link and the profile form refuses to save one, so
  // the API refuses it too instead of creating an account that can never save its own profile.
  it('refuses a local phone number at registration', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ ...BUYER, email: 'local@test.dev', phone: '01012345678' });
    expect(res.status).toBe(422);
  });

  it('refuses a local phone or WhatsApp number on the profile', async () => {
    const u = await register({ ...BUYER, email: 'intl@test.dev', phone: '+201000000077' });
    const phone = await request(app).patch('/api/v1/users/me').set('Authorization', `Bearer ${u.token}`).send({ phone: '01012345678' });
    expect(phone.status).toBe(422);
    const wa = await request(app).patch('/api/v1/users/me').set('Authorization', `Bearer ${u.token}`).send({ whatsapp: '01012345678' });
    expect(wa.status).toBe(422);
  });
});

describe('auth', () => {
  it('health checks db', async () => {
    const res = await request(app).get('/api/v1/health');
    expect(res.status).toBe(200);
    expect(res.body.db).toBe('up');
  });

  it('registers, returns the contract shape and sets a refresh cookie', async () => {
    const { user, cookies } = await register(OWNER);
    expect(user.role).toBe('OWNER');
    expect(user.email).toBe('owner@test.dev');
    expect(String(cookies)).toContain('darview_rt=');
    expect(String(cookies)).toContain('HttpOnly');
  });

  it('rejects duplicate email with the contract error envelope', async () => {
    await register(OWNER);
    const res = await request(app).post('/api/v1/auth/register').send(OWNER);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
  });

  it('validates weak passwords with field details', async () => {
    const res = await request(app).post('/api/v1/auth/register').send({ ...OWNER, password: 'short' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details.password.length).toBeGreaterThan(0);
  });

  it('logs in, rotates the refresh token and revokes the old one', async () => {
    await register(BUYER);
    const login = await request(app).post('/api/v1/auth/login').send({ email: BUYER.email, password: BUYER.password });
    expect(login.status).toBe(200);
    const cookie = (login.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('darview_rt='))!;
    const refresh1 = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie);
    expect(refresh1.status).toBe(200);
    expect(refresh1.body.accessToken).toBeTruthy();
    // old cookie must now be rejected
    const refresh2 = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie);
    expect(refresh2.status).toBe(401);
    expect(refresh2.body.error.code).toBe('UNAUTHORIZED');
  });

  it('revokes the whole session family on refresh-token reuse', async () => {
    await register(BUYER);
    const login = await request(app).post('/api/v1/auth/login').send({ email: BUYER.email, password: BUYER.password });
    const cookie1 = (login.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('darview_rt='))!;
    // rotate once: cookie1 is revoked, cookie2 is the live token
    const refresh1 = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie1);
    expect(refresh1.status).toBe(200);
    const cookie2 = (refresh1.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('darview_rt='))!;
    // attacker replays the stolen cookie1: rejected AND the live family is killed
    const reuse = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie1);
    expect(reuse.status).toBe(401);
    const after = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie2);
    expect(after.status).toBe(401);
  });

  it('rejects wrong credentials as UNAUTHORIZED', async () => {
    await register(BUYER);
    const res = await request(app).post('/api/v1/auth/login').send({ email: BUYER.email, password: 'nope1234' });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });
});

describe('upload security', () => {
  it('rejects a non-image mimetype with 415, not 500', async () => {
    const owner = await register(OWNER);
    const res = await request(app)
      .post('/api/v1/uploads?kind=avatar').set('Authorization', `Bearer ${owner.token}`)
      .attach('file', Buffer.from('plain text'), { filename: 'x.txt', contentType: 'text/plain' });
    expect(res.status).toBe(415);
    expect(res.body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  it('rejects spoofed content: image mimetype but non-image bytes', async () => {
    const owner = await register(OWNER);
    const res = await request(app)
      .post('/api/v1/uploads?kind=avatar').set('Authorization', `Bearer ${owner.token}`)
      .attach('file', Buffer.from('definitely not a png'), { filename: 'evil.png', contentType: 'image/png' });
    expect(res.status).toBe(415);
    expect(res.body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  it('accepts a real PNG and serves it back with its bytes intact', async () => {
    const owner = await register(OWNER);
    const png = makePng(32, 24, [7, 8, 9]);
    const res = await request(app)
      .post('/api/v1/uploads?kind=avatar').set('Authorization', `Bearer ${owner.token}`)
      .attach('file', png, { filename: 'a.png', contentType: 'image/png' });
    expect(res.status).toBe(201);
    expect(res.body.url).toMatch(/^\/uploads\/.+\.png$/);
    const served = await request(app).get(res.body.url);
    expect(served.status).toBe(200);
    expect(Buffer.compare(served.body as Buffer, png)).toBe(0);
  });
});

describe('password reset', () => {
  it('answers 200 for an unknown email without leaking anything', async () => {
    const res = await request(app).post('/api/v1/auth/forgot-password').send({ email: 'nobody@test.dev' });
    expect(res.status).toBe(200);
    expect(res.body.resetToken).toBeUndefined();
  });

  it('issues a one-time token and resets the password', async () => {
    await register(BUYER);
    const forgot = await request(app).post('/api/v1/auth/forgot-password').send({ email: BUYER.email });
    expect(forgot.status).toBe(200);
    const token = forgot.body.resetToken as string;
    expect(typeof token).toBe('string');
    const reset = await request(app).post('/api/v1/auth/reset-password').send({ token, password: 'Newpass9' });
    expect(reset.status).toBe(200);
    // new password works, old one does not
    const loginNew = await request(app).post('/api/v1/auth/login').send({ email: BUYER.email, password: 'Newpass9' });
    expect(loginNew.status).toBe(200);
    const loginOld = await request(app).post('/api/v1/auth/login').send({ email: BUYER.email, password: BUYER.password });
    expect(loginOld.status).toBe(401);
    // the token is single-use
    const reuse = await request(app).post('/api/v1/auth/reset-password').send({ token, password: 'Otherpass9' });
    expect(reuse.status).toBe(422);
  });

  it('rejects an unknown token and a weak password', async () => {
    const bad = await request(app).post('/api/v1/auth/reset-password').send({ token: 'nope', password: 'Newpass9' });
    expect(bad.status).toBe(422);
    await register(BUYER);
    const forgot = await request(app).post('/api/v1/auth/forgot-password').send({ email: BUYER.email });
    const weak = await request(app).post('/api/v1/auth/reset-password').send({ token: forgot.body.resetToken, password: 'short' });
    expect(weak.status).toBe(422);
  });
});

describe('upload caps', () => {
  it('limits photos per listing to 40 and removes rejected files from disk', async () => {
    const owner = await register(OWNER);
    await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const login = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    const id = await approvedListing(owner.token, login.body.accessToken);
    const auth = { Authorization: `Bearer ${owner.token}` };
    const send = (n: number) => {
      let r = request(app).post(`/api/v1/properties/${id}/images`).set(auth);
      for (let i = 0; i < n; i++) r = r.attach('files', makePng(64, 32, [i, 2, 3]), { filename: `p${i}.png`, contentType: 'image/png' });
      return r;
    };
    const dir = path.resolve(process.cwd(), process.env.UPLOAD_DIR || 'uploads-test');
    for (let i = 0; i < 3; i++) expect((await send(10)).status).toBe(201); // 1 existing + 30 = 31
    const before = fs.existsSync(dir) ? fs.readdirSync(dir).length : -1;
    const over = await send(10); // would be 41
    expect(over.status).toBe(422);
    if (before >= 0) expect(fs.readdirSync(dir).length).toBe(before);
    expect((await send(9)).status).toBe(201); // exactly 40
    expect((await send(1)).status).toBe(422);
  });
});

describe('properties + moderation', () => {
  it('runs the full lifecycle: draft -> hidden -> submit -> pending -> approve -> public', async () => {
    const owner = await register(OWNER);
    const admin = await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const adminLogin = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    const adminToken = adminLogin.body.accessToken;

    const created = await request(app)
      .post('/api/v1/properties').set('Authorization', `Bearer ${owner.token}`).send(LISTING);
    expect(created.status).toBe(201);
    const id = created.body.property.id;
    expect(created.body.property.status).toBe('DRAFT');

    // hidden from the public while DRAFT
    expect((await request(app).get(`/api/v1/properties/${id}`)).status).toBe(404);

    // cannot submit without photos
    const early = await request(app).post(`/api/v1/properties/${id}/submit`).set('Authorization', `Bearer ${owner.token}`);
    expect(early.status).toBe(422);

    // upload a photo, then submit
    const up = await request(app)
      .post(`/api/v1/properties/${id}/images`).set('Authorization', `Bearer ${owner.token}`)
      .attach('files', makePng(64, 32, [1, 2, 3]), { filename: 'p.png', contentType: 'image/png' });
    expect(up.status).toBe(201);
    expect(up.body.images[0].url).toMatch(/^\/uploads\//);
    expect((await request(app).post(`/api/v1/properties/${id}/submit`).set('Authorization', `Bearer ${owner.token}`)).status).toBe(200);

    // buyer cannot moderate
    const buyer = await register(BUYER);
    expect((await request(app).post(`/api/v1/admin/properties/${id}/approve`).set('Authorization', `Bearer ${buyer.token}`)).status).toBe(403);

    // admin approves; owner is notified
    const approved = await request(app).post(`/api/v1/admin/properties/${id}/approve`).set('Authorization', `Bearer ${adminToken}`);
    expect(approved.status).toBe(200);
    expect(approved.body.property.status).toBe('APPROVED');
    const notifs = await request(app).get('/api/v1/notifications').set('Authorization', `Bearer ${owner.token}`);
    expect(notifs.body.data[0].type).toBe('LISTING_APPROVED');

    // public detail, view counted
    const detail = await request(app).get(`/api/v1/properties/${id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.property.viewCount).toBe(1);
    expect(detail.body.property.owner.listingsCount).toBe(1);
  });

  it('dedupes repeat views and never counts the owner', async () => {
    const owner = await register(OWNER);
    const admin = await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const login = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    const id = await approvedListing(owner.token, login.body.accessToken);
    // anonymous double-refresh counts once
    expect((await request(app).get(`/api/v1/properties/${id}`)).body.property.viewCount).toBe(1);
    expect((await request(app).get(`/api/v1/properties/${id}`)).body.property.viewCount).toBe(1);
    // owner viewing their own listing never counts
    const own = await request(app).get(`/api/v1/properties/${id}`).set('Authorization', `Bearer ${owner.token}`);
    expect(own.body.property.viewCount).toBe(1);
    // a different authenticated viewer counts
    const buyer = await register(BUYER);
    const other = await request(app).get(`/api/v1/properties/${id}`).set('Authorization', `Bearer ${buyer.token}`);
    expect(other.body.property.viewCount).toBe(2);
  });

  it('partial patch only changes sent fields', async () => {
    const owner = await register(OWNER);
    const created = await request(app)
      .post('/api/v1/properties').set('Authorization', `Bearer ${owner.token}`).send(LISTING);
    const id = created.body.property.id;
    const patched = await request(app)
      .patch(`/api/v1/properties/${id}`).set('Authorization', `Bearer ${owner.token}`).send({ price: 2_500_000 });
    expect(patched.status).toBe(200);
    expect(patched.body.property.price).toBe(2_500_000);
    expect(patched.body.property.title.en).toBe('Test Apartment');
  });

  it('forbids editing someone elses listing', async () => {
    const owner = await register(OWNER);
    const other = await register({ ...OWNER, email: 'o2@test.dev', phone: '+201000000099' });
    const created = await request(app)
      .post('/api/v1/properties').set('Authorization', `Bearer ${owner.token}`).send(LISTING);
    const res = await request(app)
      .patch(`/api/v1/properties/${created.body.property.id}`)
      .set('Authorization', `Bearer ${other.token}`).send({ price: 5 });
    expect(res.status).toBe(403);
  });

  it('search filters and paginates', async () => {
    const owner = await register(OWNER);
    const admin = await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const login = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    const id1 = await approvedListing(owner.token, login.body.accessToken);
    const res = await request(app).get('/api/v1/properties?purpose=SALE&minPrice=500000&maxPrice=2000000&city=cairo');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].id).toBe(id1);
    expect(res.body.pagination.total).toBe(1);
    const none = await request(app).get('/api/v1/properties?purpose=RENT');
    expect(none.body.data).toHaveLength(0);
  });

  it('owner stats count views and inquiries', async () => {
    const owner = await register(OWNER);
    const admin = await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const login = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    const id = await approvedListing(owner.token, login.body.accessToken);
    await request(app).get(`/api/v1/properties/${id}`);
    await request(app).get(`/api/v1/properties/${id}/contact`);
    const stats = await request(app).get('/api/v1/owner/stats').set('Authorization', `Bearer ${owner.token}`);
    expect(stats.status).toBe(200);
    expect(stats.body.totals.listings).toBe(1);
    expect(stats.body.totals.views).toBe(1); // one public detail view above
    expect(stats.body.totals.inquiries).toBe(1);
    expect(stats.body.viewsByDay).toHaveLength(30);
    expect(stats.body.viewsByDay[29].inquiries).toBe(1);
  });
});

describe('contact', () => {
  it('is public and returns a ready wa.me link', async () => {
    const owner = await register(OWNER);
    const admin = await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const login = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    const id = await approvedListing(owner.token, login.body.accessToken);
    const res = await request(app).get(`/api/v1/properties/${id}/contact`);
    expect(res.status).toBe(200);
    expect(res.body.whatsappUrl).toMatch(/^https:\/\/wa\.me\/201000000001\?text=/);
  });
});

describe('favorites, reviews, compare', () => {
  async function setupApproved() {
    const owner = await register(OWNER);
    const admin = await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const login = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    const buyer = await register(BUYER);
    const id = await approvedListing(owner.token, login.body.accessToken);
    return { owner, buyer, id };
  }

  it('/properties/mine hides archived listings by default and shows them on request', async () => {
    const owner = await register(OWNER);
    const H = { Authorization: `Bearer ${owner.token}` };
    const a = await request(app).post('/api/v1/properties').set(H).send(LISTING);
    const b = await request(app).post('/api/v1/properties').set(H).send(LISTING);
    expect(await request(app).delete(`/api/v1/properties/${b.body.property.id}`).set(H)).toHaveProperty('status', 204);
    const def = await request(app).get('/api/v1/properties/mine').set(H);
    expect(def.body.data.map((p: { id: string }) => p.id)).toEqual([a.body.property.id]);
    expect(def.body.pagination.total).toBe(1);
    const arch = await request(app).get('/api/v1/properties/mine?status=ARCHIVED').set(H);
    expect(arch.body.data.map((p: { id: string }) => p.id)).toEqual([b.body.property.id]);
  });

  it('parallel views from one visitor count once', async () => {
    const { buyer, id } = await setupApproved();
    const res = await Promise.all(Array.from({ length: 7 }, () => request(app).get(`/api/v1/properties/${id}`).set('Authorization', `Bearer ${buyer.token}`)));
    expect(res.every((r) => r.status === 200)).toBe(true);
    const row = await prisma.property.findUnique({ where: { id }, select: { viewCount: true } });
    expect(row!.viewCount).toBe(1);
    expect(await prisma.propertyView.count({ where: { propertyId: id } })).toBe(1);
  });

  it('one owner cannot touch another owner\'s listing, tour or admin tools', async () => {
    const a = await register(OWNER);
    const b = await register({ ...OWNER, email: 'other-owner@test.dev', phone: '+201000000009' });
    const AH = { Authorization: `Bearer ${a.token}` };
    const BH = { Authorization: `Bearer ${b.token}` };
    const created = await request(app).post('/api/v1/properties').set(AH).send(LISTING);
    expect(created.status).toBe(201);
    const id = created.body.property.id as string;
    // A photo so a tour scene can exist for the cross-owner tour checks.
    await request(app).post(`/api/v1/properties/${id}/images`).set(AH)
      .attach('files', makePng(64, 32, [1, 2, 3]), { filename: 'a.png', contentType: 'image/png' });

    const checks: Array<[string, number[]]> = [
      [`GET /properties/${id}`, [404]],
      [`PATCH /properties/${id}`, [403, 404]],
      [`DELETE /properties/${id}`, [403, 404]],
      [`POST /properties/${id}/submit`, [404]],
      [`GET /properties/${id}/tour`, [404]],
    ];
    for (const [label, allowed] of checks) {
      const [method, path] = label.split(' ') as [string, string];
      const req = method === 'GET' ? request(app).get(path) : method === 'PATCH' ? request(app).patch(path) : method === 'DELETE' ? request(app).delete(path) : request(app).post(path);
      const res = await req.set(BH).send({ title: { en: 'hijack', ar: 'hijack' } });
      expect(allowed, `${label} answered ${res.status}`).toContain(res.status);
    }
    // Owner-only surface stays owner-only.
    expect((await request(app).post(`/api/v1/properties/${id}/images`).set(BH).attach('files', makePng(64, 32, [1, 2, 3]), { filename: 'b.png', contentType: 'image/png' })).status).toBe(403);
    expect((await request(app).post(`/api/v1/properties/${id}/tour/scenes`).set(BH).send({ name: { en: 'x', ar: 'x' }, panoramaId: '00000000-0000-0000-0000-000000000000' })).status).toBeGreaterThanOrEqual(403);
    // Admin tools are closed to a plain owner.
    expect((await request(app).post(`/api/v1/admin/properties/${id}/approve`).set(AH)).status).toBe(403);
    expect((await request(app).get('/api/v1/admin/users').set(AH)).status).toBe(403);
    // The other owner's list stays empty and the listing is untouched.
    expect((await request(app).get('/api/v1/properties/mine').set(BH)).body.pagination.total).toBe(0);
    const still = await request(app).get(`/api/v1/properties/${id}`).set(AH);
    expect(still.body.property.status).toBe('DRAFT');
    expect(still.body.property.title.en).toBe('Test Apartment');
  });

  it('favorite is idempotent and notifies the owner once', async () => {
    const { owner, buyer, id } = await setupApproved();
    await request(app).put(`/api/v1/favorites/${id}`).set('Authorization', `Bearer ${buyer.token}`);
    await request(app).put(`/api/v1/favorites/${id}`).set('Authorization', `Bearer ${buyer.token}`);
    const list = await request(app).get('/api/v1/favorites').set('Authorization', `Bearer ${buyer.token}`);
    expect(list.body.data).toHaveLength(1);
    const notifs = await request(app).get('/api/v1/notifications').set('Authorization', `Bearer ${owner.token}`);
    expect(notifs.body.data.filter((n: { type: string }) => n.type === 'NEW_FAVORITE')).toHaveLength(1);
    const unfav = await request(app).delete(`/api/v1/favorites/${id}`).set('Authorization', `Bearer ${buyer.token}`);
    expect(unfav.body.isFavorite).toBe(false);
  });

  it('review updates the denormalized rating; duplicates conflict', async () => {
    const { buyer, id } = await setupApproved();
    const rev = await request(app)
      .post(`/api/v1/properties/${id}/reviews`).set('Authorization', `Bearer ${buyer.token}`)
      .send({ rating: 4, comment: 'Nice' });
    expect(rev.status).toBe(201);
    const dup = await request(app)
      .post(`/api/v1/properties/${id}/reviews`).set('Authorization', `Bearer ${buyer.token}`).send({ rating: 5 });
    expect(dup.status).toBe(409);
    const detail = await request(app).get(`/api/v1/properties/${id}`);
    expect(detail.body.property.ratingAvg).toBe(4);
    expect(detail.body.property.ratingCount).toBe(1);
    const list = await request(app).get(`/api/v1/properties/${id}/reviews`);
    expect(list.body.averageRating).toBe(4);
  });

  it('compare returns the best-of matrix', async () => {
    const { id } = await setupApproved();
    const owner = await register({ ...OWNER, email: 'o3@test.dev', phone: '+201000000098' });
    const admin2 = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    const id2 = await approvedListing(owner.token, admin2.body.accessToken);
    const res = await request(app).get(`/api/v1/compare?ids=${id},${id2}`);
    expect(res.status).toBe(200);
    expect(res.body.properties).toHaveLength(2);
    expect(res.body.best).toHaveProperty('bestPricePerSqm');
    expect([0, 1]).toContain(res.body.best.cheapest);
  });
});

describe('virtual tour', () => {
  it('compare answers with the homes that still exist and names the ones that do not', async () => {
    const owner = await register(OWNER);
    await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const login = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    const a = await approvedListing(owner.token, login.body.accessToken);
    const b = await approvedListing(owner.token, login.body.accessToken);
    const gone = '00000000-0000-4000-8000-000000000000';
    const res = await request(app).get(`/api/v1/compare?ids=${a},${b},${gone}`);
    expect(res.status).toBe(200);
    expect(res.body.properties).toHaveLength(2);
    expect(res.body.missing).toEqual([gone]);
    expect(res.body.best.cheapest).toBeGreaterThanOrEqual(0);
    // nothing left to compare is still a 404, not an empty matrix
    expect((await request(app).get(`/api/v1/compare?ids=${gone},00000000-0000-4000-8000-000000000001`)).status).toBe(404);
  });
  it('builds a scene graph and serves the viewer payload with startSceneId', async () => {
    const owner = await register(OWNER);
    const admin = await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const login = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    const id = await approvedListing(owner.token, login.body.accessToken);
    const auth = { Authorization: `Bearer ${owner.token}` };

    const pano1 = await request(app)
      .post(`/api/v1/properties/${id}/panoramas`).set(auth)
      .attach('file', makePng(2048, 1024, [50, 50, 50]), { filename: 'living.png', contentType: 'image/png' });
    expect(pano1.status).toBe(201);
    expect(pano1.body.panorama.width).toBe(2048);
    const pano2 = await request(app)
      .post(`/api/v1/properties/${id}/panoramas`).set(auth)
      .attach('file', makePng(2048, 1024, [90, 90, 90]), { filename: 'bed.png', contentType: 'image/png' });

    // non-equirectangular rejected
    const bad = await request(app)
      .post(`/api/v1/properties/${id}/panoramas`).set(auth)
      .attach('file', makePng(100, 100, [1, 1, 1]), { filename: 'square.png', contentType: 'image/png' });
    expect(bad.status).toBe(422);

    const s1 = await request(app)
      .post(`/api/v1/properties/${id}/tour/scenes`).set(auth)
      .send({ name: { ar: 'معيشة', en: 'Living' }, panoramaId: pano1.body.panorama.id });
    expect(s1.status).toBe(201);
    const s2 = await request(app)
      .post(`/api/v1/properties/${id}/tour/scenes`).set(auth)
      .send({ name: { ar: 'نوم', en: 'Bed' }, panoramaId: pano2.body.panorama.id });
    const hs = await request(app)
      .post(`/api/v1/tours/scenes/${s1.body.scene.id}/hotspots`).set(auth)
      .send({ yaw: 0.5, pitch: -0.1, label: { ar: 'للنوم', en: 'To bed' }, targetSceneId: s2.body.scene.id });
    expect(hs.status).toBe(201);

    // PATCH with only label.en must keep the Arabic label
    const patched = await request(app).patch(`/api/v1/tours/hotspots/${hs.body.hotspot.id}`).set(auth).send({ label: { en: 'Bedroom' } });
    expect(patched.status).toBe(200);
    expect(JSON.stringify(patched.body.hotspot)).toContain('للنوم');
    expect(JSON.stringify(patched.body.hotspot)).toContain('Bedroom');

    // cross-tour targets are rejected
    const stranger = await request(app)
      .post(`/api/v1/tours/scenes/${s1.body.scene.id}/hotspots`).set(auth)
      .send({ yaw: 0, pitch: 0, targetSceneId: '00000000-0000-0000-0000-000000000000' });
    expect(stranger.status).toBe(422);

    const tour = await request(app).get(`/api/v1/properties/${id}/tour`);
    expect(tour.status).toBe(200);
    expect(tour.body.tour.startSceneId).toBe(s1.body.scene.id);
    expect(tour.body.tour.scenes).toHaveLength(2);
    expect(tour.body.tour.scenes[0].panoramaUrl).toMatch(/^\/uploads\//);
    expect(tour.body.tour.scenes[0].hotspots[0].targetSceneId).toBe(s2.body.scene.id);
  });

  it('caps hotspots per scene and scenes per tour', async () => {
    const owner = await register(OWNER);
    await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const login = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    const id = await approvedListing(owner.token, login.body.accessToken);
    const auth = { Authorization: `Bearer ${owner.token}` };
    const pano = await request(app)
      .post(`/api/v1/properties/${id}/panoramas`).set(auth)
      .attach('file', makePng(2048, 1024, [50, 50, 50]), { filename: 'a.png', contentType: 'image/png' });
    const mk = () => request(app).post(`/api/v1/properties/${id}/tour/scenes`).set(auth)
      .send({ name: { ar: 'م', en: 'S' }, panoramaId: pano.body.panorama.id });
    const first = await mk();
    expect(first.status).toBe(201);
    const hsBody = { yaw: 0, pitch: 0, targetSceneId: first.body.scene.id };
    for (let i = 0; i < 50; i++) {
      const r = await request(app).post(`/api/v1/tours/scenes/${first.body.scene.id}/hotspots`).set(auth).send(hsBody);
      expect(r.status).toBe(201);
    }
    const over = await request(app).post(`/api/v1/tours/scenes/${first.body.scene.id}/hotspots`).set(auth).send(hsBody);
    expect(over.status).toBe(422);
    for (let i = 1; i < 60; i++) expect((await mk()).status).toBe(201);
    expect((await mk()).status).toBe(422);
  });
});

describe('serialization safety', () => {
  const DENIED = ['passwordHash', 'tokenHash', 'replacedBy'];
  function scan(obj: unknown, path = 'root'): string[] {
    if (Array.isArray(obj)) return obj.flatMap((v, i) => scan(v, `${path}[${i}]`));
    if (obj && typeof obj === 'object') {
      return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) =>
        (DENIED.includes(k) ? [`${path}.${k}`] : []).concat(scan(v, `${path}.${k}`)),
      );
    }
    return [];
  }

  it('no endpoint leaks password hashes or token internals', async () => {
    const owner = await register(OWNER);
    const admin = await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const login = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    const adminToken = login.body.accessToken;
    const id = await approvedListing(owner.token, adminToken);
    const ownerLogin = await request(app).post('/api/v1/auth/login').send({ email: OWNER.email, password: OWNER.password });

    const responses = [
      ownerLogin,
      await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${owner.token}`),
      await request(app).get(`/api/v1/users/${owner.user.id}`),
      await request(app).get('/api/v1/admin/users').set('Authorization', `Bearer ${adminToken}`),
      await request(app).get(`/api/v1/properties/${id}`),
      await request(app).get('/api/v1/properties'),
      await request(app).get(`/api/v1/properties/${id}/contact`),
    ];
    for (const res of responses) {
      expect(scan(res.body), JSON.stringify(res.body).slice(0, 200)).toEqual([]);
    }
  });
});

describe('retention maintenance', () => {
  it('prunes old views and expired tokens while lifetime totals survive', async () => {
    const owner = await register(OWNER);
    const admin = await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const login = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    const id = await approvedListing(owner.token, login.body.accessToken);
    await request(app).get(`/api/v1/properties/${id}`);
    await request(app).get(`/api/v1/properties/${id}/contact`);
    // age the view row past the 90d horizon and plant a long-expired token
    await prisma.propertyView.updateMany({ data: { createdAt: new Date(Date.now() - 91 * 24 * 3600 * 1000) } });
    const u = await prisma.user.findUnique({ where: { email: OWNER.email } });
    await prisma.refreshToken.create({
      data: { tokenHash: 'dead-token', userId: u!.id, expiresAt: new Date(Date.now() - 8 * 24 * 3600 * 1000) },
    });
    const result = await runRetentionCleanup();
    expect(result.viewsDeleted).toBe(1);
    expect(result.tokensDeleted).toBe(1);
    // lifetime totals live on the property row / contact events: unaffected
    const stats = await request(app).get('/api/v1/owner/stats').set('Authorization', `Bearer ${owner.token}`);
    expect(stats.body.totals.views).toBe(1);
    expect(stats.body.totals.inquiries).toBe(1);
  });
});

  it('prunes panoramas no room points at, and keeps the ones a room uses', async () => {
    const owner = await register(OWNER);
    const created = await request(app).post('/api/v1/properties').set('Authorization', `Bearer ${owner.token}`).send(LISTING);
    expect(created.status).toBe(201);
    const id = created.body.property.id as string;
    const upload = () => request(app).post(`/api/v1/properties/${id}/panoramas`).set('Authorization', `Bearer ${owner.token}`)
      .attach('file', makePng(2048, 1024, [40, 60, 80]), { filename: 'room.png', contentType: 'image/png' });
    const orphan = await upload();
    const used = await upload();
    expect(orphan.status).toBe(201);
    expect(used.status).toBe(201);
    const scene = await request(app).post(`/api/v1/properties/${id}/tour/scenes`).set('Authorization', `Bearer ${owner.token}`)
      .send({ name: { ar: 'غرفة', en: 'Room' }, panoramaId: used.body.panorama.id });
    expect(scene.status).toBe(201);
    // The editor uploads first and creates the room second, so an abandoned upload is a day old at worst.
    await prisma.panorama.update({ where: { id: orphan.body.panorama.id }, data: { createdAt: new Date(Date.now() - 3 * 24 * 3600 * 1000) } });
    const orphanFile = path.join(process.env.UPLOAD_DIR!, path.basename(orphan.body.panorama.url as string));
    expect(fs.existsSync(orphanFile)).toBe(true);
    const result = await runRetentionCleanup();
    expect(result.panoramasDeleted).toBeGreaterThanOrEqual(1);
    expect(await prisma.panorama.findUnique({ where: { id: orphan.body.panorama.id } })).toBeNull();
    expect(fs.existsSync(orphanFile)).toBe(false);
    expect(await prisma.panorama.findUnique({ where: { id: used.body.panorama.id } })).not.toBeNull();
  });

describe('admin + ai', () => {
  it('admin stats and reject-with-reason', async () => {
    const owner = await register(OWNER);
    const admin = await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const login = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    const adminToken = login.body.accessToken;

    const created = await request(app)
      .post('/api/v1/properties').set('Authorization', `Bearer ${owner.token}`).send(LISTING);
    const id = created.body.property.id;
    await request(app)
      .post(`/api/v1/properties/${id}/images`).set('Authorization', `Bearer ${owner.token}`)
      .attach('files', makePng(64, 32, [9, 9, 9]), { filename: 'x.png', contentType: 'image/png' });
    await request(app).post(`/api/v1/properties/${id}/submit`).set('Authorization', `Bearer ${owner.token}`);

    const rejected = await request(app)
      .post(`/api/v1/admin/properties/${id}/reject`).set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Blurry photos' });
    expect(rejected.status).toBe(200);
    expect(rejected.body.property.status).toBe('REJECTED');
    expect(rejected.body.property.rejectionReason).toBe('Blurry photos');

    const stats = await request(app).get('/api/v1/admin/stats').set('Authorization', `Bearer ${adminToken}`);
    expect(stats.status).toBe(200);
    expect(stats.body.users.total).toBe(2);
    expect(stats.body.properties.byStatus.REJECTED).toBe(1);
  });

  it('natural-language search parses intent and filters', async () => {
    const owner = await register(OWNER);
    const admin = await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const login = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    await approvedListing(owner.token, login.body.accessToken);
    const res = await request(app).get('/api/v1/ai/search?q=2br apartment under 2m');
    expect(res.status).toBe(200);
    expect(res.body.parsed.filters).toMatchObject({ type: 'APARTMENT', rooms: 2, maxPrice: 2_000_000 });
    expect(res.body.data).toHaveLength(1);
  });

  it('plain search finds a listing by an Arabic city name', async () => {
    const owner = await register(OWNER);
    const admin = await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const login = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    await approvedListing(owner.token, login.body.accessToken);
    // The listing stores city: 'Cairo'. Typing the Arabic name found nothing before, on a site
    // whose first language is Arabic.
    const ar = await request(app).get('/api/v1/properties').query({ q: 'القاهرة' });
    expect(ar.status).toBe(200);
    expect(ar.body.data).toHaveLength(1);
    // A different city still matches nothing, so the alias does not swallow every term.
    const other = await request(app).get('/api/v1/properties').query({ q: 'الجيزة' });
    expect(other.body.data).toHaveLength(0);
  });

  it('quality flags and tag suggestions work for the owner', async () => {
    const owner = await register(OWNER);
    const created = await request(app)
      .post('/api/v1/properties').set('Authorization', `Bearer ${owner.token}`)
      .send({ ...LISTING, description: { ar: 'يوجد جراج وأسانسير', en: 'Has parking and an elevator' }, amenities: [] });
    const id = created.body.property.id;
    const auth = { Authorization: `Bearer ${owner.token}` };
    const flags = await request(app).get(`/api/v1/ai/properties/${id}/quality-flags`).set(auth);
    expect(flags.status).toBe(200);
    expect(flags.body.flags.map((f: { code: string }) => f.code)).toContain('MISSING_PHOTOS');
    const tags = await request(app).post(`/api/v1/ai/properties/${id}/tags`).set(auth);
    expect(tags.body.tags).toEqual(expect.arrayContaining(['parking', 'elevator']));
  });
});

describe('geo filter validation', () => {
  it('rejects malformed bbox/near with 422 and accepts valid ones', async () => {
    for (const q of ['bbox=abc', 'bbox=32,30,31,29', 'bbox=1,2,3', 'near=31.2,30', 'near=31.2,30,-5', 'near=999,999,5', 'near=31.2,30,9999']) {
      const res = await request(app).get(`/api/v1/properties?${q}`);
      expect(res.status, q).toBe(422);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect((await request(app).get('/api/v1/properties?bbox=31,29,32,30')).status).toBe(200);
    expect((await request(app).get('/api/v1/properties?near=31.2,30,5')).status).toBe(200);
    // zoomed-out Leaflet viewports exceed the valid range: must be clamped, not rejected
    expect((await request(app).get('/api/v1/properties?bbox=-200,-95,200,95')).status).toBe(200);
  });
});

describe('removing a room with hotspots pointing at it', () => {
  it('removes links from other rooms that pointed at it', async () => {
    const owner = await register(OWNER);
    const created = await request(app).post('/api/v1/properties').set('Authorization', `Bearer ${owner.token}`).send(LISTING);
    const id = created.body.property.id as string;
    const auth = { Authorization: `Bearer ${owner.token}` };
    const pano = await request(app).post(`/api/v1/properties/${id}/panoramas`).set('Authorization', `Bearer ${owner.token}`)
      .attach('file', makePng(1024, 512, [5, 5, 5]), { filename: 'pano.png', contentType: 'image/png' });
    expect(pano.status, JSON.stringify(pano.body)).toBe(201);
    const panoramaId = pano.body.panorama?.id ?? pano.body.panoramas?.[0]?.id;
    const mk = async (en: string) => {
      const r = await request(app).post(`/api/v1/properties/${id}/tour/scenes`).set(auth).send({ name: { ar: en, en }, panoramaId });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.scene.id as string;
    };
    const hall = await mk('Hall');
    const kitchen = await mk('Kitchen');
    const bath = await mk('Bath');
    // Kitchen has a link pointing at the hall.
    const h = await request(app).post(`/api/v1/tours/scenes/${kitchen}/hotspots`).set(auth).send({ yaw: 0, pitch: 0, targetSceneId: hall });
    expect(h.status, JSON.stringify(h.body)).toBe(201);

    const del = await request(app).delete(`/api/v1/tours/scenes/${hall}`).set(auth);
    expect(del.status).toBe(204);
    expect(await prisma.tourScene.findUnique({ where: { id: hall } })).toBeNull();
    // The kitchen's link to the removed hall must be gone too, not left dangling.
    expect(await prisma.hotspot.findUnique({ where: { id: h.body.hotspot.id } })).toBeNull();
    expect(await prisma.tourScene.findUnique({ where: { id: kitchen } })).not.toBeNull();
    expect(await prisma.tourScene.findUnique({ where: { id: bath } })).not.toBeNull();
  });
});

describe('notifications about a listing that left the market', () => {
  it('marks the target unavailable once the listing is archived, and keeps it open while approved', async () => {
    const owner = await register(OWNER);
    const buyer = await register(BUYER);
    const auth = { Authorization: `Bearer ${owner.token}` };
    const created = await request(app).post('/api/v1/properties').set(auth).send(LISTING);
    const id = created.body.property.id as string;
    await request(app).post(`/api/v1/properties/${id}/images`).set(auth)
      .attach('files', makePng(640, 480, [7, 7, 7]), { filename: 'a.png', contentType: 'image/png' });
    await request(app).post(`/api/v1/properties/${id}/submit`).set(auth);
    const admin = await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const adminToken = (await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password })).body.accessToken;
    await request(app).post(`/api/v1/admin/properties/${id}/approve`).set({ Authorization: `Bearer ${adminToken}` });
    // A buyer saves it, which notifies the owner.
    await request(app).put(`/api/v1/favorites/${id}`).set({ Authorization: `Bearer ${buyer.token}` });

    const before = await request(app).get('/api/v1/notifications?limit=20').set(auth);
    const rowBefore = before.body.data.find((n: { data?: { propertyId?: string } }) => n.data?.propertyId === id);
    expect(rowBefore, JSON.stringify(before.body).slice(0, 200)).toBeTruthy();
    expect(rowBefore.propertyAvailable).toBe(true);
    expect(rowBefore.propertyStatus).toBe('APPROVED');

    // The owner takes it off the site: the notification must stop pretending the page opens.
    expect((await request(app).delete(`/api/v1/properties/${id}`).set(auth)).status).toBe(204);
    const after = await request(app).get('/api/v1/notifications?limit=20').set(auth);
    const rowAfter = after.body.data.find((n: { data?: { propertyId?: string } }) => n.data?.propertyId === id);
    expect(rowAfter.propertyAvailable).toBe(false);
    expect(rowAfter.propertyStatus).toBe('ARCHIVED');
  });
});

describe('saved comparisons', () => {
  it('saves 2-4 approved homes for one user and refuses a non-approved one', async () => {
    const owner = await register(OWNER);
    const buyer = await register(BUYER);
    const admin = await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const adminToken = (await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password })).body.accessToken;
    const make = async (tag: string, approve: boolean) => {
      const r = await request(app).post('/api/v1/properties').set({ Authorization: `Bearer ${owner.token}` }).send({ ...LISTING, title: { ar: tag, en: tag } });
      const id = r.body.property.id as string;
      if (approve) {
        await request(app).post(`/api/v1/properties/${id}/images`).set({ Authorization: `Bearer ${owner.token}` })
          .attach('files', makePng(640, 480, [6, 6, 6]), { filename: 'a.png', contentType: 'image/png' });
        await request(app).post(`/api/v1/properties/${id}/submit`).set({ Authorization: `Bearer ${owner.token}` });
        await request(app).post(`/api/v1/admin/properties/${id}/approve`).set({ Authorization: `Bearer ${adminToken}` });
      }
      return id;
    };
    const a = await make('Saved A', true);
    const b = await make('Saved B', true);
    const draft = await make('Saved draft', false);

    const saved = await request(app).post('/api/v1/comparisons').set({ Authorization: `Bearer ${buyer.token}` }).send({ propertyIds: [a, b] });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    const mine = await request(app).get('/api/v1/comparisons').set({ Authorization: `Bearer ${buyer.token}` });
    expect(mine.body.comparisons).toHaveLength(1);
    expect(mine.body.comparisons[0].propertyIds).toEqual([a, b]);
    // Somebody else's saved comparison is not in the list.
    expect((await request(app).get('/api/v1/comparisons').set({ Authorization: `Bearer ${owner.token}` })).body.comparisons).toHaveLength(0);
    // A draft listing cannot be saved into a comparison.
    expect((await request(app).post('/api/v1/comparisons').set({ Authorization: `Bearer ${buyer.token}` }).send({ propertyIds: [a, draft] })).status).toBe(422);
    expect((await request(app).get('/api/v1/comparisons')).status).toBe(401);

    expect((await request(app).delete(`/api/v1/comparisons/${mine.body.comparisons[0].id}`).set({ Authorization: `Bearer ${owner.token}` })).status).toBe(404);
    expect((await request(app).delete(`/api/v1/comparisons/${mine.body.comparisons[0].id}`).set({ Authorization: `Bearer ${buyer.token}` })).status).toBe(204);
    expect((await request(app).get('/api/v1/comparisons').set({ Authorization: `Bearer ${buyer.token}` })).body.comparisons).toHaveLength(0);
  });
});

describe('contact inquiry counting', () => {
  it('does not count the owner\'s own preview as an inquiry, but counts a buyer\'s', async () => {
    const owner = await register(OWNER);
    const buyer = await register(BUYER);
    const auth = { Authorization: `Bearer ${owner.token}` };
    const created = await request(app).post('/api/v1/properties').set(auth).send(LISTING);
    const id = created.body.property.id as string;
    await request(app).post(`/api/v1/properties/${id}/images`).set(auth)
      .attach('files', makePng(640, 480, [4, 4, 4]), { filename: 'a.png', contentType: 'image/png' });
    expect((await request(app).post(`/api/v1/properties/${id}/submit`).set(auth)).status).toBe(200);
    const admin = await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const adminToken = (await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password })).body.accessToken;
    expect((await request(app).post(`/api/v1/admin/properties/${id}/approve`).set({ Authorization: `Bearer ${adminToken}` })).status).toBe(200);

    // The owner opening their own listing (twice) and an admin looking at it are not inquiries.
    expect((await request(app).get(`/api/v1/properties/${id}/contact`).set(auth)).status).toBe(200);
    expect((await request(app).get(`/api/v1/properties/${id}/contact`).set(auth)).status).toBe(200);
    expect((await request(app).get(`/api/v1/properties/${id}/contact`).set({ Authorization: `Bearer ${adminToken}` })).status).toBe(200);
    expect(await prisma.contactEvent.count({ where: { propertyId: id } })).toBe(0);

    // A buyer asking is one inquiry, and an anonymous visitor is another.
    expect((await request(app).get(`/api/v1/properties/${id}/contact`).set({ Authorization: `Bearer ${buyer.token}` })).status).toBe(200);
    expect((await request(app).get(`/api/v1/properties/${id}/contact`)).status).toBe(200);
    expect(await prisma.contactEvent.count({ where: { propertyId: id } })).toBe(2);
  });
});

describe('reviews surface', () => {
  it('lists the reviews behind a rating and refuses a review from the listing owner', async () => {
    const owner = await register(OWNER);
    const buyer = await register(BUYER);
    const admin = await register(ADMIN);
    await makeAdmin(ADMIN.email);
    admin.token = (await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password })).body.accessToken;
    const auth = { Authorization: `Bearer ${owner.token}` };
    const created = await request(app).post('/api/v1/properties').set(auth).send(LISTING);
    const id = created.body.property.id as string;
    await request(app).post(`/api/v1/properties/${id}/images`).set(auth)
      .attach('files', makePng(640, 480, [3, 3, 3]), { filename: 'a.png', contentType: 'image/png' });
    expect((await request(app).post(`/api/v1/properties/${id}/submit`).set(auth)).status).toBe(200);
    expect((await request(app).post(`/api/v1/admin/properties/${id}/approve`).set({ Authorization: `Bearer ${admin.token}` })).status).toBe(200);

    // Nothing to show yet: an empty list, not an error.
    const none = await request(app).get(`/api/v1/properties/${id}/reviews`);
    expect(none.status, JSON.stringify(none.body)).toBe(200);
    expect(none.body.data).toHaveLength(0);
    expect(none.body.averageRating).toBe(0);

    // The owner cannot rate their own listing.
    const self = await request(app).post(`/api/v1/properties/${id}/reviews`).set(auth).send({ rating: 5, comment: 'Mine, five stars' });
    expect(self.status).toBe(403);
    expect(await prisma.review.count({ where: { propertyId: id } })).toBe(0);

    // A buyer can, and the review is readable behind the rating.
    const made = await request(app).post(`/api/v1/properties/${id}/reviews`).set({ Authorization: `Bearer ${buyer.token}` }).send({ rating: 4, comment: 'Bright and quiet' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const list = await request(app).get(`/api/v1/properties/${id}/reviews`);
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0].comment).toBe('Bright and quiet');
    expect(list.body.data[0].author.name).toBe(BUYER.name);
    expect(list.body.averageRating).toBe(4);
    expect(list.body.pagination.total).toBe(1);
    // The listing's own rating matches what the list says.
    const detail = await request(app).get(`/api/v1/properties/${id}`);
    expect(detail.body.property.ratingAvg).toBe(4);
    expect(detail.body.property.ratingCount).toBe(1);
  });

  it('names the caller\'s own review and its page, even when the page on screen does not hold it', async () => {
    const owner = await register(OWNER);
    const admin = await register(ADMIN);
    await makeAdmin(ADMIN.email);
    admin.token = (await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password })).body.accessToken;
    const id = await approvedListing(owner.token, admin.token);
    const buyer = await register(BUYER);
    const mine = await request(app).post(`/api/v1/properties/${id}/reviews`).set({ Authorization: `Bearer ${buyer.token}` }).send({ rating: 4, comment: 'Mine, first' });
    expect(mine.status, JSON.stringify(mine.body)).toBe(201);
    // Two readers review after the buyer, so with two per page the buyer's review sits on page two.
    for (const n of [1, 2]) {
      const later = await register({ ...BUYER, email: `later${n}@test.dev`, phone: `+20100000010${n}` });
      const made = await request(app).post(`/api/v1/properties/${id}/reviews`).set({ Authorization: `Bearer ${later.token}` }).send({ rating: 5, comment: `Later ${n}` });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
    }

    const first = await request(app).get(`/api/v1/properties/${id}/reviews?limit=2`).set({ Authorization: `Bearer ${buyer.token}` });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data).toHaveLength(2);
    expect(first.body.data.some((r: { comment: string }) => r.comment === 'Mine, first')).toBe(false);
    // The page cannot answer "did I review this home?", so the answer comes with it.
    expect(first.body.mine?.comment).toBe('Mine, first');
    expect(first.body.minePage).toBe(2);

    // A reader with no review of their own gets null; an anonymous caller gets no personal field.
    const other = await register({ ...BUYER, email: 'nobody@test.dev', phone: '+201000000199' });
    const asOther = await request(app).get(`/api/v1/properties/${id}/reviews?limit=2`).set({ Authorization: `Bearer ${other.token}` });
    expect(asOther.body.mine).toBeNull();
    const anon = await request(app).get(`/api/v1/properties/${id}/reviews?limit=2`);
    expect(anon.body.mine).toBeNull();
    expect(anon.body.minePage).toBeNull();

    // And the page it names really holds the review.
    const second = await request(app).get(`/api/v1/properties/${id}/reviews?limit=2&page=2`).set({ Authorization: `Bearer ${buyer.token}` });
    expect(second.body.data.map((r: { comment: string }) => r.comment)).toEqual(['Mine, first']);
    expect(second.body.minePage).toBe(2);
  });

  it('keeps a non-approved listing\'s reviews private', async () => {
    const owner = await register(OWNER);
    const created = await request(app).post('/api/v1/properties').set({ Authorization: `Bearer ${owner.token}` }).send(LISTING);
    const id = created.body.property.id as string;
    expect((await request(app).get(`/api/v1/properties/${id}/reviews`)).status).toBe(404);
  });
});

describe('owner tour read', () => {
  it('serves a draft listing\'s tour to its owner, refuses everyone else, and keeps the public endpoint closed', async () => {
    const owner = await register(OWNER);
    const buyer = await register(BUYER);
    const created = await request(app).post('/api/v1/properties').set('Authorization', `Bearer ${owner.token}`).send(LISTING);
    const id = created.body.property.id as string;
    const pano = await request(app).post(`/api/v1/properties/${id}/panoramas`).set('Authorization', `Bearer ${owner.token}`)
      .attach('file', makePng(1024, 512, [9, 9, 9]), { filename: 'pano.png', contentType: 'image/png' });
    expect(pano.status, JSON.stringify(pano.body)).toBe(201);
    const panoramaId = pano.body.panorama?.id ?? pano.body.panoramas?.[0]?.id;
    expect(panoramaId).toBeTruthy();
    const scene = await request(app).post(`/api/v1/properties/${id}/tour/scenes`).set('Authorization', `Bearer ${owner.token}`)
      .send({ name: { ar: 'الصالة', en: 'Living room' }, panoramaId });
    expect(scene.status, JSON.stringify(scene.body)).toBe(201);

    // The listing is a DRAFT: the public viewer must still refuse it.
    expect((await request(app).get(`/api/v1/properties/${id}/tour`)).status).toBe(404);

    const manage = await request(app).get(`/api/v1/properties/${id}/tour/manage`).set('Authorization', `Bearer ${owner.token}`);
    expect(manage.status, JSON.stringify(manage.body)).toBe(200);
    expect(manage.body.tour.scenes).toHaveLength(1);
    expect(manage.body.tour.scenes[0].name.en).toBe('Living room');
    expect(manage.body.tour.startSceneId).toBe(scene.body.scene.id);

    expect((await request(app).get(`/api/v1/properties/${id}/tour/manage`)).status).toBe(401);
    expect((await request(app).get(`/api/v1/properties/${id}/tour/manage`).set('Authorization', `Bearer ${buyer.token}`)).status).toBe(403);
  });
});

describe('search q wildcard escaping', () => {
  it('treats % and _ literally', async () => {
    const all = await request(app).get('/api/v1/properties');
    for (const q of ['%', '_', '%25']) {
      const res = await request(app).get('/api/v1/properties').query({ q });
      expect(res.status).toBe(200);
      expect(res.body.pagination.total, q).toBe(0);
    }
    expect(all.status).toBe(200);
  });
});

import { escapeLike } from '../src/lib/like';
describe('search query trimming', () => {
  it('trims whitespace around q/city/district and treats whitespace-only as no filter', async () => {
    const owner = await register(OWNER);
    await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const login = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    await approvedListing(owner.token, login.body.accessToken);
    const all = await request(app).get('/api/v1/properties');
    const total = all.body.pagination.total as number;
    expect(total).toBeGreaterThan(0);
    // a typed trailing space, or a shared link such as ?city=Cairo%20, used to match nothing
    for (const city of [' Cairo', 'Cairo ', '  cairo  ']) {
      const res = await request(app).get('/api/v1/properties').query({ city });
      expect(res.status, city).toBe(200);
      expect(res.body.pagination.total, JSON.stringify(city)).toBe(total);
    }
    for (const q of [' Cairo ', '  Test Apartment  ']) {
      const res = await request(app).get('/api/v1/properties').query({ q });
      expect(res.body.pagination.total, JSON.stringify(q)).toBeGreaterThan(0);
    }
    // whitespace-only is no search at all, not an empty result set
    for (const q of ['   ', '\t']) {
      const res = await request(app).get('/api/v1/properties').query({ q });
      expect(res.body.pagination.total, JSON.stringify(q)).toBe(total);
    }
    const blankDistrict = await request(app).get('/api/v1/properties').query({ district: '   ' });
    expect(blankDistrict.body.pagination.total).toBe(total);
  });
});

describe('escapeLike', () => {
  it('escapes backslash, % and _', () => {
    expect(escapeLike('50%_off\\')).toBe('50\\%\\_off\\\\');
    expect(escapeLike('plain')).toBe('plain');
  });
});

describe('body parser errors', () => {
  it('returns 400 for malformed JSON and 413 for oversized bodies, not 500', async () => {
    const bad = await request(app).post('/api/v1/auth/login').set('content-type', 'application/json').send('{not json');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');
    const big = await request(app).post('/api/v1/auth/login').set('content-type', 'application/json').send(JSON.stringify({ x: 'a'.repeat(2_000_000) }));
    expect(big.status).toBe(413);
  });
});

describe('compare ids', () => {
  it('rejects duplicates with 422 and accepts uppercase UUIDs without crashing', async () => {
    const dup = '00000000-0000-4000-8000-000000000001';
    const r1 = await request(app).get(`/api/v1/compare?ids=${dup},${dup}`);
    expect(r1.status).toBe(422);
    const r2 = await request(app).get(`/api/v1/compare?ids=${dup.toUpperCase()},00000000-0000-4000-8000-000000000002`);
    expect(r2.status).toBe(404); // valid shape, unknown ids: clean 404, never 500
  });
});

describe('CORS', () => {
  it('does not 500 or grant CORS headers to a disallowed origin', async () => {
    const get = await request(app).get('/api/v1/health').set('Origin', 'https://evil.example');
    expect(get.status).toBe(200);
    expect(get.headers['access-control-allow-origin']).toBeUndefined();
    const pre = await request(app).options('/api/v1/auth/login').set('Origin', 'https://evil.example').set('Access-Control-Request-Method', 'POST');
    expect(pre.status).toBeLessThan(500);
    expect(pre.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('enum query params', () => {
  it('returns 422 (not 500) for invalid admin/owner filters', async () => {
    await register(ADMIN).catch(() => undefined);
    await makeAdmin(ADMIN.email);
    const admin = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    const auth = { Authorization: `Bearer ${admin.body.accessToken}` };
    for (const url of ['/api/v1/admin/users?role=HACKER', '/api/v1/admin/users?role[]=a', '/api/v1/admin/properties?status=BOGUS', '/api/v1/properties/mine?status=BOGUS']) {
      const r = await request(app).get(url).set(auth);
      expect(r.status, url).toBe(422);
    }
    expect((await request(app).get('/api/v1/admin/users?role=OWNER').set(auth)).status).toBe(200);
  });
});

describe('numeric filters', () => {
  it('rejects Infinity in price/area filters with 422', async () => {
    for (const q of ['minArea=1e999', 'maxArea=1e999', 'minPrice=1e999', 'maxPrice=1e999']) {
      const r = await request(app).get(`/api/v1/properties?${q}`);
      expect(r.status, q).toBe(422);
    }
  });
});

describe('pagination bounds', () => {
  it('does not 500 on huge or non-finite page/limit values', async () => {
    await register(ADMIN).catch(() => undefined);
    await makeAdmin(ADMIN.email);
    const login = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    const auth = { Authorization: `Bearer ${login.body.accessToken}` };
    for (const q of ['page=1e999', 'page=99999999999999999999', 'limit=1e999']) {
      for (const base of ['/api/v1/admin/users', '/api/v1/properties/mine', '/api/v1/properties']) {
        const r = await request(app).get(`${base}?${q}`).set(auth);
        expect(r.status, `${base}?${q}`).toBeLessThan(500);
      }
    }
    const ok = await request(app).get('/api/v1/admin/users?page=2.9&limit=3.9').set(auth);
    expect(ok.status).toBe(200);
    expect(ok.body.pagination.page).toBe(2);
    expect(ok.body.pagination.limit).toBe(3);
  });
});

describe('logout', () => {
  it('revokes the refresh token even without a valid access token', async () => {
    await register(BUYER).catch(() => undefined);
    const login = await request(app).post('/api/v1/auth/login').send({ email: BUYER.email, password: BUYER.password });
    const cookie = (login.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('darview_rt='))!.split(';')[0];
    const out = await request(app).post('/api/v1/auth/logout').set('Cookie', cookie); // no Authorization header
    expect(out.status).toBe(204);
    const again = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie);
    expect(again.status).toBe(401);
    // no cookie at all is still a clean 204
    expect((await request(app).post('/api/v1/auth/logout')).status).toBe(204);
  });
});

describe('login timing', () => {
  it('spends password-hash time even when the email is unknown', async () => {
    await request(app).post('/api/v1/auth/login').send({ email: 'warm@nobody.dev', password: 'Passw0rd1' }); // warm the dummy hash
    const t0 = Date.now();
    const r = await request(app).post('/api/v1/auth/login').send({ email: 'nobody@nobody.dev', password: 'Passw0rd1' });
    expect(r.status).toBe(401);
    expect(Date.now() - t0).toBeGreaterThan(25); // a skipped bcrypt compare returns in ~2 ms
  });
});

describe('compression', () => {
  it('gzips JSON responses when the client accepts it', async () => {
    const r = await request(app).get('/api/v1/docs/openapi.json').set('Accept-Encoding', 'gzip');
    expect(r.status).toBe(200);
    expect(r.headers['content-encoding']).toBe('gzip');
    expect(r.headers['vary']).toMatch(/Accept-Encoding/i);
    const plain = await request(app).get('/api/v1/docs/openapi.json').set('Accept-Encoding', 'identity');
    expect(plain.headers['content-encoding']).toBeUndefined();
  });
});

describe('database unavailable', () => {
  it('maps Prisma connection errors to 503 SERVICE_UNAVAILABLE with Retry-After, other unknown errors stay 500', async () => {
    const { errorHandler } = await import('../src/middleware/errorHandler');
    const run = (err: unknown) => {
      const res: any = { statusCode: 0, headers: {} as Record<string, string>, body: null as any };
      res.status = (c: number) => { res.statusCode = c; return res; };
      res.set = (k: string, v: string) => { res.headers[k] = v; return res; };
      res.json = (b: unknown) => { res.body = b; return res; };
      errorHandler(err, {} as any, res, (() => {}) as any);
      return res;
    };
    for (const code of ['P1001', 'P1002', 'P1008', 'P1017']) {
      const r = run(Object.assign(new Error('db down'), { code }));
      expect(r.statusCode).toBe(503);
      expect(r.body.error.code).toBe('SERVICE_UNAVAILABLE');
      expect(r.headers['Retry-After']).toBe('5');
    }
    const init = run(Object.assign(new Error('x'), { name: 'PrismaClientInitializationError' }));
    expect(init.statusCode).toBe(503);
    expect(run(new Error('boom')).statusCode).toBe(500);
  });
});
