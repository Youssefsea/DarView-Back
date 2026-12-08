import fs from 'fs';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

// `cloudinary` is mocked for the whole file. Disk mode never calls it;
// cloudinary mode asserts on the mock.
const { uploadStreamMock, destroyMock } = vi.hoisted(() => ({
  uploadStreamMock: vi.fn(),
  destroyMock: vi.fn(async () => ({ result: 'ok' })),
}));

vi.mock('cloudinary', () => ({
  v2: {
    config: vi.fn(),
    uploader: { upload_stream: uploadStreamMock, destroy: destroyMock },
  },
}));

// env is set by tests/setup.ts (globalSetup) before modules load
import { createPrismaClient, isNeonDatabaseUrl, prisma } from '../src/lib/prisma';
import { makePng } from '../src/lib/png';

afterEach(() => {
  vi.unstubAllEnvs();
});

function fakePngFile(): Express.Multer.File {
  return {
    buffer: makePng(64, 32, [10, 20, 30]),
    mimetype: 'image/png',
    originalname: 'a.png',
  } as unknown as Express.Multer.File;
}

describe('prisma client factory (serverless)', () => {
  it('detects Neon hosts by hostname', () => {
    expect(
      isNeonDatabaseUrl(
        'postgresql://neondb_owner:secret@ep-super-sun-bgapjt9n-pooler.c-9.eu-central-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require',
      ),
    ).toBe(true);
    expect(isNeonDatabaseUrl('postgresql://darview:darview@127.0.0.1:55432/darview_test?schema=public')).toBe(false);
    expect(isNeonDatabaseUrl('postgresql://user:pass@localhost:5432/darview')).toBe(false);
    expect(isNeonDatabaseUrl(undefined)).toBe(false);
    expect(isNeonDatabaseUrl('not a url')).toBe(false);
  });

  it('builds a standard client for non-Neon URLs', async () => {
    const client = createPrismaClient('postgresql://darview:darview@127.0.0.1:55432/darview_test?schema=public');
    expect(client).toBeDefined();
    await client.$disconnect();
  });

  it('builds an adapter client for Neon URLs without connecting', async () => {
    const client = createPrismaClient(
      'postgresql://neondb_owner:secret@ep-test-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require',
    );
    expect(client).toBeDefined();
    // Construction alone must not touch the network (Pool connects lazily).
    await client.$disconnect();
  });

  it('the default export uses the test database (standard client)', async () => {
    expect(prisma).toBeDefined();
    await expect(prisma.$queryRaw`SELECT 1`).resolves.toBeDefined();
  });
});

describe('vercel entry point (api/index.ts)', () => {
  it('exports the Express app without starting a listener', async () => {
    const mod = await import('../api/index');
    const app = mod.default as Express;
    expect(typeof app).toBe('function');
    // The app answers requests (health hits the test DB) but nothing
    // listened on a port: importing the module binds nothing.
    const res = await request(app).get('/api/v1/health');
    expect(res.status).toBe(200);
    expect(res.body.db).toBe('up');
  });
});

