import type { Regulation } from './types';

const pad = (n: number) => String(n).padStart(2, '0');

export function isNonWorking(reg: Regulation, d: Date): boolean {
  const dow = d.getDay();
  if (dow === 0 || dow === 6) return true;
  const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const ymd = `${d.getFullYear()}-${md}`;
  return reg.paymentDays.publicHolidays.includes(md) || reg.paymentDays.publicHolidays.includes(ymd);
}

/** День выплаты в месяце: не позже `day` (или последнего дня месяца), с переносом на канун, если выходной. */
export function payDate(reg: Regulation, year: number, monthIndex: number, day: number): Date {
  const last = new Date(year, monthIndex + 1, 0).getDate();
  const d = new Date(year, monthIndex, Math.min(day, last));
  while (isNonWorking(reg, d)) d.setDate(d.getDate() - 1);
  return d;
}

/**
 * Сроки выплат за расчётный месяц `ym` ("YYYY-MM"), раздел 4 Положения:
 * оклад — до 15-го, сдельная часть — до 30-го следующего месяца.
 */
export function paymentSchedule(reg: Regulation, ym: string): { salary: Date; piece: Date } | null {
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  if (month < 0 || month > 11) return null;
  const next = new Date(year, month + 1, 1);
  return {
    salary: payDate(reg, next.getFullYear(), next.getMonth(), reg.paymentDays.salaryDay),
    piece: payDate(reg, next.getFullYear(), next.getMonth(), reg.paymentDays.pieceDay),
  };
}

export function formatDate(d: Date): string {
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', weekday: 'short' });
}

/** Рабочих дней в месяце по календарю: пятидневка или шестидневка, без праздников из справочника. */
export function workingDays(reg: Regulation, ym: string, sixDay: boolean): number | null {
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const last = new Date(year, month + 1, 0).getDate();
  let n = 0;
  for (let day = 1; day <= last; day++) {
    const d = new Date(year, month, day);
    const dow = d.getDay();
    if (dow === 0 || (!sixDay && dow === 6)) continue;
    const md = `${pad(month + 1)}-${pad(day)}`;
    if (reg.paymentDays.publicHolidays.includes(md) || reg.paymentDays.publicHolidays.includes(`${year}-${md}`)) continue;
    n++;
  }
  return n;
}

/** Дата YYYY-MM-DD по местному календарю. */
export function isoDay(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export interface Payout {
  kind: 'salary' | 'piece';
  date: Date;
  /** Примерно к выплате: «на руки» делится пропорционально начисленному. */
  net: number;
}

/**
 * Выплаты за месяц по срокам раздела 4: оклад — к 15-му, сдельная часть (и прочие начисления) — к 30-му.
 * Налог удерживается с обеих частей, поэтому «на руки» делится в пропорции начисленного.
 */
export function payouts(reg: Regulation, ym: string, r: { total: number; net: number; time: number; piece: number; extras: number }): Payout[] {
  const s = paymentSchedule(reg, ym);
  if (!s || !(r.total > 0)) return [];
  const share = (x: number) => Math.round((r.net * x) / r.total);
  const salary = share(r.time);
  return [
    { kind: 'salary' as const, date: s.salary, net: salary },
    { kind: 'piece' as const, date: s.piece, net: Math.round(r.net) - salary },
  ].filter((p) => p.net > 0);
}
