import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { secureHeaders } from 'hono/secure-headers';
import { and, desc, eq, ilike, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { type Payslip, reconcile } from '../src/calc/payslip';
import { DEFAULT_SETTINGS, type Regulation, type Settings } from '../src/calc/types';
import { type AppState, sanitize, toMonthInput } from '../src/state';
import {
  DUMMY_HASH,
  RateLimiter,
  SESSION_COOKIE,
  SESSION_DAYS,
  createSession,
  deleteOtherSessions,
  deleteSession,
  hashPassword,
  normalizeEmail,
  tempPassword,
  userBySession,
  validEmail,
  verifyPassword,
} from './auth';
import { Pow } from './captcha';
import { type PaymentsConfig, createOrder, enabledProviders, mountPayments } from './payments';
import { REF_BONUS_DAYS, grantPro, referralOf, setAccess, userByRefCode } from './subscription';
import { accessOf as accessOfUser, planOf as planOfUser } from './plan';
import { MAX_PDF, PayslipError, storePayslip } from './payslips';
import { createLinkCode, unlinkTelegram } from './bot-service';
import type { DB } from './db';
import { renderReport } from './report';
import { monthKey, stateSchema, totalsOf } from './monthstate';
import { months, orders, otpReports, payslips, profiles, proRequests, users } from './schema';
import { otpNotes, sanitizeOtp } from '../src/calc/otp';
import { otpFileName, renderOtpPdf } from './otppdf';
import { calendarFeed, calendarLinks } from './calendar';

export interface AppOptions {
  db: DB;
  /** Справочник читается на каждый запрос — администратор может менять файл на сервере. */
  regulation: () => Promise<Regulation>;
  /** Адрес сайта для PDF; по умолчанию — адрес, с которого пришёл запрос. */
  siteUrl?: string;
  secureCookies?: boolean;
  /** Проверка «не робот» при регистрации. */
  pow?: Pow;
  plan?: PlanOptions;
  /** Регистраций в час с одного IP. */
  registerLimit?: number;
  /** Онлайн-оплата Pro. */
  payments?: PaymentsConfig;
  /** Реквизиты и контакты для страницы «Условия и контакты». */
  legal?: LegalInfo;
  /** Telegram-бот: имя для ссылок и уведомление администраторов о регистрации. */
  telegram?: {
    username: () => string | null;
    /** Проверка initData мини-приложения → пользователь Telegram. */
    verifyInitData?: (initData: string) => { id: number; username?: string } | null;
    notifyNewUser: (u: { id: string; email: string; name: string }) => Promise<void>;
    /** Листок загружен на сайте → сверка приходит и в Telegram. */
    notifyPayslip?: (userId: string, parsed: Payslip) => Promise<void>;
    /** Приглашённый получил доступ → пригласившему сообщение о бонусе. */
    notifyReferral?: (referrer: { telegramId: number | null; until: Date } | null) => Promise<void>;
    /** Отчёт OTP документом в чат бота. */
    sendDocument?: (chatId: number, file: Buffer, filename: string, caption: string) => Promise<void>;
  };
}

export interface LegalInfo {
  operator?: string;
  inn?: string;
  email?: string;
  telegram?: string;
  phone?: string;
}

export type { Access } from './plan';

export interface PlanOptions {
  /** Пробный Pro при регистрации, дней (0 — без пробного периода). */
  trialDays?: number;
  /** Цена Pro за месяц, сум. */
  price?: number;
  /** Кто выдаёт подписки (email через запятую в ADMIN_EMAIL). У администратора Pro всегда. */
  adminEmails?: string[];
  /** Куда писать об оплате (Telegram, страница оплаты) — показывается в заявке. */
  contactUrl?: string;
}

export const PRO_TERMS = [1, 3, 6, 12] as const;


type User = NonNullable<Awaited<ReturnType<typeof userBySession>>>;
type Env = { Variables: { user: User | null } };


const profileSchema = z.object({
  name: z.string().max(120).default(''),
  employeeId: z.string().max(32).default(''),
  organization: z.string().max(120).default(''),
  department: z.string().max(120).default(''),
  salaries: z.record(z.string().max(64), z.string().max(32)).default({}),
  settings: z.record(z.string().max(32), z.string().max(32)).default({}),
  theme: z.enum(['system', 'light', 'dark']).default('system'),
  /** Свои направления (коды IATA), которых нет в списке Centrum Air. */
  airports: z.array(z.string().regex(/^[A-Z]{3}$/)).max(60).default([]),
});

export function createApp(opts: AppOptions) {
  const { db } = opts;
  const app = new Hono<Env>();
  const pow = opts.pow ?? new Pow();
  const trialDays = opts.plan?.trialDays ?? 7;
  const admins = new Set((opts.plan?.adminEmails ?? []).map(normalizeEmail).filter(Boolean));
  const challengeLimiter = new RateLimiter(30, 10 * 60_000);
  const requestLimiter = new RateLimiter(10, 60 * 60_000);
  const checkoutLimiter = new RateLimiter(20, 60 * 60_000);
  const errorLimiter = new RateLimiter(20, 60 * 60_000);
  const payments = opts.payments ?? {};
  const loginLimiter = new RateLimiter(10, 15 * 60_000);
  const passwordLimiter = new RateLimiter(10, 15 * 60_000);
  const registerLimiter = new RateLimiter(opts.registerLimit ?? 5, 60 * 60_000);

  const ip = (c: Context) =>
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || c.req.header('x-real-ip') || 'local';

  const siteUrl = (c: Context) => {
    if (opts.siteUrl) return opts.siteUrl.replace(/\/$/, '');
    const proto = c.req.header('x-forwarded-proto') ?? new URL(c.req.url).protocol.replace(':', '');
    const host = c.req.header('x-forwarded-host') ?? c.req.header('host') ?? new URL(c.req.url).host;
    return `${proto}://${host}`;
  };

  // В Telegram Web мини-приложение открывается во фрейме — там cookie нужен SameSite=None (только с Secure).
  const setSession = (c: Context, token: string, crossSite = false) =>
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      secure: opts.secureCookies ?? false,
      sameSite: crossSite && opts.secureCookies ? 'None' : 'Lax',
      path: '/',
      maxAge: SESSION_DAYS * 86400,
    });

  // Сайт можно показать только у себя и внутри Telegram (мини-приложение в Telegram Web — во фрейме).
  const frames = {
    xFrameOptions: false,
    contentSecurityPolicy: { frameAncestors: ["'self'", 'https://web.telegram.org', 'https://*.telegram.org'] },
  };
  const strict = secureHeaders({ crossOriginResourcePolicy: 'same-origin', ...frames });
  // Картинку превью и иконки показывают чужие сайты и мессенджеры.
  const shared = secureHeaders({ crossOriginResourcePolicy: 'cross-origin' });
  const SHARED = new Set(['/og.png', '/icon.svg', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png']);
  app.use('*', (c, next) => (SHARED.has(c.req.path) ? shared(c, next) : strict(c, next)));

  // Все изменяющие запросы — только из своего приложения: заголовок, который нельзя отправить с чужого сайта без CORS.
  app.use('/api/*', async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && c.req.header('x-crewpay') !== '1')
      return c.json({ error: 'Запрос отклонён' }, 403);
    c.set('user', await userBySession(db, getCookie(c, SESSION_COOKIE)));
    await next();
  });

  const requireUser = (c: Context<Env>) => {
    const u = c.get('user');
    if (!u) throw new HttpError(401, 'Войдите в аккаунт');
    return u;
  };

  const accessOf = (u: Parameters<typeof accessOfUser>[1]) => accessOfUser(admins, u);

  const requireActive = (c: Context<Env>) => {
    const u = requireUser(c);
    const a = accessOf(u);
    if (a !== 'active')
      throw new HttpError(403, a === 'blocked' ? 'Доступ закрыт администратором' : 'Доступ ещё не открыт — дождитесь подтверждения администратора', 'access');
    return u;
  };

  const planOf = (u: Parameters<typeof planOfUser>[1]) => planOfUser(admins, u);

  const requirePro = (c: Context<Env>) => {
    const u = requireActive(c);
    if (!planOf(u).pro) throw new HttpError(402, 'Доступно в CrewPay Pro', 'pro');
    return u;
  };

  const requireAdmin = (c: Context<Env>) => {
    const u = requireUser(c);
    if (!admins.has(u.email)) throw new HttpError(403, 'Только для администратора');
    return u;
  };

  const openRequest = async (userId: string) => {
    const [r] = await db
      .select({ id: proRequests.id, months: proRequests.months, createdAt: proRequests.createdAt })
      .from(proRequests)
      .where(and(eq(proRequests.userId, userId), eq(proRequests.status, 'open')))
      .limit(1);
    return r ?? null;
  };

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, err.status);
    if (err instanceof z.ZodError) return c.json({ error: 'Проверьте введённые данные', details: err.issues.slice(0, 5) }, 400);
    console.error(err);
    return c.json({ error: 'Ошибка сервера' }, 500);
  });

  app.get('/api/health', (c) => c.json({ ok: true }));

  // ---------- аккаунт ----------

  const credentials = z.object({ email: z.string(), password: z.string() });

  app.get('/api/auth/challenge', (c) => {
    if (!challengeLimiter.take(ip(c))) throw new HttpError(429, 'Слишком много запросов, попробуйте позже');
    c.header('cache-control', 'no-store');
    return c.json(pow.create());
  });

  const captchaSchema = z.object({
    salt: z.string().max(200),
    number: z.number(),
    challenge: z.string().max(200),
    signature: z.string().max(200),
  });

  app.post('/api/auth/register', bodyLimit({ maxSize: 16 * 1024 }), async (c) => {
    const body = credentials
      .extend({
        name: z.string().max(120).optional(),
        captcha: captchaSchema.optional(),
        website: z.string().max(200).optional(),
        accept: z.boolean().optional(),
        ref: z.string().max(32).optional(),
      })
      .parse(await c.req.json());
    // Скрытое поле: человек его не видит, бот заполняет.
    if (body.website) throw new HttpError(400, 'Запрос отклонён');
    const verdict = pow.verify(body.captcha);
    if (verdict !== 'ok')
      throw new HttpError(
        400,
        verdict === 'too-fast'
          ? 'Слишком быстро — проверьте данные и отправьте ещё раз'
          : verdict === 'expired'
            ? 'Проверка устарела — отправьте ещё раз'
            : 'Проверка «не робот» не пройдена — обновите страницу',
        'captcha',
      );
    if (body.accept !== true) throw new HttpError(400, 'Примите условия использования и согласие на обработку данных', 'terms');
    if (!registerLimiter.take(ip(c))) throw new HttpError(429, 'Слишком много регистраций, попробуйте позже');
    const email = normalizeEmail(body.email);
    if (!validEmail(email)) throw new HttpError(400, 'Проверьте email');
    if (body.password.length < 8) throw new HttpError(400, 'Пароль — минимум 8 символов');
    if (body.password.length > 200) throw new HttpError(400, 'Слишком длинный пароль');
    const exists = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
    if (exists.length) throw new HttpError(409, 'Этот email уже зарегистрирован — войдите');
    const referrer = body.ref ? await userByRefCode(db, body.ref) : null;
    const [u] = await db
      .insert(users)
      .values({
        email,
        passwordHash: await hashPassword(body.password),
        name: (body.name ?? '').trim(),
        // Доступ открывает администратор; пробный Pro начинается с этого момента.
        status: admins.has(email) ? 'active' : 'pending',
        termsAcceptedAt: new Date(),
        referredBy: referrer?.id ?? null,
      })
      .returning({ id: users.id, email: users.email, name: users.name, proUntil: users.proUntil, proSource: users.proSource, status: users.status });
    await db.insert(profiles).values({ userId: u.id, data: { name: u.name } });
    const s = await createSession(db, u.id);
    setSession(c, s.token);
    if (accessOf(u) === 'pending') opts.telegram?.notifyNewUser({ id: u.id, email: u.email, name: u.name }).catch(() => {});
    return c.json({ user: { id: u.id, email: u.email, name: u.name }, plan: planOf(u), access: accessOf(u) }, 201);
  });

  app.post('/api/auth/login', bodyLimit({ maxSize: 16 * 1024 }), async (c) => {
    const body = credentials.parse(await c.req.json());
    const email = normalizeEmail(body.email);
    const key = `${ip(c)}|${email}`;
    if (!loginLimiter.take(key)) throw new HttpError(429, 'Слишком много попыток, подождите 15 минут');
    const [u] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    // Сравниваем хеш и для несуществующего email, чтобы время ответа не выдавало, кто зарегистрирован.
    const ok = await verifyPassword(body.password, u?.passwordHash ?? DUMMY_HASH);
    if (!u || !ok) throw new HttpError(401, 'Неверный email или пароль');
    loginLimiter.reset(key);
    const s = await createSession(db, u.id);
    setSession(c, s.token);
    return c.json({ user: { id: u.id, email: u.email, name: u.name }, plan: planOf(u), access: accessOf(u) });
  });

  app.post('/api/auth/password', bodyLimit({ maxSize: 8 * 1024 }), async (c) => {
    const u = requireUser(c);
    if (!passwordLimiter.take(u.id)) throw new HttpError(429, 'Слишком много попыток, подождите 15 минут');
    const body = z.object({ current: z.string().max(200), next: z.string().max(200) }).parse(await c.req.json());
    if (body.next.length < 8) throw new HttpError(400, 'Новый пароль — минимум 8 символов', 'next');
    if (body.next === body.current) throw new HttpError(400, 'Новый пароль совпадает с текущим', 'next');
    const [row] = await db.select({ hash: users.passwordHash }).from(users).where(eq(users.id, u.id)).limit(1);
    if (!row || !(await verifyPassword(body.current, row.hash))) throw new HttpError(400, 'Текущий пароль указан неверно', 'current');
    await db.update(users).set({ passwordHash: await hashPassword(body.next) }).where(eq(users.id, u.id));
    // Если пароль узнал кто-то ещё — его сессии закрываются; текущая остаётся.
    await deleteOtherSessions(db, u.id, getCookie(c, SESSION_COOKIE));
    passwordLimiter.reset(u.id);
    return c.json({ ok: true });
  });

  app.post('/api/auth/logout', async (c) => {
    await deleteSession(db, getCookie(c, SESSION_COOKIE));
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  const meHandler = async (c: Context<Env>, guestOk: boolean) => {
    const u = guestOk ? c.get('user') : requireUser(c);
    if (!u) return c.json({ user: null });
    const [p] = await db.select().from(profiles).where(eq(profiles.userId, u.id)).limit(1);
    return c.json({
      user: { id: u.id, email: u.email, name: u.name, createdAt: u.createdAt },
      profile: p?.data ?? {},
      plan: planOf(u),
      access: accessOf(u),
      request: await openRequest(u.id),
      telegram: { linked: !!u.telegramId, username: u.telegramUsername ?? null, bot: opts.telegram?.username() ?? null },
    });
  };
  app.get('/api/me', (c) => meHandler(c, false));
  // То же, но гостю 200 {user:null} — без 401 в консоли браузера.
  app.get('/api/session', (c) => meHandler(c, true));

  // ---------- Telegram ----------

  app.post('/api/telegram/link', async (c) => {
    const u = requireActive(c);
    const bot = opts.telegram?.username();
    if (!bot) throw new HttpError(400, 'Бот пока не подключён к сайту');
    const code = await createLinkCode(db, u.id);
    return c.json({ url: `https://t.me/${bot}?start=${code}` });
  });

  // Мини-приложение в Telegram: вход по подписанным данным Telegram, без пароля.
  // Telegram ещё не привязан, но пользователь вошёл паролем внутри мини-приложения — привязываем.
  app.post('/api/telegram/webapp', bodyLimit({ maxSize: 8 * 1024 }), async (c) => {
    const body = z.object({ initData: z.string().max(4096) }).parse(await c.req.json());
    const tg = opts.telegram?.verifyInitData?.(body.initData);
    if (!tg) throw new HttpError(401, 'Откройте приложение из Telegram заново');
    let [u] = await db.select({ id: users.id }).from(users).where(eq(users.telegramId, tg.id)).limit(1);
    const current = c.get('user');
    if (!u && current) {
      await db.update(users).set({ telegramId: null, telegramUsername: null }).where(eq(users.telegramId, tg.id));
      await db.update(users).set({ telegramId: tg.id, telegramUsername: tg.username ?? null }).where(eq(users.id, current.id));
      u = { id: current.id };
    }
    if (!u) throw new HttpError(404, 'Войдите в аккаунт CrewPay — Telegram привяжется сам', 'not-linked');
    if (!current || current.id !== u.id) {
      const s = await createSession(db, u.id);
      setSession(c, s.token, true);
    }
    return c.json({ ok: true });
  });

  app.delete('/api/telegram', async (c) => {
    const u = requireUser(c);
    await unlinkTelegram(db, u.id);
    return c.json({ ok: true });
  });

  // Ставки и коэффициенты — только тем, кому администратор открыл доступ.
  app.get('/api/regulation', async (c) => {
    requireActive(c);
    c.header('cache-control', 'private, no-store');
    return c.json(await opts.regulation());
  });

  // ---------- подписка ----------

  app.get('/api/plan', (c) =>
    c.json({
      price: opts.plan?.price ?? 0,
      trialDays,
      terms: PRO_TERMS,
      contactUrl: opts.plan?.contactUrl ?? '',
      legal: opts.legal ?? {},
      providers: opts.plan?.price ? enabledProviders(payments) : [],
      bot: opts.telegram?.username() ?? null,
    }),
  );

  // ---------- приглашение коллег ----------

  app.get('/api/referral', async (c) => {
    const u = requireActive(c);
    const r = await referralOf(db, u.id);
    const bot = opts.telegram?.username() ?? null;
    return c.json({ ...r, bonusDays: REF_BONUS_DAYS, url: `${siteUrl(c)}/?ref=${r.code}`, botUrl: bot ? `https://t.me/${bot}?start=ref_${r.code}` : null });
  });

  // ---------- ошибки в браузере ----------

  /** Ошибка на устройстве пользователя → в лог сервера (без личных данных: только текст ошибки и адрес страницы). */
  app.post('/api/client-error', bodyLimit({ maxSize: 8 * 1024 }), async (c) => {
    if (!errorLimiter.take(ip(c))) return c.json({ ok: true });
    const b = z
      .object({ message: z.string().max(500), stack: z.string().max(3000).optional(), page: z.string().max(200).optional(), ua: z.string().max(300).optional() })
      .safeParse(await c.req.json().catch(() => null));
    if (b.success) {
      const one = (x = '') => x.replace(/[\r\n]+/g, ' ⏎ ');
      console.error(`client-error: ${one(b.data.message)} | ${one(b.data.page)} | ${one(b.data.ua)} | ${one(b.data.stack).slice(0, 1500)}`);
    }
    return c.json({ ok: true });
  });

  // ---------- календарь рейсов ----------

  app.get('/api/calendar', async (c) => {
    const u = requireActive(c);
    return c.json(await calendarLinks(db, u.id, siteUrl(c)));
  });
  /** Новая ссылка: старая перестаёт работать (если ею поделились случайно). */
  app.post('/api/calendar/reset', async (c) => {
    const u = requireActive(c);
    return c.json(await calendarLinks(db, u.id, siteUrl(c), true));
  });
  app.get('/cal/:file', async (c) => {
    const m = /^(.+)\.ics$/.exec(c.req.param('file'));
    const ics = m ? await calendarFeed(db, admins, m[1], new URL(siteUrl(c)).hostname) : null;
    if (!ics) return c.text('Ссылка на календарь недействительна', 404);
    return c.body(ics, 200, {
      'content-type': 'text/calendar; charset=utf-8',
      'content-disposition': 'inline; filename="crewpay.ics"',
      'cache-control': 'private, max-age=300',
      'x-robots-tag': 'noindex',
    });
  });

  // ---------- онлайн-оплата ----------

  app.post('/api/pay/checkout', bodyLimit({ maxSize: 4 * 1024 }), async (c) => {
    const u = requireActive(c);
    if (!checkoutLimiter.take(u.id)) throw new HttpError(429, 'Слишком много попыток оплаты, попробуйте позже');
    const body = z
      .object({
        provider: z.enum(['payme', 'click']),
        months: z.number().int().refine((m) => (PRO_TERMS as readonly number[]).includes(m)),
      })
      .parse(await c.req.json());
    const price = opts.plan?.price ?? 0;
    if (!price || !enabledProviders(payments).includes(body.provider)) throw new HttpError(400, 'Этот способ оплаты пока недоступен');
    const base = siteUrl(c);
    const o = await createOrder(db, payments, { userId: u.id, months: body.months, provider: body.provider, price, returnUrl: (id) => `${base}/?paid=${id}` });
    return c.json(o, 201);
  });

  app.get('/api/pay/orders/:id', async (c) => {
    const u = requireUser(c);
    const id = z.coerce.number().int().positive().parse(c.req.param('id'));
    const [o] = await db
      .select({ id: orders.id, status: orders.status, months: orders.months, amount: orders.amount, provider: orders.provider, paidAt: orders.paidAt })
      .from(orders)
      .where(and(eq(orders.id, id), eq(orders.userId, u.id)))
      .limit(1);
    if (!o) throw new HttpError(404, 'Заказ не найден');
    return c.json({ order: o, plan: planOf(u) });
  });

  app.post('/api/subscription/request', bodyLimit({ maxSize: 8 * 1024 }), async (c) => {
    const u = requireActive(c);
    if (!requestLimiter.take(u.id)) throw new HttpError(429, 'Слишком много заявок, попробуйте позже');
    const body = z
      .object({ months: z.number().int().refine((m) => (PRO_TERMS as readonly number[]).includes(m)), note: z.string().max(300).default('') })
      .parse(await c.req.json());
    const open = await openRequest(u.id);
    if (open) await db.update(proRequests).set({ months: body.months, note: body.note, createdAt: new Date() }).where(eq(proRequests.id, open.id));
    else await db.insert(proRequests).values({ userId: u.id, months: body.months, note: body.note });
    return c.json({ request: await openRequest(u.id) }, open ? 200 : 201);
  });

  app.delete('/api/subscription/request', async (c) => {
    const u = requireUser(c);
    await db
      .update(proRequests)
      .set({ status: 'cancelled' })
      .where(and(eq(proRequests.userId, u.id), eq(proRequests.status, 'open')));
    return c.json({ ok: true });
  });

  app.get('/api/admin/subscriptions', async (c) => {
    requireAdmin(c);
    const q = (c.req.query('q') ?? '').trim().toLowerCase().slice(0, 100);
    const requests = await db
      .select({ id: proRequests.id, months: proRequests.months, note: proRequests.note, createdAt: proRequests.createdAt, email: users.email, name: users.name, proUntil: users.proUntil })
      .from(proRequests)
      .innerJoin(users, eq(users.id, proRequests.userId))
      .where(eq(proRequests.status, 'open'))
      .orderBy(desc(proRequests.createdAt))
      .limit(100);
    const like = `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
    const cols = {
      email: users.email,
      name: users.name,
      proUntil: users.proUntil,
      proSource: users.proSource,
      status: users.status,
      createdAt: users.createdAt,
    };
    const list = await db
      .select(cols)
      .from(users)
      .where(q ? or(ilike(users.email, like), ilike(users.name, like)) : undefined)
      .orderBy(desc(users.createdAt))
      .limit(50);
    const pending = await db.select(cols).from(users).where(eq(users.status, 'pending')).orderBy(desc(users.createdAt)).limit(100);
    const view = (x: (typeof list)[number]) => ({ ...x, plan: planOf(x), access: accessOf(x) });
    // Сводка для администратора: сколько людей пользуются сервисом.
    const [stats] = await db
      .select({
        total: sql<number>`count(*)::int`,
        active: sql<number>`count(*) filter (where ${users.status} = 'active')::int`,
        pro: sql<number>`count(*) filter (where ${users.proUntil} > now())::int`,
        paid: sql<number>`count(*) filter (where ${users.proUntil} > now() and ${users.proSource} <> 'trial')::int`,
        telegram: sql<number>`count(*) filter (where ${users.telegramId} is not null)::int`,
        week: sql<number>`count(*) filter (where ${users.createdAt} > now() - interval '7 days')::int`,
      })
      .from(users);
    const [{ monthsActive }] = await db
      .select({ monthsActive: sql<number>`count(distinct ${months.userId})::int` })
      .from(months)
      .where(sql`${months.updatedAt} > now() - interval '30 days'`);
    return c.json({
      requests,
      pending: pending.filter((x) => accessOf(x) === 'pending').map(view),
      users: list.map(view),
      stats: { ...stats, monthsActive },
    });
  });

  app.post('/api/admin/grant', bodyLimit({ maxSize: 8 * 1024 }), async (c) => {
    const admin = requireAdmin(c);
    const body = z.object({ email: z.string().max(254), months: z.number().int().min(0).max(36) }).parse(await c.req.json());
    const [u] = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.email, normalizeEmail(body.email))).limit(1);
    if (!u) throw new HttpError(404, 'Пользователь с таким email не найден');
    // Продлеваем от конца текущей подписки, если она ещё идёт; 0 месяцев — отключить Pro.
    const until = await db.transaction((tx) => grantPro(tx, u.id, body.months, admin.email));
    return c.json({ email: u.email, plan: planOf({ email: u.email, proUntil: until, proSource: until ? 'paid' : null }) });
  });

  // Открыть или закрыть доступ. При первом открытии начинается пробный Pro (если он включён).
  app.post('/api/admin/access', bodyLimit({ maxSize: 4 * 1024 }), async (c) => {
    const admin = requireAdmin(c);
    const body = z.object({ email: z.string().max(254), status: z.enum(['active', 'blocked', 'pending']) }).parse(await c.req.json());
    const email = normalizeEmail(body.email);
    if (admins.has(email)) throw new HttpError(400, 'Доступ администратора не меняется');
    const [u] = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.email, email)).limit(1);
    if (!u) throw new HttpError(404, 'Пользователь с таким email не найден');
    const next = { email: u.email, ...(await setAccess(db, u.id, body.status, trialDays)) };
    void opts.telegram?.notifyReferral?.(next.referrer).catch(() => {});
    console.log(`access: ${admin.email} → ${email}: ${body.status}`);
    return c.json({ email: u.email, access: accessOf(next), plan: planOf(next) });
  });

  // Восстановления по почте нет — администратор выдаёт временный пароль и передаёт его пользователю.
  app.post('/api/admin/password-reset', bodyLimit({ maxSize: 4 * 1024 }), async (c) => {
    const admin = requireAdmin(c);
    const body = z.object({ email: z.string().max(254) }).parse(await c.req.json());
    const email = normalizeEmail(body.email);
    if (admins.has(email)) throw new HttpError(400, 'Свой пароль меняйте в профиле');
    const [u] = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.email, email)).limit(1);
    if (!u) throw new HttpError(404, 'Пользователь с таким email не найден');
    const password = tempPassword();
    await db.update(users).set({ passwordHash: await hashPassword(password) }).where(eq(users.id, u.id));
    await deleteOtherSessions(db, u.id);
    console.log(`password reset: ${admin.email} → ${email}`);
    return c.json({ email: u.email, password });
  });

  app.post('/api/admin/requests/:id/reject', async (c) => {
    requireAdmin(c);
    const id = z.string().uuid().parse(c.req.param('id'));
    await db.update(proRequests).set({ status: 'rejected' }).where(and(eq(proRequests.id, id), eq(proRequests.status, 'open')));
    return c.json({ ok: true });
  });

  app.put('/api/profile', bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
    const u = requireActive(c);
    const data = profileSchema.parse(await c.req.json());
    await db
      .insert(profiles)
      .values({ userId: u.id, data, updatedAt: new Date() })
      .onConflictDoUpdate({ target: profiles.userId, set: { data, updatedAt: new Date() } });
    if (data.name && data.name !== u.name) await db.update(users).set({ name: data.name }).where(eq(users.id, u.id));
    return c.json({ profile: data });
  });

  // ---------- месяцы ----------

  app.get('/api/months', async (c) => {
    const u = requireActive(c);
    const rows = await db
      .select({ month: months.month, state: months.state, totals: months.totals, payslipId: months.payslipId, updatedAt: months.updatedAt })
      .from(months)
      .where(eq(months.userId, u.id))
      .orderBy(desc(months.month));
    return c.json({ months: rows });
  });

  app.put('/api/months/:month', bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
    const u = requirePro(c);
    const month = monthKey.parse(c.req.param('month'));
    const body = z.object({ state: stateSchema, payslipId: z.string().uuid().nullable().optional() }).parse(await c.req.json());
    const reg = await opts.regulation();
    // Итоги считает сервер — им можно доверять в истории и отчётах.
    // Черновик (?draft=1, автосохранение журнала рейсов) сохраняется и без итогов, пока расчёт не заполнен.
    const computed = totalsOf(reg, month, body.state);
    if ('errors' in computed && c.req.query('draft') !== '1') throw new HttpError(422, computed.errors!.join(' '));
    const totals = 'errors' in computed ? { total: 0, net: 0, tax: 0, piece: 0, time: 0, extras: 0, errors: computed.errors } : computed;
    let payslipId = body.payslipId ?? null;
    if (payslipId) {
      const own = await db.select({ id: payslips.id }).from(payslips).where(and(eq(payslips.id, payslipId), eq(payslips.userId, u.id))).limit(1);
      if (!own.length) payslipId = null;
    }
    const values = { state: body.state, totals, payslipId, updatedAt: new Date() };
    await db
      .insert(months)
      .values({ userId: u.id, month, ...values })
      .onConflictDoUpdate({ target: [months.userId, months.month], set: values });
    return c.json({ month, totals, payslipId });
  });

  app.delete('/api/months/:month', async (c) => {
    const u = requireActive(c);
    const month = monthKey.parse(c.req.param('month'));
    await db.delete(months).where(and(eq(months.userId, u.id), eq(months.month, month)));
    return c.json({ ok: true });
  });

  // ---------- отчёты OTP ----------

  const MAX_OTP = 500;
  app.get('/api/otp', async (c) => {
    const u = requireActive(c);
    const rows = await db.select({ data: otpReports.data }).from(otpReports).where(eq(otpReports.userId, u.id)).orderBy(desc(otpReports.updatedAt)).limit(MAX_OTP);
    return c.json({ reports: rows.map((r) => sanitizeOtp(r.data)).filter(Boolean) });
  });

  app.put('/api/otp/:id', bodyLimit({ maxSize: 32 * 1024 }), async (c) => {
    const u = requirePro(c);
    const report = sanitizeOtp({ ...(await c.req.json()), id: c.req.param('id') });
    if (!report) throw new HttpError(400, 'Некорректный отчёт');
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(otpReports).where(eq(otpReports.userId, u.id));
    const exists = await db.select({ id: otpReports.id }).from(otpReports).where(and(eq(otpReports.userId, u.id), eq(otpReports.id, report.id))).limit(1);
    if (!exists.length && n >= MAX_OTP) throw new HttpError(422, 'Слишком много отчётов — удалите старые');
    await db
      .insert(otpReports)
      .values({ userId: u.id, id: report.id, data: report, updatedAt: new Date() })
      .onConflictDoUpdate({ target: [otpReports.userId, otpReports.id], set: { data: report, updatedAt: new Date() } });
    return c.json({ ok: true });
  });

  // Бланк PDF в чат бота: в Telegram нет печати, а файл можно переслать или распечатать позже.
  app.post('/api/otp/send', bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
    const u = requirePro(c);
    const send = opts.telegram?.sendDocument;
    if (!send) throw new HttpError(422, 'Бот сейчас недоступен');
    if (!u.telegramId) throw new HttpError(409, 'Сначала подключите Telegram в профиле', 'telegram');
    const body = (await c.req.json().catch(() => ({}))) as { reports?: unknown[] };
    const reports = (Array.isArray(body.reports) ? body.reports.slice(0, 2) : []).map(sanitizeOtp).filter((r) => r !== null);
    if (!reports.length) throw new HttpError(400, 'Некорректный отчёт');
    const [p] = await db.select({ data: profiles.data }).from(profiles).where(eq(profiles.userId, u.id)).limit(1);
    const crewName = String((p?.data as Record<string, unknown> | undefined)?.name ?? '').slice(0, 80);
    const pdf = await renderOtpPdf(reports, crewName);
    const caption = reports
      .map((r) => [`📝 OTP ${r.date.split('-').reverse().join('.')} · ${[r.flightNo, r.route].filter(Boolean).join(' / ') || 'без номера'}`, otpNotes(r)].join('\n'))
      .join('\n\n')
      .slice(0, 1000);
    try {
      await send(u.telegramId, pdf, otpFileName(reports[0]), caption);
    } catch (e) {
      console.error('otp send:', e instanceof Error ? e.message : e);
      throw new HttpError(422, 'Telegram не принял файл. Откройте чат с ботом, нажмите «Старт» и попробуйте ещё раз');
    }
    return c.json({ ok: true });
  });

  app.delete('/api/otp/:id', async (c) => {
    const u = requireActive(c);
    await db.delete(otpReports).where(and(eq(otpReports.userId, u.id), eq(otpReports.id, c.req.param('id'))));
    return c.json({ ok: true });
  });

  // ---------- расчётные листки ----------

  app.post('/api/payslips', bodyLimit({ maxSize: MAX_PDF + 64 * 1024 }), async (c) => {
    const u = requirePro(c);
    const form = await c.req.formData();
    const file = form.get('file');
    if (!(file instanceof File)) throw new HttpError(400, 'Прикрепите PDF расчётного листка');
    if (file.size > MAX_PDF) throw new HttpError(413, 'Файл больше 5 МБ');
    let row;
    try {
      row = await storePayslip(db, await opts.regulation(), u.id, file.name, new Uint8Array(await file.arrayBuffer()));
    } catch (e) {
      if (e instanceof PayslipError) throw new HttpError(e.status, e.message);
      throw e;
    }
    const { parsed, imported } = row;
    void opts.telegram?.notifyPayslip?.(u.id, parsed).catch(() => {});
    return c.json({ id: row.id, filename: file.name, createdAt: row.createdAt, parsed, imported }, 201);
  });

  app.get('/api/payslips', async (c) => {
    const u = requireActive(c);
    const rows = await db
      .select({ id: payslips.id, month: payslips.month, filename: payslips.filename, parsed: payslips.parsed, createdAt: payslips.createdAt })
      .from(payslips)
      .where(eq(payslips.userId, u.id))
      .orderBy(desc(payslips.createdAt));
    return c.json({ payslips: rows });
  });

  app.get('/api/payslips/:id/file', async (c) => {
    const u = requireActive(c);
    const id = z.string().uuid().parse(c.req.param('id'));
    const [row] = await db.select().from(payslips).where(and(eq(payslips.id, id), eq(payslips.userId, u.id))).limit(1);
    if (!row) throw new HttpError(404, 'Листок не найден');
    return new Response(new Uint8Array(row.file), {
      headers: {
        'content-type': 'application/pdf',
        'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(row.filename)}`,
        'cache-control': 'private, no-store',
      },
    });
  });

  app.delete('/api/payslips/:id', async (c) => {
    const u = requireActive(c);
    const id = z.string().uuid().parse(c.req.param('id'));
    await db.update(months).set({ payslipId: null }).where(and(eq(months.userId, u.id), eq(months.payslipId, id)));
    await db.delete(payslips).where(and(eq(payslips.id, id), eq(payslips.userId, u.id)));
    return c.json({ ok: true });
  });

  // ---------- PDF-отчёт ----------

  app.post('/api/report', bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
    const u = requirePro(c);
    const body = z
      .object({
        month: monthKey,
        state: stateSchema,
        payslipId: z.string().uuid().nullable().optional(),
        profile: profileSchema.partial().optional(),
      })
      .parse(await c.req.json());
    const reg = await opts.regulation();

    let profile = body.profile ?? null;
    if (u) {
      const [p] = await db.select().from(profiles).where(eq(profiles.userId, u.id)).limit(1);
      profile = { ...(p?.data as object), ...(profile ?? {}) };
    }

    let recon = null;
    if (u && body.payslipId) {
      const [ps] = await db
        .select({ parsed: payslips.parsed, filename: payslips.filename, createdAt: payslips.createdAt })
        .from(payslips)
        .where(and(eq(payslips.id, body.payslipId), eq(payslips.userId, u.id)))
        .limit(1);
      if (ps) {
        const state = sanitize(reg, { ...body.state, month: body.month } as Partial<AppState>);
        recon = {
          rows: reconcile(reg, body.state.settings as Settings, ps.parsed as Payslip, toMonthInput(state)),
          filename: ps.filename,
          uploadedAt: ps.createdAt,
        };
      }
    }

    const state = sanitize(reg, { ...body.state, month: body.month } as Partial<AppState>);
    let pdf: Buffer;
    try {
      pdf = await renderReport(reg, {
        month: body.month,
        state: { norm: state.norm, periods: state.periods, extras: state.extras, settings: { ...DEFAULT_SETTINGS, ...body.state.settings } },
        profile,
        recon,
        siteUrl: siteUrl(c),
        generatedAt: new Date(),
      });
    } catch (e) {
      throw new HttpError(422, e instanceof Error ? e.message : 'Не удалось построить отчёт');
    }
    const name = `CrewPay-${body.month}.pdf`;
    return new Response(new Uint8Array(pdf), {
      headers: {
        'content-type': 'application/pdf',
        'content-disposition': `attachment; filename="${name}"`,
        'cache-control': 'no-store',
      },
    });
  });

  // Реконсиляция отдельно — для экрана загрузки (без сохранения).
  app.post('/api/reconcile', bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
    const u = requirePro(c);
    const body = z.object({ month: monthKey, state: stateSchema, payslipId: z.string().uuid() }).parse(await c.req.json());
    const [ps] = await db
      .select({ parsed: payslips.parsed })
      .from(payslips)
      .where(and(eq(payslips.id, body.payslipId), eq(payslips.userId, u.id)))
      .limit(1);
    if (!ps) throw new HttpError(404, 'Листок не найден');
    const reg = await opts.regulation();
    const state = sanitize(reg, { ...body.state, month: body.month } as Partial<AppState>);
    return c.json({ rows: reconcile(reg, body.state.settings as Settings, ps.parsed as Payslip, toMonthInput(state)) });
  });

  app.all('/api/*', (c) => c.json({ error: 'Не найдено' }, 404));

  // Адреса для Payme и Click — вне /api: их вызывают платёжные системы, без заголовка приложения.
  mountPayments(app, db, payments);

  return app;
}

export class HttpError extends Error {
  constructor(
    public status: 400 | 401 | 402 | 403 | 404 | 409 | 413 | 415 | 422 | 429,
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}
