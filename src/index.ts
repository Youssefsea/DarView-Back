import { createApp } from './app';
import { config } from './config';
import { prisma } from './lib/prisma';
import { startRetentionSchedule } from './lib/maintenance';

const app = createApp();

// Local dev / long-running servers only: the interval never runs on Vercel
// (api/index.ts does not import this file). On Vercel, retention cleanup
// runs via POST /api/v1/admin/maintenance/cleanup on a cron schedule.
startRetentionSchedule();

const server = app.listen(config.port, () => {
  console.log(`DarView API v${config.version} listening on http://localhost:${config.port}`);
  console.log(`Swagger UI: http://localhost:${config.port}/api/v1/docs`);
});

async function shutdown(signal: string) {
  console.log(`${signal} received, shutting down`);
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// A rejected promise with no catcher used to be able to take the process down
// silently (or leave it running in an unknown state). Log it and exit so the
// process manager restarts a clean instance.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(1);
  });
});
