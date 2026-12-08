import type { Request, Response, NextFunction } from 'express';
import { ApiError } from '../lib/errors';
import { config } from '../config';

export function notFoundHandler(_req: Request, res: Response) {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof ApiError) {
    const body: Record<string, unknown> = { code: err.code, message: err.message };
    if (err.details) body.details = err.details;
    return res.status(err.status).json({ error: body });
  }
  // Multer errors (file size etc.)
  const e = err as { code?: string; name?: string; message?: string };
  if (e?.code === 'P2025') {
    // Prisma: record to update/delete not found (stale id, lost race with a delete)
    return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Resource not found' } });
  }
  if (e?.code === 'P2023') {
    // Prisma: malformed value for a column type (e.g. invalid UUID in a path param)
    return res.status(422).json({ error: { code: 'VALIDATION_ERROR', message: 'Malformed identifier' } });
  }
  if (['P1001', 'P1002', 'P1008', 'P1017'].includes(e?.code ?? '') || e?.name === 'PrismaClientInitializationError') {
    // Prisma: database unreachable, timed out or connection closed
    if (config.env !== 'test') console.error('[db unavailable]', e?.code ?? e?.name);
    return res.status(503).set('Retry-After', '5').json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Service temporarily unavailable, please retry' } });
  }
  const be = err as { type?: string };
  if (be?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Malformed JSON body' } });
  }
  if (be?.type === 'entity.too.large') {
    return res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' } });
  }
  if (e?.name === 'MulterError') {
    if (e.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'File too large' } });
    }
    return res.status(422).json({ error: { code: 'VALIDATION_ERROR', message: e.message ?? 'Invalid upload' } });
  }
  if (config.env !== 'test') {
    console.error('[unhandled]', err);
  }
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' } });
}
