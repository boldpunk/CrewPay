import { describe, expect, it } from 'vitest';
import { type OcrPage, nightMinutes, parseFlightLine, parseRoster, parseTz } from '../src/calc/roster';

// Синтетический экран Schedule (как его возвращает OCR): ширина 1290, подписи дат слева.
const page = (lines: [number, string][], dates: [number, string][]): OcrPage => ({
  width: 1290,
  height: 2796,
  lines: lines.map(([y, text]) => ({ y, text })),
  dates: dates.map(([y, text]) => ({ y, text, confidence: 95 })),
});

describe('Ростер Meridian Crew', () => {
  it('часовой пояс в разных написаниях OCR', () => {
    expect(parseTz('5.00')).toBe(5);
    expect(parseTz('500')).toBe(5);
    expect(parseTz('530')).toBe(5.5);
    expect(parseTz('-3.00')).toBe(-3);
    expect(parseTz('x')).toBeNull();
  });

  it('строка рейса', () => {
    expect(parseFlightLine('TAS 14:05 zs5.00 1h 30 min 15:35z500 ALA')).toEqual({
      from: 'TAS', to: 'ALA', dep: '14:05', depTz: 5, arr: '15:35', arrTz: 5, blockMin: 90,
    });
    expect(parseFlightLine('Dec KJA 18:50 z7.00  3h40min  22:30z500 TAS')).toMatchObject({ from: 'KJA', to: 'TAS', blockMin: 220 });
    expect(parseFlightLine('= MED 22:10 z300 5h35min 03:45" z500 TAS')).toMatchObject({ dep: '22:10', depTz: 3, arr: '03:45', blockMin: 335 });
    expect(parseFlightLine('TAS 02:35 z5.00 5h 07:35z400 DXB')).toMatchObject({ blockMin: 300, arrTz: 4 });
    // Наземная работа (дежурство) — не рейс.
    expect(parseFlightLine('05:00 z 7h 12:00 z')).toBeNull();
  });

  it('ночные часы — 22:00–06:00 по Ташкенту, с учётом пояса вылета', () => {
    expect(nightMinutes('14:05', 5, 90)).toBe(0);
    expect(nightMinutes('02:35', 5, 300)).toBe(205); // до 06:00
    expect(nightMinutes('22:10', 3, 335)).toBe(335); // 00:10–05:45 по Ташкенту
    expect(nightMinutes('20:35', 8, 445)).toBe(180); // 17:35–01:00 → 22:00–01:00
  });

  it('даты: подпись по центру блока, пустые дни, переход через Новый год, повторы со скриншотов', () => {
    const a = page(
      [
        [560, 'TAS 14:05 z5.00 1h 30 min 15:35z500 ALA'],
        [935, 'Dec ALA 16:35 z5.00 1h 40 min 18:15z500 TAS'],
        [1795, 'TAS 06:35 z500 6h20min  12:55z300 MED'],
        [2180, '= MED 22:10 z300 5h35min 03:45" z500 TAS'],
      ],
      [[780, 'Sun'], [860, '13'], [950, 'Dec'], [1320, '14'], [1470, '15'], [1625, '16'], [1830, 'Thu'], [1905, '17'], [1995, 'Dec'], [2230, 'Fri'], [2300, '18'], [2395, 'Dec']],
    );
    const b = page(
      [
        [1500, 'TAS 12:40 z500 6h35min  19:15z800 CAN'],
        [2225, 'Fri CAN 20:35 z800 7h25min 04:00" z500 TAS'],
        [2600, 'MED 22:10 z300 5h35min 03:45" z500 TAS'],
      ],
      [[1530, 'Wed'], [1605, '30'], [1700, 'Dec'], [1885, '31'], [2275, 'Fri'], [2340, '01'], [2435, 'lan']],
    );
    const r = parseRoster([a, b, a], '2026-12-13');
    expect(r.map((f) => `${f.date} ${f.from}-${f.to}`)).toEqual([
      '2026-12-13 TAS-ALA',
      '2026-12-13 ALA-TAS',
      '2026-12-17 TAS-MED',
      '2026-12-18 MED-TAS',
      '2026-12-30 TAS-CAN',
      '2027-01-01 CAN-TAS',
      // Рейс внизу второго скриншота без своей подписи — к ближайшей дате (проверяет пользователь).
      '2027-01-01 MED-TAS',
    ]);
    expect(r[3].nightMin).toBe(335);
  });

  it('ростер в начале года: декабрь — прошлого года', () => {
    const p = page([[560, 'TAS 14:05 z5.00 1h 30 min 15:35z500 ALA']], [[860, '30'], [950, 'Dec']]);
    expect(parseRoster([p], '2027-01-05')[0].date).toBe('2026-12-30');
  });
});
