// API tests for the email flows: registration verification, resend,
// forgot-password, and the approve/reject/review emails.
// The email module is mocked here so no provider is ever touched; the
// unit tests in email.test.ts cover the real Resend service.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

const emailMocks = vi.hoisted(() => ({
  sendEmail: vi.fn().mockResolvedValue({ sent: true }),
  sendVerificationEmail: vi.fn().mockResolvedValue({ sent: true }),
  sendPasswordResetEmail: vi.fn().mockResolvedValue({ sent: true }),
  sendListingApprovedEmail: vi.fn().mockResolvedValue({ sent: true }),
  sendListingRejectedEmail: vi.fn().mockResolvedValue({ sent: true }),
  sendNewReviewEmail: vi.fn().mockResolvedValue({ sent: true }),
}));

vi.mock('../src/modules/email/email.service', () => emailMocks);

// env is set by tests/setup.ts (globalSetup) before modules load
import { createApp } from '../src/app';
import { prisma } from '../src/lib/prisma';
import { makePng } from '../src/lib/png';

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

async function pendingListing(ownerToken: string) {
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
  return id;
}

beforeAll(async () => {
  app = createApp();
});

beforeEach(async () => {
  await prisma.emailVerificationToken.deleteMany();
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
  vi.clearAllMocks();
});

describe('email verification', () => {
  it('register sends a verification email and verify-email activates the account', async () => {
    const { user } = await register(OWNER);
    expect(user.emailVerified).toBe(false);
    expect(emailMocks.sendVerificationEmail).toHaveBeenCalledTimes(1);
    const [, rawToken] = emailMocks.sendVerificationEmail.mock.calls[0] as [unknown, string];
    expect(typeof rawToken).toBe('string');
    expect(rawToken.length).toBeGreaterThan(10);

    const res = await request(app).post('/api/v1/auth/verify-email').send({ token: rawToken });
    expect(res.status).toBe(200);
    const updated = await prisma.user.findUnique({ where: { id: user.id } });
    expect(updated?.emailVerified).toBe(true);

    // single use: the same token is rejected the second time
    const again = await request(app).post('/api/v1/auth/verify-email').send({ token: rawToken });
    expect(again.status).toBe(422);
  });

  it('verify-email rejects an unknown token', async () => {
    const res = await request(app).post('/api/v1/auth/verify-email').send({ token: 'nope' });
    expect(res.status).toBe(422);
  });

  it('resend-verification sends a fresh link; unknown emails get the same generic answer', async () => {
    await register(OWNER);
    const res = await request(app).post('/api/v1/auth/resend-verification').send({ email: OWNER.email });
    expect(res.status).toBe(200);
    expect(res.body.message).toMatch(/verification link has been sent/);
    expect(emailMocks.sendVerificationEmail).toHaveBeenCalledTimes(2);

    const before = emailMocks.sendVerificationEmail.mock.calls.length;
    const unknown = await request(app).post('/api/v1/auth/resend-verification').send({ email: 'nobody@test.dev' });
    expect(unknown.status).toBe(200);
    expect(unknown.body.message).toBe(res.body.message);
    expect(emailMocks.sendVerificationEmail.mock.calls.length).toBe(before);
  });

  it('resend-verification is a no-op for an already verified account', async () => {
    const { user } = await register(OWNER);
    const [, rawToken] = emailMocks.sendVerificationEmail.mock.calls[0] as [unknown, string];
    await request(app).post('/api/v1/auth/verify-email').send({ token: rawToken });
    const before = emailMocks.sendVerificationEmail.mock.calls.length;
    const res = await request(app).post('/api/v1/auth/resend-verification').send({ email: OWNER.email });
    expect(res.status).toBe(200);
    expect(emailMocks.sendVerificationEmail.mock.calls.length).toBe(before);
    expect((await prisma.user.findUnique({ where: { id: user.id } }))?.emailVerified).toBe(true);
  });
});

describe('emails on auth + moderation + reviews', () => {
  it('forgot-password sends a reset email (and still returns the token outside production)', async () => {
    await register(BUYER);
    const res = await request(app).post('/api/v1/auth/forgot-password').send({ email: BUYER.email });
    expect(res.status).toBe(200);
    expect(res.body.resetToken).toBeTruthy();
    expect(emailMocks.sendPasswordResetEmail).toHaveBeenCalledTimes(1);
    const [userArg] = emailMocks.sendPasswordResetEmail.mock.calls[0];
    expect(userArg.email).toBe(BUYER.email);
  });

  it('admin approve emails the owner', async () => {
    const owner = await register(OWNER);
    await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const admin = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    const id = await pendingListing(owner.token);
    const res = await request(app)
      .post(`/api/v1/admin/properties/${id}/approve`).set('Authorization', `Bearer ${admin.body.accessToken}`);
    expect(res.status).toBe(200);
    expect(emailMocks.sendListingApprovedEmail).toHaveBeenCalledTimes(1);
    const [arg] = emailMocks.sendListingApprovedEmail.mock.calls[0];
    expect(arg.ownerEmail).toBe(OWNER.email);
    expect(arg.propertyId).toBe(id);
  });

  it('admin reject emails the owner with the reason', async () => {
    const owner = await register(OWNER);
    await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const admin = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    const id = await pendingListing(owner.token);
    const res = await request(app)
      .post(`/api/v1/admin/properties/${id}/reject`).set('Authorization', `Bearer ${admin.body.accessToken}`)
      .send({ reason: 'Blurry photos' });
    expect(res.status).toBe(200);
    expect(emailMocks.sendListingRejectedEmail).toHaveBeenCalledTimes(1);
    const [arg, reason] = emailMocks.sendListingRejectedEmail.mock.calls[0];
    expect(arg.ownerEmail).toBe(OWNER.email);
    expect(reason).toBe('Blurry photos');
  });

  it('a new review emails the property owner', async () => {
    const owner = await register(OWNER);
    const buyer = await register(BUYER);
    await register(ADMIN);
    await makeAdmin(ADMIN.email);
    const admin = await request(app).post('/api/v1/auth/login').send({ email: ADMIN.email, password: ADMIN.password });
    const id = await pendingListing(owner.token);
    await request(app)
      .post(`/api/v1/admin/properties/${id}/approve`).set('Authorization', `Bearer ${admin.body.accessToken}`);
    const res = await request(app)
      .post(`/api/v1/properties/${id}/reviews`).set('Authorization', `Bearer ${buyer.token}`)
      .send({ rating: 5, comment: 'Great place' });
    expect(res.status).toBe(201);
    expect(emailMocks.sendNewReviewEmail).toHaveBeenCalledTimes(1);
    const [arg] = emailMocks.sendNewReviewEmail.mock.calls[0];
    expect(arg.ownerEmail).toBe(OWNER.email);
    expect(arg.rating).toBe(5);
    expect(arg.reviewerName).toBe(BUYER.name);
  });
});
