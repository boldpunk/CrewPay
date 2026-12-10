import { describe, expect, it } from 'vitest';
import regJson from '../data/regulation.json';
import { availableAircraft, calculateMonth, findPosition } from '../src/calc/engine';
import { num, parseHours } from '../src/calc/format';
import { paymentSchedule } from '../src/calc/paydates';
import { DEFAULT_SETTINGS, type PeriodInput, type Regulation, type Settings } from '../src/calc/types';

// Положение изд. 1, рев. 10 (с 01.03.2026). Колонки табл. 2-1/2-2: А-319/320/321, А-330, Б-757, Б-767, спецрейсы.
const reg = regJson as Regulation;
const A320 = 0;
const A330 = 1;
const B757 = 2;
const B767 = 3;
const SPECIAL = 4;
const S = 1_050_000;

function pilot(overrides: Partial<PeriodInput> = {}): PeriodInput {
  return {
    category: 'pilot',
    positionId: 'pilot-instructor',
    aircraft: A320,
    hours: 60,
    nightHours: 20,
    holidayHours: 0,
    nightHolidayHours: 0,
    deadheadHours: 0,
    worked: 22,
    statusId: 'full',
    salary: 0,
    rate: S,
    ...overrides,
  };
}

function cabin(overrides: Partial<PeriodInput> = {}): PeriodInput {
  return pilot({ category: 'cabin', positionId: 'fa', aircraft: -1, rate: 220_000, ...overrides });
}

function run(p: PeriodInput, settings: Settings = DEFAULT_SETTINGS, norm = 22) {
  return calculateMonth(reg, settings, { norm, periods: [p] });
}

function amounts(p: PeriodInput, settings?: Settings) {
  const r = run(p, settings);
  expect(r.errors).toEqual([]);
  return Object.fromEntries(r.periods[0].lines.map((l) => [l.title, l.amount]));
}

describe('Бортпроводники (разд. 3 — без изменений в рев. 10)', () => {
  it('Бортпроводник-инструктор, 60 ч / 20 ночь → 20 482 000', () => {
    const a = amounts(cabin({ positionId: 'fa-instructor' }));
    expect(a['Налёт до 70 ч']).toBe(17_556_000);
    expect(a['Ночной налёт']).toBe(2_926_000);
    expect(run(cabin({ positionId: 'fa-instructor' })).total).toBe(20_482_000);
  });

  it('Бортпроводник-бригадир, 60 ч / 20 ночь → 17 402 000', () => {
    const a = amounts(cabin({ positionId: 'fa-purser' }));
    expect(a['Налёт до 70 ч']).toBe(14_916_000);
    expect(a['Ночной налёт']).toBe(2_486_000);
    expect(run(cabin({ positionId: 'fa-purser' })).total).toBe(17_402_000);
  });

  it('ступени 70 / 100 ч и санитарная норма (п. 3.8, 3.8.1, 3.11)', () => {
    const r = run(cabin({ hours: 110, nightHours: 0 }));
    const byRef = Object.fromEntries(r.periods[0].lines.map((l) => [l.ref, l.amount]));
    expect(byRef['п. 3.8']).toBe(220_000 * 70);
    expect(byRef['п. 3.8.1']).toBeCloseTo(220_000 * 0.65 * 30, 4);
    expect(byRef['п. 3.11']).toBeCloseTo(220_000 * 2 * 10, 4);
  });

  it('должности п. 3.5 — налёт до 30 ч в окладе, сдельной части нет', () => {
    const r = run(cabin({ positionId: 'fa-methodist', hours: 35, nightHours: 0, salary: 4_000_000 }));
    expect(r.piece).toBe(0);
    expect(r.total).toBe(4_000_000);
    expect(r.warnings.length).toBe(1);
  });

  it('фиксированный оклад: старший бортпроводник-инструктор, CRM, инспектор', () => {
    for (const id of ['fa-senior-instructor', 'fa-crm', 'fa-quality-inspector', 'cabin-management']) {
      const r = run(cabin({ positionId: id, salary: 5_000_000 }));
      expect(r.errors).toEqual([]);
      expect(r.piece).toBe(0);
    }
  });
});

