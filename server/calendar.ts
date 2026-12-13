// Подписка на календарь рейсов: секретная ссылка /cal/<токен>.ics для Google / Apple Календаря.
import { randomBytes } from 'node:crypto';
import { and, desc, eq, gte } from 'drizzle-orm';
import { buildIcs } from '../src/calc/ics';
import type { FlightForm } from '../src/calc/flights';
import type { DB } from './db';
import { accessOf, planOf } from './plan';
import { months, users } from './schema';

const newToken = () => randomBytes(24).toString('base64url');
export const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;

/** Ссылки подписки; токен создаётся при первом запросе. */
export async function calendarLinks(db: DB, userId: string, base: string, reset = false) {
  let [u] = await db.select({ token: users.calToken }).from(users).where(eq(users.id, userId)).limit(1);
  let token = u?.token ?? null;
  if (!token || reset) {
    token = newToken();
    await db.update(users).set({ calToken: token }).where(eq(users.id, userId));
  }
  const https = `${base.replace(/\/$/, '')}/cal/${token}.ics`;
  const webcal = https.replace(/^https?:/, 'webcal:');
  return { url: https, webcal, google: `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(webcal)}` };
}

/** Лента: рейсы за последние 3 месяца и все будущие. null — ссылка недействительна. */
export async function calendarFeed(db: DB, admins: Set<string>, token: string, host: string): Promise<string | null> {
  if (!TOKEN_RE.test(token)) return null;
  const [u] = await db
    .select({ id: users.id, email: users.email, status: users.status, proUntil: users.proUntil, proSource: users.proSource })
    .from(users)
    .where(eq(users.calToken, token))
    .limit(1);
  if (!u) return null;
  // Журнал рейсов — функция Pro: без Pro или без доступа календарь пустой (подписка не ломается).
  if (accessOf(admins, u) !== 'active' || !planOf(admins, u).pro) return buildIcs([], { host });
  const d = new Date();
  d.setUTCMonth(d.getUTCMonth() - 3);
  const from = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  const rows = await db
    .select({ state: months.state })
    .from(months)
    .where(and(eq(months.userId, u.id), gte(months.month, from)))
    .orderBy(desc(months.month));
  const flights: FlightForm[] = [];
  for (const r of rows) {
    const st = r.state as { periods?: { flights?: FlightForm[] }[] };
    for (const p of st.periods ?? []) for (const f of p.flights ?? []) if (f.date >= `${from}-01`) flights.push(f);
  }
  return buildIcs(flights, { host });
}
