import { describe, expect, it } from 'vitest';
import { parseSearchIntent } from '../src/modules/ai/ai.routes';

describe('parseSearchIntent', () => {
  it('parses decimal millions correctly ("2.5m" is 2,500,000, not 25,000,000)', () => {
    expect(parseSearchIntent('apartment under 2.5m in cairo')).toMatchObject({
      type: 'APARTMENT', maxPrice: 2_500_000, city: 'Cairo',
    });
  });

  it('treats commas as thousands separators', () => {
    expect(parseSearchIntent('villa under 1,500,000')).toMatchObject({ type: 'VILLA', maxPrice: 1_500_000 });
  });

  it('understands Arabic-Indic digits and Arabic units', () => {
    expect(parseSearchIntent('شقة أقل من ٣ مليون للإيجار')).toMatchObject({
      type: 'APARTMENT', maxPrice: 3_000_000, purpose: 'RENT',
    });
  });

  it('extracts rooms in both languages', () => {
    expect(parseSearchIntent('3br flat for sale')).toMatchObject({ rooms: 3, purpose: 'SALE' });
    expect(parseSearchIntent('شقة ٣ غرف')).toMatchObject({ rooms: 3 });
  });
});

describe('parseSearchIntent city words resolve to the names the database stores', () => {
  // The listings store city as 'Cairo', 'Giza', 'New Cairo', 'Sheikh Zayed', 'Alexandria',
  // '6th of October'. The parser returned the visitor's own spelling, and the endpoint filters
  // city with a contains match, so an Arabic city name - the site's primary language - returned
  // zero listings while the AI panel said it had understood the query.
  it('maps Arabic city names to the stored English city', () => {
    expect(parseSearchIntent('شقة في القاهرة')).toMatchObject({ city: 'Cairo' });
    expect(parseSearchIntent('فيلا في الجيزة')).toMatchObject({ city: 'Giza' });
    expect(parseSearchIntent('شقة في الإسكندرية')).toMatchObject({ city: 'Alexandria' });
    expect(parseSearchIntent('شقة في الشيخ زايد')).toMatchObject({ city: 'Sheikh Zayed' });
  });

  it('keeps New Cairo apart from Cairo', () => {
    expect(parseSearchIntent('شقة في القاهرة الجديدة')).toMatchObject({ city: 'New Cairo' });
    expect(parseSearchIntent('apartment in new cairo')).toMatchObject({ city: 'New Cairo' });
  });

  it('maps the October spellings to the stored name', () => {
    expect(parseSearchIntent('شقة في أكتوبر')).toMatchObject({ city: '6th of October' });
    expect(parseSearchIntent('apartment in 6 october')).toMatchObject({ city: '6th of October' });
  });
});
