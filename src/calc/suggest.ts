import { type FlightForm, normalizeRoute, validRoute } from './flights';

export interface Suggestion {
  flight: FlightForm;
  /** Почему предлагаем: обратно на базу или частый рейс. */
  reason: 'return' | 'frequent';
  /** Где сейчас экипаж (аэропорт прилёта последнего рейса). */
  at: string;
  /** Дата последнего рейса. */
  lastDate: string;
}

/** Последний известный рейс по каждому маршруту — источник времени для подсказок. */
export function routeTimes(flights: FlightForm[]): Map<string, FlightForm> {
  const mem = new Map<string, FlightForm>();
  for (const f of [...flights].sort((a, b) => a.date.localeCompare(b.date))) {
    const r = normalizeRoute(f.route);
    if (validRoute(r) && f.block.trim()) mem.set(r, f);
  }
  return mem;
}

/** Домашний аэропорт — откуда чаще всего вылетаем. */
export function homeBase(flights: FlightForm[]): string {
  const n = new Map<string, number>();
  for (const f of flights) {
    const r = normalizeRoute(f.route);
    if (validRoute(r)) n.set(r.split('-')[0], (n.get(r.split('-')[0]) ?? 0) + 1);
  }
  return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'TAS';
}

/**
 * Какой рейс, скорее всего, следующий: из командировки — обратно на базу,
 * с базы — самый частый маршрут за 90 дней. Время — из последнего такого же рейса.
 */
export function nextLikely(flights: FlightForm[], today: string): Suggestion | null {
  const all = flights
    .filter((f) => validRoute(normalizeRoute(f.route)) && f.block.trim() && f.date <= today)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (!all.length) return null;
  const mem = routeTimes(all);
  const home = homeBase(all);
  const last = all[all.length - 1];
  const at = normalizeRoute(last.route).split('-').at(-1)!;
  if (at !== home) {
    const back = mem.get(`${at}-${home}`) ?? [...mem.values()].reverse().find((f) => normalizeRoute(f.route).startsWith(`${at}-`));
    if (back) return { flight: back, reason: 'return', at, lastDate: last.date };
  }
  const since = new Date(Date.parse(`${today}T00:00:00Z`) - 90 * 864e5).toISOString().slice(0, 10);
  const freq = new Map<string, number>();
  for (const f of all) {
    const r = normalizeRoute(f.route);
    if (f.date >= since && r.startsWith(`${at}-`) && !f.dh) freq.set(r, (freq.get(r) ?? 0) + 1);
  }
  const top = [...freq.entries()].sort((a, b) => b[1] - a[1])[0];
  return top ? { flight: mem.get(top[0])!, reason: 'frequent', at, lastDate: last.date } : null;
}
