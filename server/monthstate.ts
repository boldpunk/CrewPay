// Состояние месяца на сервере: схема, проверка и итоги. Общие для API сайта и Telegram-бота.
import { z } from 'zod';
import { calculateMonth } from '../src/calc/engine';
import type { Regulation, Settings } from '../src/calc/types';
import { type AppState, sanitize, toMonthInput } from '../src/state';

export const periodSchema = z
  .object({
    category: z.enum(['pilot', 'cabin']),
    positionId: z.string().max(64),
    aircraft: z.number().int().min(-1).max(20),
    hours: z.string().max(20),
    nightHours: z.string().max(20),
    holidayHours: z.string().max(20),
    nightHolidayHours: z.string().max(20),
    deadheadHours: z.string().max(20),
    worked: z.string().max(20),
    statusId: z.string().max(32),
    salary: z.string().max(32),
    rate: z.string().max(32),
    flights: z
      .array(
        z
          .object({
            id: z.string().max(40),
            date: z.string().max(10),
            route: z.string().max(40),
            block: z.string().max(10),
            night: z.string().max(10),
            duty: z.string().max(10),
            dh: z.boolean(),
            dep: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
            depTz: z.number().min(-12).max(14).optional(),
          })
          .strict(),
      )
      .max(200)
      .optional(),
  })
  .strict();

export const stateSchema = z.object({
  norm: z.string().max(20),
  periods: z.array(periodSchema).min(1).max(4),
  extras: z.array(z.object({ title: z.string().max(80), amount: z.string().max(32) })).max(20),
  settings: z.object({ over94Mode: z.enum(['replace', 'additive']), proportionBasis: z.enum(['days', 'hours']) }),
});

export const monthKey = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);

export type MonthState = z.infer<typeof stateSchema>;

/** Итоги считает сервер — им можно доверять в истории, отчётах и в боте. */
export function totalsOf(reg: Regulation, month: string, st: MonthState) {
  const state = sanitize(reg, { ...st, month } as Partial<AppState>);
  const r = calculateMonth(reg, st.settings as Settings, toMonthInput(state));
  if (r.errors.length) return { errors: r.errors };
  return { total: r.total, net: r.net, tax: r.tax, piece: r.piece, time: r.time, extras: r.extras };
}

