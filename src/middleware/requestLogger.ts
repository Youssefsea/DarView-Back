import type { Request, Response, NextFunction } from 'express';
import { config } from '../config';

/**
 * Minimal request log: method, path, status, duration. stdout only, no
 * dependency, skipped in the test env so the suite output stays readable.
 * There used to be no request logging at all, so a production incident left
 * nothing to reconstruct it from.
 */
export function requestLogger(req: Request, res: Response, next: NextFunction) {
  if (config.env === 'test') return next();
  const started = Date.now();
  res.on('finish', () => {
    console.log(`[http] ${req.method} ${req.originalUrl} ${res.statusCode} ${Date.now() - started}ms`);
  });
  next();
}
