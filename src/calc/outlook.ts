import { calculateMonth } from './engine';
import type { Hint, MonthInput, MonthResult, Regulation, Settings } from './types';

/** Порог налёта на шкале месяца: гарантия, 94,5 ч (пилоты) или 80/100 ч (бортпроводники). */
export interface Mark {
  label: string;
  target: number;
  kind: NonNullable<Hint['kind']>;
}

export interface Outlook {
  /** Налёт, ночные — часы месяца (все периоды). */
  hours: number;
  nightHours: number;
  /** Пороги налёта последнего периода по возрастанию (без ночного). */
  marks: Mark[];
  /** Ближайший ещё не достигнутый порог. */
  next: (Mark & { left: number }) | null;
  /** Ночной порог (гарантированные ночные часы), если есть. */
  night: (Mark & { left: number }) | null;
  /** Расчёт месяца; null — данных не хватает (нет должности, нормы, ставки). */
  result: MonthResult | null;
  /** Прогноз: ещё N часов налёта → столько добавится к выплате. */
  forecast: { hours: number; net: number; total: number }[];
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Тот же месяц с дополнительным налётом в последнем периоде. */
export function withExtraHours(input: MonthInput, extra: number): MonthInput {
  const periods = input.periods.map((p, i) => (i === input.periods.length - 1 ? { ...p, hours: round2(p.hours + extra) } : p));
  return { ...input, periods };
}

/** Сводка для счётчика месяца и прогноза. Шаги прогноза по умолчанию: до ближайшего порога, +10 и +20 ч. */
export function monthOutlook(reg: Regulation, settings: Settings, input: MonthInput): Outlook {
  const hours = round2(input.periods.reduce((s, p) => s + p.hours, 0));
  const nightHours = round2(input.periods.reduce((s, p) => s + p.nightHours, 0));
  const result = calculateMonth(reg, settings, input);
  const ok = !result.errors.length;
  const last = result.periods.at(-1);
  const lastHours = input.periods.at(-1)?.hours ?? 0;
  const lastNight = input.periods.at(-1) ? input.periods.at(-1)!.nightHours - input.periods.at(-1)!.nightHolidayHours : 0;
  const hints = (ok ? last?.hints ?? [] : []).filter((h): h is Hint & { target: number; kind: Mark['kind'] } => h.target != null && h.kind != null);
  const marks = hints
    .filter((h) => h.kind !== 'night')
    .map((h) => ({ label: h.kind === 'guarantee' ? 'Гарантия' : `${fmt(h.target)} ч`, target: h.target, kind: h.kind }))
    .sort((a, b) => a.target - b.target);
  const nextMark = marks.find((m) => m.target > lastHours);
  const nightHint = hints.find((h) => h.kind === 'night');

  const steps = new Set<number>();
  if (ok && lastHours > 0) {
    // Ниже гарантии лишний налёт не добавляет денег: считаем от неё.
    const g = marks.find((m) => m.kind === 'guarantee' && m.target > lastHours);
    const base = g ? Math.ceil((g.target - lastHours) * 2) / 2 : 0;
    if (!g && nextMark) {
      const left = Math.ceil((nextMark.target - lastHours) * 2) / 2;
      if (left > 0 && left <= 30) steps.add(left);
    }
    steps.add(base + 10);
    steps.add(base + 20);
  }
  const forecast = [...steps]
    .sort((a, b) => a - b)
    .slice(0, 3)
    .map((h) => {
      const r = calculateMonth(reg, settings, withExtraHours(input, h));
      return { hours: h, net: round2(r.net - result.net), total: round2(r.total - result.total) };
    })
    .filter((f) => f.net > 0);

  return {
    hours,
    nightHours,
    marks,
    next: nextMark ? { ...nextMark, left: round2(nextMark.target - lastHours) } : null,
    night: nightHint
      ? { label: 'Ночь', target: nightHint.target, kind: 'night', left: round2(Math.max(0, nightHint.target - lastNight)) }
      : null,
    result: ok ? result : null,
    forecast,
  };
}

function fmt(n: number): string {
  return String(round2(n)).replace('.', ',');
}
