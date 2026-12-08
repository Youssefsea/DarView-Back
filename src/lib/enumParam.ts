import { ApiError } from './errors';

/** Read an optional single-value enum query param; anything else is a 422 (not a Prisma 500). */
export function enumQuery<T extends string>(value: unknown, allowed: readonly T[], name: string): T | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new ApiError('VALIDATION_ERROR', `Invalid ${name}`, { [name]: [`Must be one of: ${allowed.join(', ')}`] });
  }
  return value as T;
}