describe('Пилоты: гарантированный налёт (п. 2.8–2.10, табл. 2-1, 2-2)', () => {
  it('Пилот-инструктор, А-320, 60 ч / 20 ночь: гарантия 60 ч + гарантированная ночь 50 ч → 74 970 000', () => {
    const a = amounts(pilot());
    expect(a['Гарантированный налёт']).toBe(S * 0.84 * 60);
    expect(a['Гарантированное ночное время']).toBe(S * 0.84 * 0.5 * 50);
    expect(a['Сверх гарантии']).toBeUndefined();
    expect(run(pilot()).total).toBe(74_970_000);
  });

  it('Пилот-инструктор, А-320, 90 ч: сверх гарантии по 2-2 (1,65) → 126 945 000', () => {
    const a = amounts(pilot({ hours: 90 }));
    expect(a['Сверх гарантии']).toBe(S * 1.65 * 30);
    expect(run(pilot({ hours: 90 })).total).toBe(126_945_000);
  });

  it('Пилот-инструктор на спецрейсах: гарантия 75 ч, коэф. 0,90 → 94 500 000', () => {
    const a = amounts(pilot({ aircraft: SPECIAL }));
    expect(a['Гарантированный налёт']).toBe(S * 0.9 * 75);
    expect(run(pilot({ aircraft: SPECIAL })).total).toBe(94_500_000);
  });

  it('КВС А-330, 60 ч / 60 ночь: ночь сверх 50 ч × 0,5 (п. 2.12) → 52 080 000', () => {
    const p = pilot({ positionId: 'captain', aircraft: A330, nightHours: 60 });
    const a = amounts(p);
    expect(a['Гарантированный налёт']).toBe(20_475_000);
    expect(a['Гарантированное ночное время']).toBe(10_237_500);
    expect(a['Ночное время сверх 50 ч']).toBe(2_047_500);
    expect(a['Сверх гарантии']).toBe(19_320_000);
    expect(run(p).total).toBe(52_080_000);
  });

  it('свыше 94,5 ч: ×2,0 к коэф. 2-2 заменяет оплату сверх гарантии (по умолчанию)', () => {
    const p = pilot({ positionId: 'captain', hours: 100, nightHours: 0 });
    const a = amounts(p);
    expect(a['Сверх гарантии']).toBeCloseTo(S * 1.72 * 44.5, 4);
    expect(a['Свыше 94,5 ч']).toBeCloseTo(S * 2 * 1.72 * 5.5, 4);
  });

  it('свыше 94,5 ч: режим «доплата поверх»', () => {
    const p = pilot({ positionId: 'captain', hours: 100, nightHours: 0 });
    const a = amounts(p, { ...DEFAULT_SETTINGS, over94Mode: 'additive' });
    expect(a['Сверх гарантии']).toBeCloseTo(S * 1.72 * 50, 4);
    expect(a['Свыше 94,5 ч (доплата)']).toBeCloseTo(S * 2 * 1.72 * 5.5, 4);
  });

  it('ровно 94,5 ч — без доплаты п. 2.14', () => {
    const r = run(pilot({ positionId: 'captain', hours: 94.5, nightHours: 0 }));
    expect(r.periods[0].lines.some((l) => l.ref === 'п. 2.14')).toBe(false);
  });

  it('праздничные часы — ×1 по коэф. 2-1; ночь в праздник не идёт в ночные', () => {
    const p = pilot({ positionId: 'captain', hours: 70, nightHours: 60, holidayHours: 10, nightHolidayHours: 5 });
    const a = amounts(p);
    expect(a['Праздничный налёт (доплата)']).toBe(S * 0.37 * 10);
    // ночь без праздничной: 55 ч → сверх гарантии 5 ч
    expect(a['Ночное время сверх 50 ч']).toBe(S * 0.37 * 0.5 * 5);
  });

  it('гарантия и гарантированная ночь пропорциональны отработанному времени', () => {
    const a = amounts(pilot({ positionId: 'captain', worked: 11, hours: 30, nightHours: 0 }));
    expect(a['Гарантированный налёт']).toBe(S * 0.37 * 25);
    expect(a['Гарантированное ночное время']).toBe(S * 0.37 * 0.5 * 25);
    expect(a['Сверх гарантии']).toBe(S * 1.72 * 5);
  });

  it('статусы: до допуска (ставка ×0,5), ввод в строй (оклад и ставка ×0,5), переподготовка (оклад ×0,2)', () => {
    const base = { positionId: 'captain', nightHours: 0, salary: 10_000_000 };
    const before = run(pilot({ ...base, statusId: 'before' }));
    expect(before.piece).toBe((S / 2) * 0.37 * 50 + (S / 2) * 0.37 * 0.5 * 50 + (S / 2) * 1.72 * 10);
    expect(before.time).toBe(10_000_000);
    expect(run(pilot({ ...base, statusId: 'intro' })).time).toBe(5_000_000);
    const retr = run(pilot({ ...base, statusId: 'retraining' }));
    expect(retr.time).toBe(2_000_000);
    expect(retr.piece).toBe(S * 0.37 * 50 + S * 0.37 * 0.5 * 50 + S * 1.72 * 10);
  });

  it('налёт 0 ч — гарантия не выплачивается (п. 2.9), оклад платится', () => {
    const r = run(pilot({ hours: 0, nightHours: 0, salary: 8_000_000 }));
    expect(r.piece).toBe(0);
    expect(r.total).toBe(8_000_000);
  });

  it('прочерк в табл. 2-1 — ошибка', () => {
    expect(run(pilot({ aircraft: A330 })).errors.length).toBe(1);
    expect(run(pilot({ positionId: 'pilot-examiner', aircraft: B757 })).errors.length).toBe(1);
  });

  it('доступные типы ВС фильтруются по прочеркам', () => {
    const av = (id: string) => availableAircraft(reg, findPosition(reg, 'pilot', id));
    expect(av('pilot-examiner')).toEqual([A320, B767]);
    expect(av('pilot-instructor')).toEqual([A320, B767, SPECIAL]);
    expect(av('captain')).toEqual([A320, A330, B757, B767]);
    expect(av('technical-pilot')).toEqual([A320, B767]);
  });

  it('предупреждение МРОТ до допуска', () => {
    const r = run(pilot({ positionId: 'first-officer', statusId: 'before', worked: 1, hours: 1, nightHours: 0 }));
    expect(r.total).toBeGreaterThan(0);
    expect(r.warnings.some((w) => w.includes('МРОТ'))).toBe(true);
  });
});

