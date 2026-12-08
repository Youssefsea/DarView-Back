import { prisma } from './prisma';
import { deleteStoredFile } from '../middleware/upload';

/**
 * Periodic retention cleanup. Bounds table growth without touching data that
 * feeds owner-facing totals:
 * - property_views: raw rows only feed the last-30-days chart; the lifetime
 *   total lives in properties.viewCount, so rows older than 90 days are dead.
 * - refresh_tokens: expired rows can never be used again (refresh checks
 *   expiresAt), so rows expired for over 7 days are dead. Kept 7 days past
 *   expiry so abuse investigations retain the rotation chain briefly.
 * - panoramas: the editor uploads the file first and creates the room second,
 *   so a refused or abandoned room leaves a panorama no room points at. Those
 *   rows and their files are dead after a day, which is long enough for an
 *   upload still in progress.
 * - notifications: read rows older than 90 days are dead (the badge counts
 *   unread only). Unread notifications are NEVER deleted here — the user has
 *   not seen them yet.
 * - password_reset_tokens: same 7-days-past-expiry retention as refresh
 *   tokens, so a reset link cannot be replayed long after it died.
 * contact_events are deliberately NOT pruned: owner totals count the rows.
 */
export async function runRetentionCleanup(now = new Date()): Promise<{
  viewsDeleted: number;
  tokensDeleted: number;
  panoramasDeleted: number;
  notificationsDeleted: number;
  passwordResetsDeleted: number;
}> {
  const viewsBefore = new Date(now.getTime() - 90 * 24 * 3600 * 1000);
  const tokensBefore = new Date(now.getTime() - 7 * 24 * 3600 * 1000);
  const [views, tokens, notifications, passwordResets] = await prisma.$transaction([
    prisma.propertyView.deleteMany({ where: { createdAt: { lt: viewsBefore } } }),
    prisma.refreshToken.deleteMany({ where: { expiresAt: { lt: tokensBefore } } }),
    prisma.notification.deleteMany({ where: { readAt: { not: null, lt: viewsBefore } } }),
    prisma.passwordResetToken.deleteMany({ where: { expiresAt: { lt: tokensBefore } } }),
  ]);
  const panoramasDeleted = await pruneOrphanPanoramas(now);
  return {
    viewsDeleted: views.count,
    tokensDeleted: tokens.count,
    panoramasDeleted,
    notificationsDeleted: notifications.count,
    passwordResetsDeleted: passwordResets.count,
  };
}

/** Delete panoramas no room points at, and their files. Returns how many rows went. */
export async function pruneOrphanPanoramas(now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - 24 * 3600 * 1000);
  const used = await prisma.tourScene.findMany({ select: { panoramaId: true } });
  const usedIds = used.map((s) => s.panoramaId);
  const orphans = await prisma.panorama.findMany({
    where: { createdAt: { lt: before }, ...(usedIds.length ? { id: { notIn: usedIds } } : {}) },
    select: { id: true, url: true },
  });
  if (!orphans.length) return 0;
  await prisma.panorama.deleteMany({ where: { id: { in: orphans.map((p) => p.id) } } });
  // The rows are gone either way; a missing file must not fail the cleanup.
  // deleteStoredFile handles both Cloudinary URLs and local /uploads paths.
  await Promise.all(orphans.map((p) => deleteStoredFile(p.url)));
  return orphans.length;
}

/**
 * Run on boot and every 24h; unref'd so it never holds the process open.
 * Local dev / long-running servers only (src/index.ts): on Vercel there is
 * no long-running process, so this never starts there — use the cron
 * endpoint POST /api/v1/admin/maintenance/cleanup instead (see
 * admin.routes.ts and README "Deploy to Vercel").
 */
export function startRetentionSchedule(): void {
  const run = () =>
    runRetentionCleanup()
      .then((r) => {
        const total = r.viewsDeleted + r.tokensDeleted + r.panoramasDeleted + r.notificationsDeleted + r.passwordResetsDeleted;
        if (total > 0) {
          console.log(
            `[maintenance] pruned ${r.viewsDeleted} old views, ${r.tokensDeleted} expired refresh tokens, ` +
              `${r.panoramasDeleted} unused panoramas, ${r.notificationsDeleted} old read notifications, ` +
              `${r.passwordResetsDeleted} expired password-reset tokens`,
          );
        }
      })
      .catch((err) => console.error('[maintenance] cleanup failed', err));
  void run();
  setInterval(run, 24 * 3600 * 1000).unref();
}
