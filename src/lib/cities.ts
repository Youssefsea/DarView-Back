/**
 * The cities a listing can be in, keyed by the spellings visitors type, most specific first.
 *
 * Listings store `city` as an English name ('Cairo', 'New Cairo', '6th of October'). Search
 * compared the visitor's own text against that column, so on an Arabic-first site an Arabic city
 * name matched nothing: "شقة في القاهرة" answered zero listings while thousands were in Cairo, and
 * '6 october' never matched the stored '6th of October'. Everything that reads a place name out of
 * free text goes through this table, so the value it hands back is the one the database holds.
 */
export const CITY_ALIASES: [string, string][] = [
  ['new cairo', 'New Cairo'], ['القاهرة الجديدة', 'New Cairo'], ['التجمع', 'New Cairo'],
  ['sheikh zayed', 'Sheikh Zayed'], ['الشيخ زايد', 'Sheikh Zayed'],
  ['6 october', '6th of October'], ['6th of october', '6th of October'],
  ['أكتوبر', '6th of October'], ['اكتوبر', '6th of October'],
  ['alexandria', 'Alexandria'], ['الاسكندرية', 'Alexandria'], ['الإسكندرية', 'Alexandria'],
  ['giza', 'Giza'], ['الجيزة', 'Giza'],
  ['cairo', 'Cairo'], ['القاهرة', 'Cairo'],
];

/** The stored city name a piece of free text names, or undefined when it names none. */
export function matchCity(text: string): string | undefined {
  const lower = String(text ?? '').toLowerCase();
  for (const [word, city] of CITY_ALIASES) if (lower.includes(word)) return city;
  return undefined;
}