describe('Пилоты: технические, методисты, инспекторы, CRM — гарантия 20 ч (п. 2.9)', () => {
  it('оплачивается гарантия при любом фактическом налёте → S × 3,40 × 20', () => {
    const r = run(pilot({ positionId: 'technical-pilot', hours: 5, nightHours: 0 }));
    expect(r.errors).toEqual([]);
    expect(r.piece).toBe(S * 3.4 * 20);
    expect(r.warnings).toEqual([]);
  });

  it('гарантия пропорциональна отработанному времени, сверх гарантии не оплачивается', () => {
    expect(run(pilot({ positionId: 'pilot-inspector', worked: 11, hours: 40, nightHours: 0 })).piece).toBe(S * 3.4 * 10);
  });

  it('налёт 0 ч — 0', () => {
    expect(run(pilot({ positionId: 'pilot-crm', hours: 0, nightHours: 0 })).piece).toBe(0);
  });
});

describe('Валидации', () => {
  it('N + F − (ночь в праздник) ≤ H', () => {
    expect(run(pilot({ hours: 10, nightHours: 6, holidayHours: 6 })).errors.length).toBeGreaterThan(0);
    expect(run(pilot({ hours: 10, nightHours: 6, holidayHours: 6, nightHolidayHours: 2 })).errors).toEqual([]);
  });

  it('отработано > нормы — ошибка', () => {
    expect(run(pilot({ worked: 23 })).errors.length).toBe(1);
  });

  it('перевод в течение месяца (п. 2.17): сумма двух расчётов', () => {
    const r = calculateMonth(reg, DEFAULT_SETTINGS, {
      norm: 22,
      periods: [
        pilot({ positionId: 'first-officer', worked: 11, hours: 30, nightHours: 0 }),
        pilot({ positionId: 'captain', worked: 11, hours: 30, nightHours: 0 }),
      ],
    });
    expect(r.errors).toEqual([]);
    const fo = S * 0.15 * 25 + S * 0.15 * 0.5 * 25 + S * 1.03 * 5;
    const cpt = S * 0.37 * 25 + S * 0.37 * 0.5 * 25 + S * 1.72 * 5;
    expect(r.total).toBe(Math.round(fo + cpt));
    expect(r.total).toBe(34_912_500);
  });

  it('итог — до тийинов, как в расчётном листке', () => {
    const r = run(cabin({ hours: 0.1, nightHours: 0, rate: 220_005 }));
    expect(r.periods[0].lines[0].amount).toBeCloseTo(22_000.5, 6);
    expect(r.total).toBe(22_000.5);
  });
});

