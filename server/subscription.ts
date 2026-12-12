import { randomBytes } from 'node:crypto';
import { and, count, eq } from 'drizzle-orm';
import type { DB } from './db';
import { proGrants, proRequests, sessions, users } from './schema';

export type Tx = Parameters<Parameters<DB['transaction']>[0]>[0];

export function addMonths(d: Date, n: number): Date {
  const r = new Date(d);
  r.setMonth(r.getMonth() + n);
  return r;
}

/**
 * Продлить Pro на `months` (от конца текущей подписки, если она ещё идёт); 0 — отключить.
 * Используют администратор и оплата через Payme / Click. Возвращает новый срок.
 */
export async function grantPro(db: DB | Tx, userId: string, months: number, by: string): Promise<Date | null> {
  const [u] = await db.select({ proUntil: users.proUntil }).from(users).where(eq(users.id, userId)).for('update').limit(1);
  if (!u) throw new Error('user not found');
  const from = u.proUntil && u.proUntil.getTime() > Date.now() ? u.proUntil : new Date();
  const until = months > 0 ? addMonths(from, months) : null;
  await db
    .update(users)
    .set({ proUntil: until, proSource: until ? 'paid' : null })
    .where(eq(users.id, userId));
  await db.insert(proGrants).values({ userId, months, until, grantedBy: by });
  await db
    .update(proRequests)
    .set({ status: months > 0 ? 'done' : 'rejected' })
    .where(and(eq(proRequests.userId, userId), eq(proRequests.status, 'open')));
  return until;
}

/** Возврат платежа: снять оплаченные месяцы. */
export async function revokeMonths(db: DB | Tx, userId: string, months: number, by: string): Promise<void> {
  const [u] = await db.select({ proUntil: users.proUntil }).from(users).where(eq(users.id, userId)).for('update').limit(1);
  if (!u?.proUntil) return;
  const until = addMonths(u.proUntil, -months);
  const active = until.getTime() > Date.now();
  await db
    .update(users)
    .set({ proUntil: active ? until : null, proSource: active ? 'paid' : null })
    .where(eq(users.id, userId));
  await db.insert(proGrants).values({ userId, months: -months, until: active ? until : null, grantedBy: by });
}

export type AccessStatus = 'active' | 'blocked' | 'pending';

/**
 * Открыть или закрыть доступ (сайт и бот). При первом открытии начинается пробный Pro.
 * Закрытие доступа завершает все сессии пользователя.
 */
export async function setAccess(db: DB, userId: string, status: AccessStatus, trialDays: number, refBonusDays = REF_BONUS_DAYS) {
  const [u] = await db
    .select({ status: users.status, proUntil: users.proUntil, proSource: users.proSource, referredBy: users.referredBy, refRewarded: users.refRewarded })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!u) throw new Error('user not found');
  const firstOpen = status === 'active' && u.status === 'pending' && !u.proUntil && !u.proSource;
  const set: Partial<typeof users.$inferInsert> = { status };
  if (firstOpen && trialDays > 0) {
    set.proUntil = new Date(Date.now() + trialDays * 864e5);
    set.proSource = 'trial';
  }
  // Пришёл по приглашению: при первом открытии доступа — бонусные дни Pro обоим.
  let referrer: { id: string; telegramId: number | null; until: Date } | null = null;
  if (firstOpen && u.referredBy && !u.refRewarded && refBonusDays > 0) {
    const base = set.proUntil ?? new Date();
    set.proUntil = new Date(base.getTime() + refBonusDays * 864e5);
    set.proSource ??= 'trial';
    set.refRewarded = true;
    referrer = await addProDays(db, u.referredBy, refBonusDays);
  }
  await db.update(users).set(set).where(eq(users.id, userId));
  if (status !== 'active') await db.delete(sessions).where(eq(sessions.userId, userId));
  return { ...u, ...set, referrer };
}

/** Бонус за приглашение коллеги, дней Pro (и приглашённому, и пригласившему). */
export const REF_BONUS_DAYS = 14;

/** Добавить дни Pro (от конца текущей подписки, если она идёт). */
export async function addProDays(db: DB, userId: string, days: number) {
  const [u] = await db.select({ proUntil: users.proUntil, proSource: users.proSource, telegramId: users.telegramId }).from(users).where(eq(users.id, userId)).limit(1);
  if (!u) return null;
  const from = u.proUntil && u.proUntil.getTime() > Date.now() ? u.proUntil : new Date();
  const until = new Date(from.getTime() + days * 864e5);
  await db
    .update(users)
    .set({ proUntil: until, proSource: u.proSource && u.proUntil && u.proUntil.getTime() > Date.now() ? u.proSource : 'referral' })
    .where(eq(users.id, userId));
  await db.insert(proGrants).values({ userId, months: 0, until, grantedBy: `referral +${days}d` });
  return { id: userId, telegramId: u.telegramId, until };
}

/** Код приглашения пользователя (создаётся при первом запросе) и сколько коллег по нему пришло. */
export async function referralOf(db: DB, userId: string) {
  const [u] = await db.select({ code: users.refCode }).from(users).where(eq(users.id, userId)).limit(1);
  let code = u?.code ?? null;
  if (!code) {
    code = randomBytes(5).toString('base64url').replace(/[-_]/g, 'x');
    await db.update(users).set({ refCode: code }).where(eq(users.id, userId));
  }
  const [{ invited }] = await db.select({ invited: count() }).from(users).where(eq(users.referredBy, userId));
  const [{ rewarded }] = await db.select({ rewarded: count() }).from(users).where(and(eq(users.referredBy, userId), eq(users.refRewarded, true)));
  return { code, invited: Number(invited), rewarded: Number(rewarded) };
}

/** Пригласивший по коду. */
export async function userByRefCode(db: DB, code: string) {
  if (!/^[A-Za-z0-9]{4,16}$/.test(code)) return null;
  const [u] = await db.select({ id: users.id }).from(users).where(eq(users.refCode, code)).limit(1);
  return u ?? null;
}
