import fs from 'fs';
import path from 'path';

// Minimal .env loader (no dependency). Does not override variables already set.
function loadEnvFile() {
  // Tests are hermetic: tests/setup.ts sets every variable the suite needs,
  // and a developer's local .env (which may hold real secrets) must never
  // leak into a test run and change what a test observes. This bit the email
  // suite the moment a real RESEND_API_KEY landed in backend/.env.
  if (process.env.NODE_ENV === 'test') return;
  try {
    const p = path.resolve(process.cwd(), '.env');
    const content = fs.readFileSync(p, 'utf8');
    for (const line of content.split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      const [, key, raw] = m;
      if (process.env[key] !== undefined) continue;
      process.env[key] = raw.replace(/^["']|["']$/g, '');
    }
  } catch {
    /* .env is optional */
  }
}
loadEnvFile();

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var ${name}`);
  return v;
}
function int(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

export const config = {
  env: process.env.NODE_ENV ?? 'development',
  port: int('PORT', 4000),
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  databaseUrl: process.env.DATABASE_URL ?? '', // validated lazily by Prisma
  jwt: {
    secret: process.env.NODE_ENV === 'production' ? required('JWT_SECRET') : (process.env.JWT_SECRET ?? 'dev-secret-change-me'),
    accessTtlSeconds: int('JWT_ACCESS_TTL', 900),
    refreshTtlDays: int('REFRESH_TOKEN_TTL_DAYS', 30),
    refreshCookieName: process.env.REFRESH_COOKIE_NAME ?? 'darview_rt',
    // Secure by default in production; override with COOKIE_SECURE=false only for plain-HTTP staging.
    cookieSecure: (process.env.COOKIE_SECURE ?? (process.env.NODE_ENV === 'production' ? 'true' : 'false')) === 'true',
  },
  rateLimit: {
    apiMaxPerMin: int('RATE_LIMIT_API_MAX', 300),
    authMaxPerMin: int('RATE_LIMIT_AUTH_MAX', 20),
    contactMaxPerMin: int('RATE_LIMIT_CONTACT_MAX', 30),
  },
  uploads: {
    // On Vercel the filesystem is read-only except /tmp, so disk staging
    // (used only when Cloudinary is not configured) lives in /tmp/uploads there.
    dir: process.env.UPLOAD_DIR ?? (process.env.VERCEL ? '/tmp/uploads' : 'uploads'),
    maxImageMb: int('MAX_IMAGE_MB', 8),
    maxPanoramaMb: int('MAX_PANORAMA_MB', 25),
    // Cloudinary credentials. When set, uploads go to Cloudinary (persistent);
    // when unset, uploads stay on local disk (dev) or /tmp (Vercel, ephemeral).
    // CLOUDINARY_CLOUD_NAME is the canonical name; CLOUDINARY_NAME is
    // accepted as a fallback (both are set in .env). A single CLOUDINARY_URL
    // (cloudinary://key:secret@cloud) works instead of the three parts.
    cloudinary: {
      cloudName: process.env.CLOUDINARY_CLOUD_NAME ?? process.env.CLOUDINARY_NAME ?? '',
      apiKey: process.env.CLOUDINARY_API_KEY ?? '',
      apiSecret: process.env.CLOUDINARY_API_SECRET ?? '',
      url: process.env.CLOUDINARY_URL ?? '',
    },
  },
  maintenance: {
    // Shared secret for POST /api/v1/admin/maintenance/cleanup (Vercel Cron
    // or any external scheduler). Empty = the endpoint answers 503.
    cronSecret: process.env.CRON_SECRET ?? '',
  },
  email: {
    // Resend API key. When unset, emails are only logged (never sent) and
    // no request ever fails because of email.
    resendApiKey: process.env.RESEND_API_KEY ?? '',
    // Default sender is the domain the user approved. It must be verified in
    // the Resend dashboard (DNS records) before real emails deliver;
    // until then Resend rejects the send and the email is only logged.
    from: process.env.EMAIL_FROM ?? 'noreply@httpsfood-front-rho.me',
    // Base URL of the frontend, used for the links inside emails.
    frontendUrl: process.env.FRONTEND_URL ?? 'http://localhost:3000',
  },
  seed: {
    adminEmail: process.env.SEED_ADMIN_EMAIL ?? 'admin@darview.local',
    adminPassword: process.env.SEED_ADMIN_PASSWORD ?? 'Admin1234',
  },
  version: '1.0.0',
} as const;
