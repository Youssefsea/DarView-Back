import { PrismaClient } from '@prisma/client';
import { PrismaNeon } from '@prisma/adapter-neon';
import { neonConfig, Pool } from '@neondatabase/serverless';
import ws from 'ws';

/**
 * True when the URL points at a Neon host. The Neon driver adapter speaks
 * to Neon over WebSocket (no raw TCP), which is what makes Prisma work on
 * Vercel serverless functions, where there is no long-lived connection pool.
 * Any other PostgreSQL (local Docker, the embedded test database) keeps the
 * standard Prisma engine, unchanged.
 */
export function isNeonDatabaseUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    return new URL(url).hostname.endsWith('neon.tech');
  } catch {
    return false;
  }
}

export function createPrismaClient(databaseUrl = process.env.DATABASE_URL): PrismaClient {
  if (isNeonDatabaseUrl(databaseUrl)) {
    // The serverless driver needs a WebSocket constructor in Node.
    neonConfig.webSocketConstructor = ws;
    const pool = new Pool({ connectionString: databaseUrl });
    return new PrismaClient({ adapter: new PrismaNeon(pool) });
  }
  return new PrismaClient();
}

export const prisma = createPrismaClient();
