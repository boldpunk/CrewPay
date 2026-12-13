// Логика Telegram-бота без Telegram: привязка аккаунта, рейсы, итоги месяца.
// Бот (server/telegram.ts) только переводит сообщения в эти вызовы и обратно.
import { randomBytes } from 'node:crypto';
import { and, desc, eq, gt, isNotNull, lt, ne, or, isNull } from 'drizzle-orm';
import { calculateMonth } from '../src/calc/engine';
import { type FlightForm, type FlightTotals, parseQuickLine, summarizeFlights } from '../src/calc/flights';
import { type Outlook, monthOutlook } from '../src/calc/outlook';
import { isoDay, paymentSchedule, workingDays } from '../src/calc/paydates';
import type { MonthResult, Regulation, Settings } from '../src/calc/types';
import { DEFAULT_SETTINGS } from '../src/calc/types';
import { type AppState, sanitize, syncFlightsToPeriod, toMonthInput } from '../src/state';
import type { DB } from './db';
import { type MonthState, stateSchema, totalsOf } from './monthstate';
import { accessOf, planOf } from './plan';
import { months, telegramLinks, users } from './schema';

const TZ = 'Asia/Tashkent';
const LINK_TTL_MS = 15 * 60_000;
const MAX_FLIGHTS = 200;

