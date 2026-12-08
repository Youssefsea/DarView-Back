# DarView Backend

Node.js + Express + TypeScript + Prisma + PostgreSQL. Implements `../shared/openapi.yaml` exactly.

## Layout

```
src/
  config.ts             env parsing (.env supported, no dependency)
  app.ts / index.ts     express wiring / bootstrap
  lib/                  prisma, jwt, password, errors, pagination, i18n, zod validate, serializers, png helper
  middleware/           auth (Bearer + roles), error handler (contract envelope), multer uploads
  modules/
    auth/               register, login, refresh (rotating httpOnly cookie), logout, me, forgot/reset password, email verification
    users/              profile update, public owner profiles
    properties/         search/filter/map, CRUD, submit, contact, images, panoramas, owner stats
    tours/              scenes + hotspots graph, viewer payload
    favorites/ compare/ reviews/ notifications/ uploads/
    admin/              stats, users, moderation (approve/reject + owner notification + owner email)
    ai/                 NL search, room recognition, tag suggestion, quality flags (preview heuristics)
    email/              Resend delivery + bilingual templates (verification, reset, approved/rejected, new review)
    health/
  docs/                 Swagger UI + raw spec at /api/v1/docs
prisma/                 schema, migrations, seed
tests/                  vitest + supertest integration suite (real PostgreSQL)
```

## Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | tsx watch dev server |
| `npm run build && npm start` | compile to dist/ and run |
| `npx prisma migrate deploy` | apply migrations |
| `npm run db:seed` | demo accounts + listings + a virtual tour |
| `npm test` | 85 tests: 69 integration + 16 unit (needs a test DB, see tests/setup.ts) |

## Security notes

- bcrypt password hashing; only token hashes (sha256) stored for refresh sessions, with rotation + revocation audit.
- Zod validation on every body/query; consistent error envelope; field-level details on 422.
- helmet, strict CORS allowlist with credentials, rate limits (global 300/min, auth 20/min).
- Ownership/role checks on every mutation; non-approved listings are invisible (404) to non-owners.
- Uploads: mime + size limits, random filenames, panorama aspect validation; files served from /uploads.
- Password reset: one-time token (sha256 stored, 1h, single use) via `POST /auth/forgot-password` + `POST /auth/reset-password`; a reset revokes all refresh tokens. The reset link is emailed via Resend when `RESEND_API_KEY` is set; outside production the token is also returned once by the forgot-password endpoint.
- Email verification: registration creates a one-time token (sha256 stored, 24h, single use) and emails a verification link via Resend; `POST /auth/verify-email` consumes it and sets `emailVerified` on the user, `POST /auth/resend-verification` sends a fresh link. Login is NOT blocked for unverified users — verification is a trust flag, not a login gate.
- Editing an APPROVED listing sends it back to PENDING for re-review (see `properties.routes.ts`).
- Request logging: every request is logged (method, path, status, ms) except in the test env.

## Email (Resend)

All outgoing mail goes through Resend (`src/modules/email/`): `email.service.ts` wraps `resend.emails.send`, `templates.ts` holds the bilingual (Arabic first, then English) HTML templates with inline styles.

