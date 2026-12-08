import type { Request, Response, NextFunction } from 'express';
import { ZodSchema, ZodError } from 'zod';
import { ApiError } from './errors';

type Part = 'body' | 'query' | 'params';

/** Validate a request part with a Zod schema; replaces it with the parsed value. */
export function validate(schema: ZodSchema, part: Part = 'body') {
  return (req: Request, _res: Response, next: NextFunction) => {
    try {
      req[part] = schema.parse(req[part]) as never;
      next();
    } catch (err) {
      if (err instanceof ZodError) {
        const details: Record<string, string[]> = {};
        for (const issue of err.issues) {
          const key = issue.path.join('.') || '_';
          (details[key] ??= []).push(issue.message);
        }
        next(ApiError.validation('Invalid request ' + part, details));
      } else {
        next(err);
      }
    }
  };
}

/**
 * Reject an empty PATCH body. Every PATCH schema here is all-optional, so a
 * `{}` body (or one with only unknown keys, which Zod strips) used to reach
 * Prisma as `update({ data: {} })`, which Prisma refuses with a validation
 * error that the error handler does not translate — a 500 for a client
 * mistake. Run after validate() so the check sees the parsed body.
 */
export function rejectEmptyBody(req: Request, _res: Response, next: NextFunction) {
  const body = req.body as unknown;
  if (!body || typeof body !== 'object' || Object.keys(body).length === 0) {
    return next(ApiError.validation('Request body must contain at least one field'));
  }
  next();
}
