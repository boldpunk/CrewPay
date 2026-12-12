import { describe, expect, it } from 'vitest';
import regJson from '../data/regulation.json';
import { calculateMonth } from '../src/calc/engine';
import { monthOutlook, withExtraHours } from '../src/calc/outlook';
import { DEFAULT_SETTINGS, type MonthInput, type PeriodInput, type Regulation } from '../src/calc/types';

const reg = regJson as Regulation;

function month(p: Partial<PeriodInput>): MonthInput {
  return {
    norm: 22,
    periods: [
      {
        category: 'pilot',
        positionId: 'captain',
        aircraft: 0,
        hours: 30,
        nightHours: 10,
        holidayHours: 0,
        nightHolidayHours: 0,
        deadheadHours: 0,
        worked: 22,
        statusId: 'full',
        salary: 0,
        rate: 1_050_000,
        ...p,
      },
    ],
  };
}

describe('Счётчик месяца и прогноз', () => {
  it('КВС ниже гарантии: ближайший порог — гарантия, прогноз считается от неё', () => {
    const o = monthOutlook(reg, DEFAULT_SETTINGS, month({}));
    const g = reg.pilot.guaranteed.find((x) => x.id === 'captain')!.guaranteedHours;
    expect(o.next).toMatchObject({ kind: 'guarantee', target: g, left: g - 30 });
    expect(o.marks.map((m) => m.kind)).toEqual(['guarantee', 'threshold']);
    expect(o.night).toMatchObject({ target: 50, left: 40 });
    expect(o.result?.net).toBeGreaterThan(0);
    // Шаги прогноза: гарантия + 10 и + 20 ч; каждый добавляет денег.
    expect(o.forecast.map((f) => f.hours)).toEqual([g - 30 + 10, g - 30 + 20]);
    expect(o.forecast[0].net).toBeGreaterThan(0);
    expect(o.forecast[1].net).toBeGreaterThan(o.forecast[0].net);
  });

  it('прогноз совпадает с расчётом месяца с добавленным налётом', () => {
    const input = month({ hours: 70 });
    const o = monthOutlook(reg, DEFAULT_SETTINGS, input);
    const f = o.forecast[0];
    const base = calculateMonth(reg, DEFAULT_SETTINGS, input).net;
    expect(base + f.net).toBeCloseTo(calculateMonth(reg, DEFAULT_SETTINGS, withExtraHours(input, f.hours)).net, 2);
    expect(o.next?.kind).toBe('threshold');
  });

  it('выше 94,5 ч все пороги пройдены', () => {
    const o = monthOutlook(reg, DEFAULT_SETTINGS, month({ hours: 100 }));
    expect(o.next).toBeNull();
    expect(o.marks.length).toBe(2);
  });

  it('нет должности или нормы — только часы, без суммы и прогноза', () => {
    const o = monthOutlook(reg, DEFAULT_SETTINGS, { ...month({}), norm: 0 });
    expect(o.hours).toBe(30);
    expect(o.result).toBeNull();
    expect(o.forecast).toEqual([]);
  });
});
