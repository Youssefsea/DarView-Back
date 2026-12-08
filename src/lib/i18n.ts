import type { Request } from 'express';

export type Lang = 'ar' | 'en';

export function langOf(req: Request): Lang {
  const header = req.headers['accept-language'] ?? '';
  return /(^|,)en/i.test(header) && !/(^|,)ar/i.test(header) ? 'en' : 'ar';
}

/** Pick the localized variant of a { ar, en } pair. */
export function pick(pair: { ar: string; en: string }, lang: Lang): string {
  return pair[lang] || pair.en || pair.ar;
}