describe('Форматирование и ввод', () => {
  it('разделитель тысяч — пробел', () => {
    expect(num(63_787_500)).toBe('63 787 500');
    expect(num(1234.5)).toBe('1 234,5');
  });
  it('часы: десятичные и чч:мм', () => {
    expect(parseHours('65,5')).toBe(65.5);
    expect(parseHours('65.5')).toBe(65.5);
    expect(parseHours('65:30')).toBe(65.5);
    expect(parseHours('')).toBe(0);
    expect(parseHours('abc')).toBeNaN();
  });
});

describe('Сроки выплат', () => {
  it('сентябрь 2026 → оклад 15.10 (чт), сдельная 30.10 (пт)', () => {
    const s = paymentSchedule(reg, '2026-09')!;
    expect(s.salary.toDateString()).toBe(new Date(2026, 9, 15).toDateString());
    expect(s.piece.toDateString()).toBe(new Date(2026, 9, 30).toDateString());
  });
  it('выходной переносится на канун; февраль без 30-го', () => {
    // Январь 2027 → февраль 2027: 15.02 — пн; 28.02 — вс → 26.02 (пт)
    const s = paymentSchedule(reg, '2027-01')!;
    expect(s.salary.toDateString()).toBe(new Date(2027, 1, 15).toDateString());
    expect(s.piece.toDateString()).toBe(new Date(2027, 1, 26).toDateString());
  });
});

describe('Сверка с реальным расчётным листком (август 2026, бортпроводник-инструктор)', () => {
  // Норма 25 дн., отработано 23, оклад 9 500 000; налёт 56,2 ч, ночь 0,79 ч,
  // Dead Head 6,9 ч фактически (в листке — 3,45 оплачиваемых часа, «50%»),
  // надбавка и медосмотр — суммами из листка.
  const r = calculateMonth(reg, DEFAULT_SETTINGS, {
    norm: 25,
    periods: [
      cabin({
        positionId: 'fa-instructor',
        hours: 56.2,
        nightHours: 0.79,
        deadheadHours: 6.9,
        worked: 23,
        salary: 9_500_000,
      }),
    ],
    extras: [
      { title: 'Надбавка', amount: 1_852_718.49 },
      { title: 'Медицинский осмотр', amount: 2_671_132.14 },
    ],
  });
  const byTitle = Object.fromEntries(r.periods[0].lines.map((l) => [l.title, l.amount]));

  it('построчно совпадает с листком', () => {
    expect(r.errors).toEqual([]);
    expect(byTitle['Должностной оклад']).toBe(8_740_000);
    expect(byTitle['Налёт до 70 ч']).toBe(16_444_120);
    expect(byTitle['Ночной налёт']).toBe(115_577);
    expect(byTitle['Перелёт Dead Head (50 %)']).toBe(1_009_470);
    expect(r.extras).toBe(4_523_850.63);
  });

  it('начислено, НДФЛ, ИНПС и к выплате совпадают до тийина', () => {
    expect(r.total).toBe(30_833_017.63);
    expect(r.tax).toBe(3_699_962.12);
    expect(r.inps).toBe(30_833.02);
    expect(r.net).toBe(27_133_055.51);
  });
});

describe('Dead Head и прочие начисления', () => {
  it('пилот: Dead Head по коэф. табл. 2-2 × 50 % (п. 2.15)', () => {
    const r = run(pilot({ positionId: 'captain', deadheadHours: 4 }));
    expect(r.periods[0].lines.find((l) => l.ref === 'п. 2.15')!.amount).toBeCloseTo(S * 1.72 * 4 * 0.5, 4);
  });
  it('технический пилот: Dead Head справочно (в табл. 2-2 прочерк)', () => {
    const r = run(pilot({ positionId: 'pilot-inspector', hours: 25, nightHours: 0, deadheadHours: 4 }));
    expect(r.periods[0].lines.find((l) => l.ref === 'п. 2.15')!.amount).toBe(0);
  });
  it('отрицательная надбавка — ошибка', () => {
    const r = calculateMonth(reg, DEFAULT_SETTINGS, {
      norm: 22,
      periods: [pilot()],
      extras: [{ title: 'Надбавка', amount: -5 }],
    });
    expect(r.errors.length).toBe(1);
  });
});