/** Сегодня по Ташкенту: YYYY-MM-DD. */
export function today(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export const currentMonth = (now = new Date()) => today(now).slice(0, 7);

export function shiftMonth(ym: string, delta: number): string {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

const MONTHS = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
export function monthName(ym: string): string {
  const [y, m] = ym.split('-').map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}

// ---------- привязка ----------

/** Одноразовый код для ссылки t.me/<бот>?start=<код>; прежние коды пользователя гаснут. */
export async function createLinkCode(db: DB, userId: string): Promise<string> {
  const code = randomBytes(12).toString('base64url');
  await db.delete(telegramLinks).where(eq(telegramLinks.userId, userId));
  await db.delete(telegramLinks).where(lt(telegramLinks.expiresAt, new Date()));
  await db.insert(telegramLinks).values({ code, userId, expiresAt: new Date(Date.now() + LINK_TTL_MS) });
  return code;
}

export type BotUser = NonNullable<Awaited<ReturnType<typeof userByTelegram>>>;

const userCols = {
  id: users.id,
  email: users.email,
  name: users.name,
  status: users.status,
  proUntil: users.proUntil,
  proSource: users.proSource,
  telegramId: users.telegramId,
  remindHour: users.remindHour,
  monthlyOn: users.monthlyOn,
};

/** Погасить код: Telegram привязывается к аккаунту (один Telegram — один аккаунт). */
export async function redeemLinkCode(db: DB, code: string, tg: { id: number; username?: string }) {
  if (!/^[\w-]{8,64}$/.test(code)) return null;
  const [link] = await db
    .select()
    .from(telegramLinks)
    .where(and(eq(telegramLinks.code, code), gt(telegramLinks.expiresAt, new Date())))
    .limit(1);
  if (!link) return null;
  await db.delete(telegramLinks).where(eq(telegramLinks.code, code));
  await db.update(users).set({ telegramId: null, telegramUsername: null }).where(eq(users.telegramId, tg.id));
  await db.update(users).set({ telegramId: tg.id, telegramUsername: tg.username ?? null }).where(eq(users.id, link.userId));
  return userByTelegram(db, tg.id);
}

export async function unlinkTelegram(db: DB, userId: string) {
  await db.update(users).set({ telegramId: null, telegramUsername: null }).where(eq(users.id, userId));
}

export async function userByTelegram(db: DB, telegramId: number) {
  const [u] = await db.select(userCols).from(users).where(eq(users.telegramId, telegramId)).limit(1);
  return u ?? null;
}

export function botAccess(admins: Set<string>, u: BotUser) {
  return { access: accessOf(admins, u), plan: planOf(admins, u) };
}

// ---------- месяц ----------

export interface StoredMonth {
  state: MonthState;
  payslipId: string | null;
  exists: boolean;
}

export async function loadMonth(db: DB, userId: string, month: string): Promise<StoredMonth | null> {
  const [row] = await db
    .select({ state: months.state, payslipId: months.payslipId })
    .from(months)
    .where(and(eq(months.userId, userId), eq(months.month, month)))
    .limit(1);
  if (!row) return null;
  const parsed = stateSchema.safeParse(row.state);
  return parsed.success ? { state: parsed.data, payslipId: row.payslipId, exists: true } : null;
}

/**
 * Месяца ещё нет — берём должность, тип ВС, оклад и ставку из последнего сохранённого,
 * налёт и рейсы — пустые; норма — по производственному календарю шестидневки.
 */
export async function templateMonth(db: DB, reg: Regulation, userId: string, month: string): Promise<StoredMonth | null> {
  const [last] = await db
    .select({ state: months.state })
    .from(months)
    .where(eq(months.userId, userId))
    .orderBy(desc(months.month))
    .limit(1);
  if (!last) return null;
  const parsed = stateSchema.safeParse(last.state);
  if (!parsed.success) return null;
  const src = parsed.data;
  const p = src.periods[src.periods.length - 1];
  const norm = workingDays(reg, month, true);
  return {
    exists: false,
    payslipId: null,
    state: {
      norm: norm ? String(norm) : src.norm,
      periods: [
        {
          ...p,
          hours: '',
          nightHours: '',
          holidayHours: '',
          nightHolidayHours: '',
          deadheadHours: '',
          worked: '',
          flights: [],
        },
      ],
      extras: [],
      settings: src.settings ?? { ...DEFAULT_SETTINGS },
    },
  };
}

export async function saveMonth(db: DB, reg: Regulation, userId: string, month: string, m: StoredMonth) {
  const state = stateSchema.parse(m.state);
  const totals = totalsOf(reg, month, state);
  const values = {
    state,
    totals: 'errors' in totals ? { total: 0, net: 0, tax: 0, piece: 0, time: 0, extras: 0, errors: totals.errors } : totals,
    payslipId: m.payslipId,
    updatedAt: new Date(),
  };
  await db
    .insert(months)
    .values({ userId, month, ...values })
    .onConflictDoUpdate({ target: [months.userId, months.month], set: values });
}

export interface MonthView {
  month: string;
  flights: FlightForm[];
  totals: FlightTotals;
  result: MonthResult;
  position: string;
  outlook: Outlook;
}

export function viewMonth(reg: Regulation, month: string, st: MonthState): MonthView {
  const state = sanitize(reg, { ...st, month } as Partial<AppState>);
  const flights = st.periods.flatMap((p) => p.flights ?? []).sort((a, b) => a.date.localeCompare(b.date));
  return {
    month,
    flights,
    totals: summarizeFlights(reg, month, flights),
    result: calculateMonth(reg, st.settings as Settings, toMonthInput(state)),
    position: st.periods[st.periods.length - 1].positionId,
    outlook: monthOutlook(reg, st.settings as Settings, toMonthInput(state)),
  };
}

// ---------- рейсы ----------

export interface AddResult {
  added: { month: string; flights: FlightForm[] }[];
  /** Строки, которые не удалось разобрать, с причиной. */
  rejected: { line: string; reason: string }[];
  /** Месяцы, для которых нет ни одного сохранённого расчёта. */
  needSetup: boolean;
}

const newId = () => randomBytes(6).toString('base64url');

/** Одна или несколько строк вида «05.12 TAS-DXB 6:00 3:02 9:42» → рейсы в соответствующие месяцы. */
export async function addFlightsFromText(db: DB, reg: Regulation, userId: string, text: string, now = new Date()): Promise<AddResult> {
  const res: AddResult = { added: [], rejected: [], needSetup: false };
  const byMonth = new Map<string, FlightForm[]>();
  const cur = currentMonth(now);
  for (const raw of text.split(/\n+/).map((l) => l.trim()).filter(Boolean)) {
    const q = parseQuickLine(raw, cur);
    if (!q) {
      res.rejected.push({ line: raw, reason: 'не понял строку' });
      continue;
    }
    if (!q.block) {
      res.rejected.push({ line: raw, reason: 'нет полётного времени (например, 6:00)' });
      continue;
    }
    const date = q.date ?? today(now);
    const f: FlightForm = { id: newId(), date, route: q.route, block: q.block, night: q.night, duty: q.duty, dh: q.dh };
    const issue = summarizeFlights(reg, date.slice(0, 7), [f]).issues.find((i) => i.severity === 'error');
    if (issue) {
      res.rejected.push({ line: raw, reason: issue.message.toLowerCase() });
      continue;
    }
    const list = byMonth.get(date.slice(0, 7)) ?? [];
    list.push(f);
    byMonth.set(date.slice(0, 7), list);
  }
  for (const [month, flights] of byMonth) {
    const m = (await loadMonth(db, userId, month)) ?? (await templateMonth(db, reg, userId, month));
    if (!m) {
      res.needSetup = true;
      for (const f of flights) res.rejected.push({ line: `${f.date} ${f.route}`, reason: 'сначала сохраните расчёт на сайте' });
      continue;
    }
    const p = m.state.periods[m.state.periods.length - 1];
    p.flights = [...(p.flights ?? []), ...flights].slice(0, MAX_FLIGHTS);
    syncFlightsToPeriod(reg, month, p as Parameters<typeof syncFlightsToPeriod>[2]);
    await saveMonth(db, reg, userId, month, m);
    res.added.push({ month, flights });
  }
  return res;
}

/** Последний рейс по каждому маршруту — чтобы подставлять время (обратный рейс, повтор). */
export async function routeMemory(db: DB, userId: string): Promise<Map<string, FlightForm>> {
  const rows = await db.select({ state: months.state }).from(months).where(eq(months.userId, userId));
  const all = rows
    .flatMap((r) => ((r.state as MonthState).periods ?? []).flatMap((p) => p.flights ?? []))
    .filter((f) => f.route && f.block)
    .sort((a, b) => a.date.localeCompare(b.date));
  const mem = new Map<string, FlightForm>();
  for (const f of all) mem.set(f.route.toUpperCase(), f);
  return mem;
}

/** Удалить рейсы по id (кнопка «Отменить» или удаление из списка). */
export async function removeFlights(db: DB, reg: Regulation, userId: string, month: string, ids: string[]): Promise<number> {
  const m = await loadMonth(db, userId, month);
  if (!m) return 0;
  let removed = 0;
  for (const p of m.state.periods) {
    const before = p.flights?.length ?? 0;
    p.flights = (p.flights ?? []).filter((f) => !ids.includes(f.id));
    removed += before - p.flights.length;
    syncFlightsToPeriod(reg, month, p as Parameters<typeof syncFlightsToPeriod>[2]);
  }
  if (removed) await saveMonth(db, reg, userId, month, m);
  return removed;
}

// ---------- уведомления ----------

/** Час по Ташкенту (0–23). */
export function hourIn(now = new Date()): number {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(now));
}

export async function setNotify(db: DB, userId: string, v: { remindHour?: number | null; monthlyOn?: boolean }) {
  await db.update(users).set(v).where(eq(users.id, userId));
}

/** Все рейсы пользователя за все месяцы. */
export async function userFlights(db: DB, userId: string): Promise<FlightForm[]> {
  const rows = await db.select({ state: months.state }).from(months).where(eq(months.userId, userId));
  return rows.flatMap((r) => ((r.state as MonthState).periods ?? []).flatMap((p) => p.flights ?? []));
}

/**
 * Забрать пользователей, которым пора напомнить о рейсе (час совпал, сегодня ещё не напоминали).
 * Отметка ставится сразу — повторный запуск или второй экземпляр сервера не продублирует сообщение.
 */
export async function claimReminders(db: DB, now = new Date()) {
  const day = today(now);
  return db
    .update(users)
    .set({ remindSent: day })
    .where(and(isNotNull(users.telegramId), eq(users.remindHour, hourIn(now)), or(isNull(users.remindSent), ne(users.remindSent, day))))
    .returning(userCols);
}

/** 1-го числа с 10:00 — итог прошлого месяца (один раз). */
export async function claimMonthly(db: DB, now = new Date()) {
  const d = today(now);
  if (!d.endsWith('-01') || hourIn(now) < 10) return [];
  const prev = shiftMonth(d.slice(0, 7), -1);
  const rows = await db
    .update(users)
    .set({ monthlySent: prev })
    .where(and(isNotNull(users.telegramId), eq(users.monthlyOn, true), or(isNull(users.monthlySent), ne(users.monthlySent, prev))))
    .returning(userCols);
  return rows.map((u) => ({ ...u, month: prev }));
}

/** День выплаты (оклад к 15-му, сдельная к 30-му за прошлый месяц) с 10:00 — напоминание один раз. */
export async function claimPayday(db: DB, reg: Regulation, now = new Date()) {
  if (hourIn(now) < 10) return [];
  const day = today(now);
  const month = shiftMonth(day.slice(0, 7), -1);
  const s = paymentSchedule(reg, month);
  if (!s) return [];
  const kinds = [...(isoDay(s.salary) === day ? (['salary'] as const) : []), ...(isoDay(s.piece) === day ? (['piece'] as const) : [])];
  if (!kinds.length) return [];
  const rows = await db
    .update(users)
    .set({ paySent: day })
    .where(and(isNotNull(users.telegramId), eq(users.monthlyOn, true), or(isNull(users.paySent), ne(users.paySent, day))))
    .returning(userCols);
  return rows.map((u) => ({ ...u, month, kinds: [...kinds] as ('salary' | 'piece')[] }));
}
