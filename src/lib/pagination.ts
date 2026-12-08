import type { Request } from 'express';

export interface PageParams {
  page: number;
  limit: number;
  skip: number;
}

const MAX_PAGE = 100000;

export function pageParams(req: Request, defaultLimit = 12, maxLimit = 50): PageParams {
  // Floor and cap: Infinity / 1e999 / huge pages would overflow Prisma's skip (500).
  const page = Math.min(MAX_PAGE, Math.max(1, Math.floor(Number(req.query.page)) || 1));
  const limit = Math.min(maxLimit, Math.max(1, Math.floor(Number(req.query.limit)) || defaultLimit));
  return { page, limit, skip: (page - 1) * limit };
}

export function paginated<T>(data: T[], total: number, { page, limit }: { page: number; limit: number }) {
  return {
    data,
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
}
