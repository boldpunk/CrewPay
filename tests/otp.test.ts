import { describe, expect, it } from 'vitest';
import { normTime, otpAutoNotes, otpDeviations, otpFilled, otpText, rangeMinutes, sanitizeOtp, type OtpReport } from '../src/calc/otp';

const base: OtpReport = {
  id: 'otp-test-1',
  date: '2026-06-28',
  flightNo: 'XX101',
  route: 'AAA-BBB',
  aircraft: 'A320',
  values: { '1': 'n/a', '3': '21:40', '4': '21:38/21:48', '4A': '10', '13': '22:06/22:32', '17': 'телетрап 1' },
  notes: '',
  updatedAt: '2026-06-28T20:00:00Z',
};

describe('otp', () => {
  it('normalizes times and ranges, also across midnight', () => {
    expect(normTime('2140')).toBe('21:40');
    expect(normTime('9:05')).toBe('09:05');
    expect(normTime('25:00')).toBeNull();
    expect(rangeMinutes('21:38/21:48')).toBe(10);
    expect(rangeMinutes('23:50/00:20')).toBe(30);
    expect(rangeMinutes('n/a')).toBeNull();
  });

  it('no deviations within the norms', () => {
    expect(otpDeviations(base)).toEqual([]);
    expect(otpAutoNotes(base)).toBe('Отклонений по графику движения рейса нет.');
  });

  it('flags cleaning, catering and boarding over the aircraft norm', () => {
    const r = { ...base, values: { ...base.values, '4': '21:30/21:45', '7': '21:40/21:49', '13': '22:00/22:40' } };
    expect(otpDeviations(r).map((d) => d.no)).toEqual(['4', '7', '13']);
    expect(otpAutoNotes(r)).toBe('Отклонение от графика по пунктам 4, 7 и 13. См. Отчёт о рейсе.');
    // A330: уборка 15, кейтеринг 10, посадка 45 — те же времена укладываются.
    expect(otpDeviations({ ...r, aircraft: 'A330' })).toEqual([]);
  });

  it('builds a text report and counts filled items', () => {
    expect(otpFilled(base)).toBe(6);
    const t = otpText(base, 'PETROVA A.');
    expect(t).toContain('28.06.26 · XX101 / AAA-BBB · A320');
    expect(t).toContain('Время — UTC');
    expect(t).toContain('ФИО бп-бригадира: PETROVA A.');
    expect(t).toContain('4. Клининг. Начало/окончание: 21:38/21:48');
    expect(t).toContain('Примечания: Отклонений по графику движения рейса нет.');
  });

  it('sanitizes stored reports', () => {
    expect(sanitizeOtp({ id: 'x' })).toBeNull();
    const s = sanitizeOtp({ ...base, aircraft: 'B737', values: { '4': '21:38/21:48', evil: 'x'.repeat(10) } })!;
    expect(s.aircraft).toBe('');
    expect(s.values).toEqual({ '4': '21:38/21:48' });
  });
});