| Email | When it is sent | To |
| --- | --- | --- |
| Registration verification | On register + on `POST /auth/resend-verification` | The new user (link: `/verify-email?token=…`, 24h, single use) |
| Password reset | On `POST /auth/forgot-password` (when the account exists) | The user (link: `/reset-password?token=…`, 1h, single use) |
| Listing approved | Admin approves a listing | The owner |
| Listing rejected | Admin rejects a listing | The owner (includes the admin's reason) |
| New review | Someone reviews a property | The property owner |

Env: `RESEND_API_KEY` (from the Resend dashboard), `EMAIL_FROM` (default `noreply@httpsfood-front-rho.me`), `FRONTEND_URL` (default `http://localhost:3000`, used for the links inside emails).

Two rules:
1. **The sender domain must be verified in Resend first.** In the Resend dashboard, add the domain and publish the DNS records it shows (SPF/DKIM). Until the domain is verified, Resend rejects every send — the backend logs the failure and the request still succeeds, but no email arrives.
2. **Email never fails a request.** No API key → the email is logged and skipped. Send rejected / network down → the error is logged and the request continues. Only the five flows above send email; in-app notifications are not emailed.

## Deploy to Vercel (serverless)

The backend runs as a single Vercel serverless function. Full step-by-step
guide (Arabic): `../vercel-deploy.md`.

**How it works**

- `api/index.ts` is the Vercel entry point: it exports the Express app
  (`createApp()`) directly — Vercel invokes it per request. It never calls
  `listen()` and never starts the retention interval; local dev still uses
  `src/index.ts`.
- `vercel.json` rewrites every path to `/api/index`, sets the function
  `maxDuration` to 10s (Hobby plan limit), bundles `openapi.yaml` into the
  function (`includeFiles`), and builds with `npm run vercel-build`
  (`prisma generate && npm run build`). The Vercel project's **Root
  Directory must be `backend`**.
- **Prisma on serverless:** `src/lib/prisma.ts` uses the Neon driver
  adapter (`@prisma/adapter-neon` + `@neondatabase/serverless`) whenever
  `DATABASE_URL` points at a `neon.tech` host — it talks to Neon over
  WebSocket, no raw TCP, no connection pool to keep alive. Any other
  PostgreSQL URL (local Docker, the embedded test database) keeps the
  standard Prisma engine unchanged. The pooled Neon URL works as-is;
  `channel_binding=require` in the connection string is ignored by the
  Neon driver and does not break anything (verified with a live read-only
  query against the production Neon database).
- **Uploads:** files are buffered in memory, validated (magic bytes), then
  stored. With Cloudinary credentials configured they go to Cloudinary
  (folder `darview`, random UUID public IDs) and the API returns the
  Cloudinary secure URL. Without them they are written to local disk
  (`/uploads`, served at `/uploads/*`) — on Vercel that is `/tmp` and does
  **not** persist between invocations. Set `CLOUDINARY_CLOUD_NAME` (or
  `CLOUDINARY_NAME`), `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` — or a
  single `CLOUDINARY_URL` — in the Vercel dashboard.
- **Retention cleanup:** the 24h interval in `src/index.ts` never runs on
  Vercel. Use `POST /api/v1/admin/maintenance/cleanup` on a schedule
  instead (Vercel Cron needs the Pro plan; on Hobby use any external cron
  service or trigger it manually) with
  `Authorization: Bearer <CRON_SECRET>`. Without `CRON_SECRET` configured
  the endpoint answers 503.
- **Serverless limits to know about:** rate limiting is per function
  instance (in-memory store), not global; a single request must finish
  within 10s on Hobby; `/uploads/*` serves only files written on disk in
  dev — on Vercel, media lives on Cloudinary URLs, not under `/uploads`.

**Env vars to set in the Vercel dashboard** (Production):

| Var | Value |
| --- | --- |
| `DATABASE_URL` | Neon pooled connection string (keep `sslmode=require`) |
| `JWT_SECRET` | long random secret |
| `RESEND_API_KEY` | Resend API key |
| `EMAIL_FROM` | `noreply@httpsfood-front-rho.me` (verified sender domain) |
| `FRONTEND_URL` | `https://darview.vercel.app` |
| `CORS_ORIGINS` | `https://darview.vercel.app` |
| `CLOUDINARY_CLOUD_NAME` | Cloudinary cloud name |
| `CLOUDINARY_API_KEY` | Cloudinary API key |
| `CLOUDINARY_API_SECRET` | Cloudinary API secret |
| `CRON_SECRET` | random secret for the cleanup endpoint |
| `NODE_ENV` | `production` |

After deploying the backend, set `NEXT_PUBLIC_API_URL` in the **frontend**
Vercel project to the backend's URL (e.g.
`https://darview-backend.vercel.app`) and redeploy the frontend.