describe('uploads storage (cloudinary vs disk)', () => {
  it('disk mode: stores under /uploads and deletes', async () => {
    // Hermetic: Vitest loads backend/.env into the workers' process.env,
    // so the real Cloudinary credentials would otherwise be visible here.
    // Stub them away (restored by afterEach) and re-import fresh.
    vi.stubEnv('CLOUDINARY_CLOUD_NAME', '');
    vi.stubEnv('CLOUDINARY_NAME', '');
    vi.stubEnv('CLOUDINARY_API_KEY', '');
    vi.stubEnv('CLOUDINARY_API_SECRET', '');
    vi.stubEnv('CLOUDINARY_URL', '');
    vi.resetModules();
    const { deleteStoredFile, isCloudinaryEnabled, storeUploadedFile, UPLOAD_DIR } =
      await import('../src/middleware/upload');
    expect(isCloudinaryEnabled()).toBe(false);
    const url = await storeUploadedFile(fakePngFile());
    expect(url.startsWith('/uploads/')).toBe(true);
    const onDisk = path.join(UPLOAD_DIR, path.basename(url));
    expect(fs.existsSync(onDisk)).toBe(true);
    await deleteStoredFile(url);
    expect(fs.existsSync(onDisk)).toBe(false);
  });

  it('cloudinary mode: uses the Cloudinary SDK when credentials are set', async () => {
    vi.stubEnv('CLOUDINARY_CLOUD_NAME', 'demo-cloud');
    vi.stubEnv('CLOUDINARY_API_KEY', 'test-key');
    vi.stubEnv('CLOUDINARY_API_SECRET', 'test-secret');
    vi.resetModules();
    uploadStreamMock.mockImplementation((_opts: unknown, cb: (err: unknown, res: unknown) => void) => ({
      end: () =>
        cb(null, { secure_url: 'https://res.cloudinary.com/demo-cloud/image/upload/v1/darview/stored.png' }),
    }));
    const mod = await import('../src/middleware/upload');
    expect(mod.isCloudinaryEnabled()).toBe(true);
    const url = await mod.storeUploadedFile(fakePngFile());
    expect(url).toBe('https://res.cloudinary.com/demo-cloud/image/upload/v1/darview/stored.png');
    expect(uploadStreamMock).toHaveBeenCalledWith(
      expect.objectContaining({ folder: 'darview', resource_type: 'image' }),
      expect.any(Function),
    );
    await mod.deleteStoredFile(url);
    expect(destroyMock).toHaveBeenCalledWith('darview/stored', expect.objectContaining({ resource_type: 'image' }));
  });

  it('cloudinary mode: also works with a single CLOUDINARY_URL', async () => {
    vi.stubEnv('CLOUDINARY_CLOUD_NAME', '');
    vi.stubEnv('CLOUDINARY_NAME', '');
    vi.stubEnv('CLOUDINARY_API_KEY', '');
    vi.stubEnv('CLOUDINARY_API_SECRET', '');
    vi.stubEnv('CLOUDINARY_URL', 'cloudinary://test-key:test-secret@demo-cloud');
    vi.resetModules();
    const mod = await import('../src/middleware/upload');
    expect(mod.isCloudinaryEnabled()).toBe(true);
    expect(mod.cloudinaryPublicId('https://res.cloudinary.com/demo-cloud/image/upload/v1/darview/stored.png')).toBe(
      'darview/stored',
    );
    expect(mod.cloudinaryPublicId('/uploads/local.png')).toBeNull();
  });
});

describe('maintenance cleanup endpoint (serverless cron)', () => {
  async function freshApp() {
    vi.resetModules();
    const { createApp } = await import('../src/app');
    return createApp();
  }

  it('answers 503 when CRON_SECRET is not configured', async () => {
    vi.stubEnv('CRON_SECRET', '');
    const app = await freshApp();
    const res = await request(app).post('/api/v1/admin/maintenance/cleanup');
    expect(res.status).toBe(503);
  });

  it('answers 401 on a wrong secret', async () => {
    vi.stubEnv('CRON_SECRET', 'test-cron');
    const app = await freshApp();
    const res = await request(app)
      .post('/api/v1/admin/maintenance/cleanup')
      .set('Authorization', 'Bearer wrong-secret');
    expect(res.status).toBe(401);
  });

  it('runs the cleanup with the right secret', async () => {
    vi.stubEnv('CRON_SECRET', 'test-cron');
    const app = await freshApp();
    const res = await request(app)
      .post('/api/v1/admin/maintenance/cleanup')
      .set('Authorization', 'Bearer test-cron');
    expect(res.status).toBe(200);
    expect(res.body.cleanup).toMatchObject({
      viewsDeleted: expect.any(Number),
      tokensDeleted: expect.any(Number),
      panoramasDeleted: expect.any(Number),
      notificationsDeleted: expect.any(Number),
      passwordResetsDeleted: expect.any(Number),
    });
  });
});
