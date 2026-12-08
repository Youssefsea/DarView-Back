import { Router } from 'express';
import { prisma } from '../../lib/prisma';
import { config } from '../../config';

export const healthRouter = Router();

healthRouter.get('/', async (_req, res) => {
  let db = 'up';
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch {
    db = 'down';
  }
  res.status(db === 'up' ? 200 : 503).json({ status: db === 'up' ? 'ok' : 'degraded', db, version: config.version });
});
