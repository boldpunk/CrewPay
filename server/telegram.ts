// Telegram-бот CrewPay: тот же аккаунт, те же расчёты, что на сайте.
// Работает через вебхук (POST /telegram/webhook) — несколько экземпляров и перезапуски не мешают друг другу.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { Bot, type BotConfig, type Context, InlineKeyboard, InputFile, Keyboard } from 'grammy';
import { findPosition } from '../src/calc/engine';
import { type FlightForm, formatDuration, parseDuration } from '../src/calc/flights';
import { money, moneyRounded } from '../src/calc/format';
import { type Payslip, reconcile } from '../src/calc/payslip';
import { nextLikely } from '../src/calc/suggest';
import { isoDay, payouts } from '../src/calc/paydates';
import { DEFAULT_SETTINGS, type Regulation, type Settings } from '../src/calc/types';
import { type AppState, sanitize, toMonthInput } from '../src/state';
import {
  type BotUser,
  addFlightsFromText,
  botAccess,
  claimMonthly,
  claimPayday,
  claimReminders,
  currentMonth,
  loadMonth,
  monthName,
  redeemLinkCode,
  removeFlights,
  routeMemory,
  setNotify,
  shiftMonth,
  today,
  unlinkTelegram,
  userByTelegram,
  userFlights,
  viewMonth,
} from './bot-service';
import { calendarLinks } from './calendar';
import type { DB } from './db';
import { PayslipError, storePayslip } from './payslips';
import { renderMonthCard } from './card';
import { renderReport } from './report';
import { appSettings, orders, payslips, profiles, users } from './schema';
import { type PaymentsConfig, type Provider, createOrder, enabledProviders } from './payments';
import { REF_BONUS_DAYS, referralOf, setAccess } from './subscription';

export interface TelegramOptions {
  token: string;
  db: DB;
  regulation: () => Promise<Regulation>;
  admins: Set<string>;
  trialDays: number;
  siteUrl: string;
  /** Адрес мини-приложения (журнал рейсов в Telegram); null — кнопок мини-приложения нет. */
  webAppUrl?: string | null;
  /** Оплата Pro из бота (Payme/Click, как на сайте). */
  pay?: { price: number; terms: readonly number[]; config: PaymentsConfig };
  /** Для тестов: свой адрес Bot API и готовые данные бота. */
  botConfig?: BotConfig<Context>;
}

const BTN = {
  month: '📊 Итог месяца',
  flights: '📋 Мои рейсы',
  pdf: '📄 PDF-отчёт',
  help: '❓ Помощь',
} as const;

const ADD = '➕ Добавить рейс';
/** Подписи прошлых версий: старые клавиатуры остаются в чатах, пока не придёт /start. */
const OLD_FLIGHTS = '✈️ Мои рейсы';

const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
const dm = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;
const hm = (h: string) => formatDuration(parseDuration(h));

function flightLine(f: FlightForm): string {
  const parts = [`${dm(f.date)} ${esc(f.route || '—')}`, hm(f.block)];
  if (f.night && parseDuration(f.night) > 0) parts.push(`ночь ${hm(f.night)}`);
  if (f.duty && parseDuration(f.duty) > 0) parts.push(`раб. ${hm(f.duty)}`);
  return `${f.dh ? 'DH ' : ''}${parts.join(' · ')}`;
}

/**
 * Проверка данных Telegram Mini App (initData): подпись HMAC от токена бота и свежесть.
 * Возвращает id пользователя Telegram или null.
 */
export function verifyInitData(token: string, initData: string, maxAgeSec = 24 * 3600, now = Date.now()): { id: number; username?: string } | null {
  if (!initData || initData.length > 4096) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return null;
  params.delete('hash');
  const check = [...params.entries()]
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  const expected = createHmac('sha256', secret).update(check).digest('hex');
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(hash))) return null;
  const authDate = Number(params.get('auth_date'));
  if (!Number.isFinite(authDate) || now / 1000 - authDate > maxAgeSec) return null;
  try {
    const user = JSON.parse(params.get('user') ?? 'null') as { id?: number; username?: string } | null;
    return user && Number.isSafeInteger(user.id) ? { id: user.id!, username: user.username } : null;
  } catch {
    return null;
  }
}

/** Секрет вебхука выводится из токена: Telegram присылает его в заголовке, чужие запросы отбрасываются. */
export function webhookSecret(token: string): string {
  return createHash('sha256').update(`crewpay-webhook:${token}`).digest('hex');
}

export function createTelegram(o: TelegramOptions) {
  const bot = new Bot(o.token, o.botConfig);
  const app = o.webAppUrl ?? null;
  // Главная кнопка — мини-приложение: дата, маршрут и время кнопками и свайпами.
  const mainKeyboard = (app ? new Keyboard().webApp(ADD, app).row() : new Keyboard())
    .text(BTN.month)
    .text(BTN.flights)
    .row()
    .text(BTN.pdf)
    .text(BTN.help)
    .resized()
    .persistent();
  const site = o.siteUrl.replace(/\/$/, '');
  /** «Отменить» после добавления: короткий ключ → какие рейсы убрать (callback_data ограничена 64 байтами). */
  const undo = new Map<string, { userId: string; month: string; ids: string[]; at: number; last?: FlightForm }>();

  const linkHint = () =>
    new InlineKeyboard().url('🌐 Открыть сайт CrewPay', `${site}/`);
  /** Новичку: регистрация прямо в Telegram (мини-приложение) — бот привяжется сам. */
  const joinKb = (ref?: string) => {
    const kb = new InlineKeyboard();
    if (app) kb.webApp('📝 Регистрация в Telegram', ref ? `${app}${app.includes('?') ? '&' : '?'}ref=${ref}` : app).row();
    return kb.url('🌐 Через сайт', ref ? `${site}/?ref=${ref}` : `${site}/`);
  };

  bot.catch((err) => console.error('telegram:', err.error));

  // Только личные чаты.
  bot.use(async (ctx, next) => {
    if (ctx.chat && ctx.chat.type !== 'private') return;
    await next();
  });

  async function who(ctx: Context): Promise<BotUser | null> {
    if (!ctx.from) return null;
    const u = await userByTelegram(o.db, ctx.from.id);
    if (!u) {
      await ctx.reply(
        'Вы ещё не в CrewPay.\n\n📝 <b>Новый аккаунт</b> — регистрация прямо в Telegram, бот подключится сам.\n🔗 <b>Уже есть аккаунт</b> — на сайте: Профиль → Telegram-бот → Подключить.',
        { parse_mode: 'HTML', reply_markup: joinKb() },
      );
      return null;
    }
    const { access } = botAccess(o.admins, u);
    if (access !== 'active') {
      await ctx.reply(
        access === 'blocked' ? 'Доступ к CrewPay закрыт администратором.' : 'Заявка ещё на рассмотрении — администратор откроет доступ, и бот заработает.',
      );
      return null;
    }
    return u;
  }

  async function requirePro(ctx: Context, u: BotUser, what: string): Promise<boolean> {
    if (botAccess(o.admins, u).plan.pro) return true;
    const v = proView(u);
    v.kb.row().text('🎁 Pro бесплатно — пригласить коллегу', 'inv');
    await ctx.reply(`${what} — в CrewPay Pro.\n\n${v.text}`, { parse_mode: 'HTML', reply_markup: v.kb });
    return false;
  }

  // ---------- подписка и оплата ----------

  const providers = (): Provider[] => (o.pay?.price ? enabledProviders(o.pay.config) : []);
  const PROVIDER: Record<Provider, string> = { payme: 'Payme', click: 'Click' };
  const ddmmyyyy = (d: Date | string) => new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(d));
  const sum = (n: number) => new Intl.NumberFormat('ru-RU').format(n).replace(/\u00a0/g, ' ');
  const termName = (m: number) => (m === 1 ? '1 месяц' : m < 5 ? `${m} месяца` : `${m} месяцев`);

  function proView(u: BotUser) {
    const plan = botAccess(o.admins, u).plan;
    const lines = [
      plan.admin
        ? '⭐ Вы администратор — Pro без ограничений.'
        : plan.pro
          ? `⭐ <b>Pro</b> до ${ddmmyyyy(plan.until!)}${plan.source === 'trial' ? ' (пробный период)' : ''}.`
          : '⭐ <b>CrewPay Pro</b>: журнал рейсов, сверка листков, PDF-отчёты, бот и мини-приложение.',
    ];
    const kb = new InlineKeyboard();
    const ps = providers();
    if (!plan.admin && ps.length && o.pay) {
      lines.push('', `Стоимость — ${sum(o.pay.price)} сум в месяц. Выберите срок${plan.pro ? ' продления' : ''}:`);
      o.pay.terms.forEach((m, i) => {
        kb.text(`${termName(m)} · ${sum(o.pay!.price * m)}`, `p:${m}`);
        if (i % 2 === 1) kb.row();
      });
    } else if (!plan.admin) {
      lines.push('', 'Оформить можно на сайте: Профиль → Подписка.');
      kb.url('🌐 Открыть подписку', `${site}/`);
    }
    return { text: lines.join('\n'), kb };
  }

  async function showPro(ctx: Context) {
    const u = await who(ctx);
    if (!u) return;
    const v = proView(u);
    await ctx.reply(v.text, { parse_mode: 'HTML', reply_markup: v.kb });
  }
  bot.command(['pro', 'subscribe'], showPro);

  // Срок выбран → способ оплаты (или сразу ссылка, если способ один).
  bot.callbackQuery(/^p:(\d{1,2})(?::(payme|click))?$/, async (ctx) => {
    const u = await who(ctx);
    if (!u || !o.pay) return ctx.answerCallbackQuery();
    const months = Number(ctx.match[1]);
    if (!o.pay.terms.includes(months)) return ctx.answerCallbackQuery();
    const ps = providers();
    const provider = (ctx.match[2] as Provider | undefined) ?? (ps.length === 1 ? ps[0] : undefined);
    if (!provider) {
      await ctx.answerCallbackQuery();
      const kb = new InlineKeyboard();
      for (const p of ps) kb.text(PROVIDER[p], `p:${months}:${p}`);
      return ctx.editMessageText(`Pro на ${termName(months)} — ${sum(o.pay.price * months)} сум. Чем оплатить?`, { reply_markup: kb }).catch(() => {});
    }
    if (!ps.includes(provider)) return ctx.answerCallbackQuery({ text: 'Этот способ оплаты недоступен' });
    const order = await createOrder(o.db, o.pay.config, { userId: u.id, months, provider, price: o.pay.price, returnUrl: (id) => `${site}/?paid=${id}` });
    await ctx.answerCallbackQuery();
    await ctx
      .editMessageText(
        `🧾 Заказ №${order.orderId}: Pro на ${termName(months)} — <b>${sum(o.pay.price * months)} сум</b>.\nНажмите кнопку — откроется ${PROVIDER[provider]}. После оплаты Pro включится сам, бот пришлёт подтверждение.`,
        { parse_mode: 'HTML', reply_markup: new InlineKeyboard().url(`💳 Оплатить в ${PROVIDER[provider]}`, order.url) },
      )
      .catch(() => {});
  });

  /** Оплата прошла (вызывает обработчик Payme/Click после фиксации). */
  async function notifyPaid(orderId: number) {
    const [row] = await o.db
      .select({ status: orders.status, months: orders.months, telegramId: users.telegramId, proUntil: users.proUntil })
      .from(orders)
      .innerJoin(users, eq(users.id, orders.userId))
      .where(eq(orders.id, orderId))
      .limit(1);
    if (!row || row.status !== 'paid' || !row.telegramId) return;
    await bot.api.sendMessage(
      row.telegramId,
      `✅ Оплата получена — заказ №${orderId}. Pro продлён на ${termName(row.months)}${row.proUntil ? `, до ${ddmmyyyy(row.proUntil)}` : ''}. Спасибо!`,
      { reply_markup: mainKeyboard },
    );
  }

  // ---------- приглашение коллег ----------

  async function inviteText(u: BotUser) {
    const r = await referralOf(o.db, u.id);
    const url = `${site}/?ref=${r.code}`;
    const text = [
      '🤝 <b>Пригласите коллег</b>',
      '',
      `Коллега регистрируется по вашей ссылке — после одобрения доступа вам обоим <b>+${REF_BONUS_DAYS} дней Pro</b>.`,
      '',
      `Ваша ссылка: ${url}`,
      r.invited ? `\nПришло по ссылке: ${r.invited}, бонус начислен: ${r.rewarded}.` : '',
    ].join('\n');
    const share = `https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent('CrewPay — налёт и зарплата экипажа по Положению: считает до тийина и сверяет с листком. Регистрируйся по ссылке — нам обоим по 2 недели Pro.')}`;
    return { text, kb: new InlineKeyboard().url('📤 Отправить коллеге', share) };
  }
  bot.callbackQuery('inv', async (ctx) => {
    await ctx.answerCallbackQuery();
    const u = await who(ctx);
    if (!u) return;
    const v = await inviteText(u);
    await ctx.reply(v.text, { parse_mode: 'HTML', reply_markup: v.kb, link_preview_options: { is_disabled: true } });
  });
  bot.command(['invite', 'ref'], async (ctx) => {
    const u = await who(ctx);
    if (!u) return;
    const v = await inviteText(u);
    await ctx.reply(v.text, { parse_mode: 'HTML', reply_markup: v.kb, link_preview_options: { is_disabled: true } });
  });

  // ---------- календарь рейсов ----------

  bot.command(['calendar', 'cal'], async (ctx) => {
    const u = await who(ctx);
    if (!u || !(await requirePro(ctx, u, '📅 Календарь рейсов'))) return;
    const l = await calendarLinks(o.db, u.id, site);
    await ctx.reply(
      [
        '📅 <b>Календарь рейсов</b>',
        '',
        'Рейсы из журнала сами появятся в календаре телефона и будут обновляться. У рейсов из ростера — время вылета и напоминание за 3 часа.',
        '',
        '<b>iPhone:</b> Настройки → Приложения → Календарь → Учётные записи календаря → Добавить учётную запись → Другое → «Добавить подписной календарь» — вставьте ссылку:',
        `<code>${l.url}</code>`,
        '',
        '<b>Android / Google:</b> кнопка ниже.',
        '',
        'Ссылка личная — не пересылайте её. Сменить ссылку можно на сайте в профиле.',
      ].join('\n'),
      { parse_mode: 'HTML', reply_markup: new InlineKeyboard().url('📅 Google Календарь', l.google), link_preview_options: { is_disabled: true } },
    );
  });

  /** Приглашённый получил доступ → пригласившему сообщение о бонусе. */
  async function notifyReferral(referrer: { telegramId: number | null; until: Date } | null) {
    if (!referrer?.telegramId) return;
    await bot.api
      .sendMessage(referrer.telegramId, `🎁 Коллега по вашему приглашению получил доступ — вам +${REF_BONUS_DAYS} дней Pro, до ${ddmmyyyy(referrer.until)}.`)
      .catch(() => {});
  }

  const help = () =>
    [
      ...(app ? [`<b>${ADD}</b> — быстрое добавление рейса.`] : []),
      'Или напишите рейс сообщением: <code>05.12 TAS-DXB 6:00 3:02</code>',
      '<i>дата, маршрут, полётное, ночные; без даты — сегодня; DH — перелёт пассажиром</i>',
      '',
      `${BTN.month} — сколько придёт на руки`,
      `${BTN.flights} — рейсы месяца`,
      `${BTN.pdf} — отчёт за месяц`,
      '🧾 Пришлите PDF расчётного листка — бот сверит его.',
      '',
      '/settings — уведомления · /calendar — рейсы в календарь',
      `/pro — подписка · /invite — пригласить коллег (+${REF_BONUS_DAYS} дней Pro)`,
    ].join('\n');

  // ---------- старт и привязка ----------

  bot.command('start', async (ctx) => {
    const code = ctx.match?.trim();
    const ref = /^ref_([A-Za-z0-9]{4,16})$/.exec(code ?? '');
    if (ref && ctx.from && !(await userByTelegram(o.db, ctx.from.id)))
      return ctx.reply(
        `Привет! Коллега пригласил вас в <b>CrewPay</b> — налёт, сумма к выплате и сверка расчётного листка.\n\nЗарегистрируйтесь — после одобрения доступа вам обоим +${REF_BONUS_DAYS} дней Pro.`,
        { parse_mode: 'HTML', reply_markup: joinKb(ref[1]) },
      );
    if (ref) return ctx.reply(help(), { parse_mode: 'HTML', reply_markup: mainKeyboard });
    if (code && ctx.from) {
      const u = await redeemLinkCode(o.db, code, { id: ctx.from.id, username: ctx.from.username });
      if (!u) return ctx.reply('Ссылка устарела или уже использована. Получите новую на сайте: Профиль → Telegram-бот.', { reply_markup: linkHint() });
      const { access } = botAccess(o.admins, u);
      await ctx.reply(`✅ Telegram подключён к <b>${esc(u.email)}</b>.`, { parse_mode: 'HTML', reply_markup: mainKeyboard });
      if (access !== 'active') return ctx.reply('Доступ ещё не открыт администратором — бот заработает сразу после этого.');
      return ctx.reply(help(), { parse_mode: 'HTML', reply_markup: mainKeyboard });
    }
    const u = ctx.from ? await userByTelegram(o.db, ctx.from.id) : null;
    if (!u)
      return ctx.reply(
        [
          'Привет! Это <b>CrewPay</b> — налёт и зарплата экипажа прямо в Telegram.',
          '',
          '✈️ рейс за пару нажатий, ночные и праздничные — сами',
          '💰 сколько придёт на руки и когда',
          '🧾 сверка расчётного листка',
          '',
          'Зарегистрируйтесь прямо здесь — бот подключится сам. Уже есть аккаунт? Войдите там же.',
        ].join('\n'),
        { parse_mode: 'HTML', reply_markup: joinKb() },
      );
    return ctx.reply(help(), { parse_mode: 'HTML', reply_markup: mainKeyboard });
  });

  bot.command('help', (ctx) => ctx.reply(help(), { parse_mode: 'HTML', reply_markup: mainKeyboard }));
  bot.hears(BTN.help, (ctx) => ctx.reply(help(), { parse_mode: 'HTML', reply_markup: mainKeyboard }));

  bot.command('unlink', async (ctx) => {
    const u = ctx.from ? await userByTelegram(o.db, ctx.from.id) : null;
    if (!u) return ctx.reply('Этот Telegram не подключён.');
    await unlinkTelegram(o.db, u.id);
    return ctx.reply('Telegram отключён от аккаунта. Подключить снова можно на сайте.', { reply_markup: { remove_keyboard: true } });
  });

  // ---------- итог месяца ----------

  async function monthText(u: BotUser, month: string): Promise<string> {
    const reg = await o.regulation();
    const m = await loadMonth(o.db, u.id, month);
    if (!m) return `📊 <b>${monthName(month)}</b>\nРасчёта за этот месяц ещё нет. Добавьте рейс сообщением или заполните месяц на сайте.`;
    const v = viewMonth(reg, month, m.state);
    const pos = findPosition(reg, m.state.periods.at(-1)!.category, v.position)?.label ?? '';
    const lines = [`📊 <b>${monthName(month)}</b>${pos ? ` · ${esc(pos)}` : ''}`];
    if (v.totals.count)
      lines.push(
        `Рейсов ${v.totals.count} · налёт ${formatDuration(v.totals.flightMin)} · ночь ${formatDuration(v.totals.nightMin)}${
          v.totals.deadheadMin ? ` · DH ${formatDuration(v.totals.deadheadMin)}` : ''
        }`,
      );
    if (v.result.errors.length) {
      lines.push('', `⚠️ ${esc(v.result.errors.slice(0, 3).join(' '))}`, 'Поправьте данные на сайте.');
      return lines.join('\n');
    }
    lines.push('');
    for (const p of v.result.periods)
      for (const l of p.lines) if (l.part !== 'info' && l.amount) lines.push(`${esc(l.title)}: ${money(l.amount)}`);
    if (v.result.extras) lines.push(`Прочие начисления: ${money(v.result.extras)}`);
    lines.push('', `Начислено: <b>${money(v.result.total)}</b>`, `НДФЛ: −${money(v.result.tax)}`, `💰 К выплате: <b>${money(v.result.net)} сум</b>`);
    const ol = v.outlook;
    if (ol.forecast.length)
      lines.push('', `📈 Если налетать ещё: ${ol.forecast.map((f) => `+${String(f.hours).replace('.', ',')} ч → +${moneyRounded(f.net)}`).join(', ')}`);
    const pays = payouts(reg, month, v.result);
    if (pays.length) lines.push(`💸 ${pays.map((p) => `${p.kind === 'salary' ? 'оклад' : 'сдельная'} до ${dm(isoDay(p.date))} ≈ ${moneyRounded(p.net)}`).join(' · ')}`);
    lines.push('', '<i>Справочный расчёт — не официальный документ.</i>');
    return lines.join('\n');
  }

  const monthNav = (month: string) =>
    new InlineKeyboard()
      .text(`◀ ${monthName(shiftMonth(month, -1)).split(' ')[0]}`, `m:${shiftMonth(month, -1)}`)
      .text(`${monthName(shiftMonth(month, 1)).split(' ')[0]} ▶`, `m:${shiftMonth(month, 1)}`)
      .row()
      .text('🖼 Карточкой', `card:${month}`);

  /** Картинка «Итог месяца» или null, если считать нечего. */
  async function monthCard(u: BotUser, month: string): Promise<Buffer | null> {
    const m = await loadMonth(o.db, u.id, month);
    if (!m) return null;
    const reg = await o.regulation();
    const v = viewMonth(reg, month, m.state);
    if (v.result.errors.length || !v.totals.count) return null;
    const position = findPosition(reg, m.state.periods.at(-1)!.category, v.position)?.label;
    return renderMonthCard({ month: monthName(month), position, net: v.result.net, ...v.totals });
  }

  async function showMonth(ctx: Context) {
    const u = await who(ctx);
    if (!u || !(await requirePro(ctx, u, 'Расчёт налёта и зарплаты'))) return;
    const month = currentMonth();
    await ctx.reply(await monthText(u, month), { parse_mode: 'HTML', reply_markup: monthNav(month) });
  }
  bot.command('month', showMonth);
  bot.hears(BTN.month, showMonth);

  bot.callbackQuery(/^m:(\d{4}-\d{2})$/, async (ctx) => {
    const u = await who(ctx);
    await ctx.answerCallbackQuery();
    if (!u || !botAccess(o.admins, u).plan.pro) return;
    const month = ctx.match[1];
    await ctx.editMessageText(await monthText(u, month), { parse_mode: 'HTML', reply_markup: monthNav(month) }).catch(() => {});
  });

  bot.callbackQuery(/^card:(\d{4}-\d{2})$/, async (ctx) => {
    const u = await who(ctx);
    if (!u || !botAccess(o.admins, u).plan.pro) return ctx.answerCallbackQuery();
    const month = ctx.match[1];
    const png = await monthCard(u, month).catch((e) => (console.error('telegram card:', e), null));
    if (!png) return ctx.answerCallbackQuery({ text: 'За этот месяц пока нечего показать — добавьте рейсы.', show_alert: true });
    await ctx.answerCallbackQuery();
    await ctx.replyWithPhoto(new InputFile(png, `crewpay-${month}.png`), { caption: `Итог за ${monthName(month)} · crewpay.uz` });
  });

  // ---------- журнал рейсов ----------

  async function flightsView(u: BotUser, month: string) {
    const reg = await o.regulation();
    const m = await loadMonth(o.db, u.id, month);
    const kb = new InlineKeyboard();
    if (!m) return { text: `📋 <b>${monthName(month)}</b>\nРейсов пока нет.`, kb: monthNavFlights(kb, month) };
    const v = viewMonth(reg, month, m.state);
    if (!v.flights.length) return { text: `📋 <b>${monthName(month)}</b>\nРейсов пока нет. Напишите, например: <code>05.12 TAS-DXB 6:00 3:02 9:42</code>`, kb: monthNavFlights(kb, month) };
    const shown = v.flights.slice(-20);
    const lines = [`📋 <b>${monthName(month)}</b> · ${v.totals.count} ${plural(v.totals.count)} · налёт ${formatDuration(v.totals.flightMin)} · ночь ${formatDuration(v.totals.nightMin)}`, ''];
    if (v.flights.length > shown.length) lines.push(`…и ещё ${v.flights.length - shown.length} раньше (все — на сайте)`);
    shown.forEach((f) => lines.push(flightLine(f)));
    lines.push('', 'Чтобы удалить рейс, нажмите на него ниже.');
    shown.forEach((f, i) => {
      kb.text(`🗑 ${dm(f.date)} ${f.route || ''}`.trim(), `d:${month}:${f.id}`);
      if (i % 2 === 1) kb.row();
    });
    kb.row();
    return { text: lines.join('\n'), kb: monthNavFlights(kb, month) };
  }
  const monthNavFlights = (kb: InlineKeyboard, month: string) =>
    kb.text(`◀ ${monthName(shiftMonth(month, -1)).split(' ')[0]}`, `f:${shiftMonth(month, -1)}`).text(`${monthName(shiftMonth(month, 1)).split(' ')[0]} ▶`, `f:${shiftMonth(month, 1)}`);

  async function showFlights(ctx: Context) {
    const u = await who(ctx);
    if (!u || !(await requirePro(ctx, u, 'Журнал рейсов'))) return;
    const { text, kb } = await flightsView(u, currentMonth());
    await ctx.reply(text, { parse_mode: 'HTML', reply_markup: kb });
  }
  bot.command('flights', showFlights);
  bot.hears([BTN.flights, OLD_FLIGHTS], showFlights);

  bot.callbackQuery(/^f:(\d{4}-\d{2})$/, async (ctx) => {
    const u = await who(ctx);
    await ctx.answerCallbackQuery();
    if (!u) return;
    const { text, kb } = await flightsView(u, ctx.match[1]);
    await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: kb }).catch(() => {});
  });

  bot.callbackQuery(/^d:(\d{4}-\d{2}):([\w-]{1,40})$/, async (ctx) => {
    const u = await who(ctx);
    if (!u) return ctx.answerCallbackQuery();
    const [, month, id] = ctx.match;
    const n = await removeFlights(o.db, await o.regulation(), u.id, month, [id]);
    await ctx.answerCallbackQuery({ text: n ? 'Рейс удалён' : 'Уже удалён' });
    const { text, kb } = await flightsView(u, month);
    await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: kb }).catch(() => {});
  });

  bot.callbackQuery(/^u:([\w-]{6,16})$/, async (ctx) => {
    const u = await who(ctx);
    const item = undo.get(ctx.match[1]);
    if (!u || !item || item.userId !== u.id) return ctx.answerCallbackQuery({ text: 'Отменить уже нельзя' });
    undo.delete(ctx.match[1]);
    const n = await removeFlights(o.db, await o.regulation(), u.id, item.month, item.ids);
    await ctx.answerCallbackQuery({ text: n ? 'Отменено' : 'Уже удалено' });
    await ctx.editMessageText(`↩️ Отменено: ${n} ${plural(n)} за ${monthName(item.month)}.`).catch(() => {});
  });

  // ---------- PDF-отчёт ----------

  async function sendPdf(ctx: Context) {
    const u = await who(ctx);
    if (!u || !(await requirePro(ctx, u, 'PDF-отчёт'))) return;
    const reg = await o.regulation();
    const month = currentMonth();
    const m = await loadMonth(o.db, u.id, month);
    if (!m) return ctx.reply(`За ${monthName(month)} ещё нет расчёта.`);
    const state = sanitize(reg, { ...m.state, month } as Partial<AppState>);
    const [p] = await o.db.select().from(profiles).where(eq(profiles.userId, u.id)).limit(1);
    let recon = null;
    if (m.payslipId) {
      const [ps] = await o.db
        .select({ parsed: payslips.parsed, filename: payslips.filename, createdAt: payslips.createdAt })
        .from(payslips)
        .where(eq(payslips.id, m.payslipId))
        .limit(1);
      if (ps) recon = { rows: reconcile(reg, m.state.settings as Settings, ps.parsed as Payslip, toMonthInput(state)), filename: ps.filename, uploadedAt: ps.createdAt };
    }
    await ctx.replyWithChatAction('upload_document');
    try {
      const pdf = await renderReport(reg, {
        month,
        state: { norm: state.norm, periods: state.periods, extras: state.extras, settings: { ...DEFAULT_SETTINGS, ...m.state.settings } },
        profile: (p?.data as Record<string, string>) ?? null,
        recon,
        siteUrl: site,
        generatedAt: new Date(),
      });
      await ctx.replyWithDocument(new InputFile(pdf, `CrewPay-${month}.pdf`), { caption: `Отчёт за ${monthName(month)}` });
    } catch (e) {
      await ctx.reply(`Не удалось построить отчёт: ${e instanceof Error ? e.message : 'ошибка'}. Проверьте данные на сайте.`);
    }
  }
  bot.command('pdf', sendPdf);
  bot.hears(BTN.pdf, sendPdf);

  // ---------- расчётный листок ----------

  /** Распознанный листок и сверка с сохранённым расчётом месяца: что не сошлось и на сколько. */
  async function payslipText(userId: string, parsed: Payslip, from: 'bot' | 'site' = 'bot'): Promise<string> {
    const reg = await o.regulation();
    const month = parsed.month!;
    const lines = [`🧾 Листок за <b>${monthName(month)}</b> ${from === 'site' ? 'загружен на сайте' : 'распознан'}.`];
    if (parsed.gross) lines.push(`Начислено: ${money(parsed.gross)}`);
    if (parsed.net) lines.push(`К выплате по листку: <b>${money(parsed.net)} сум</b>`);
    const m = await loadMonth(o.db, userId, month);
    if (m) {
      const state = sanitize(reg, { ...m.state, month } as Partial<AppState>);
      const rows = reconcile(reg, m.state.settings as Settings, parsed, toMonthInput(state));
      const bad = rows.filter((x) => !x.ok);
      lines.push('', bad.length ? `⚠️ Расхождений с расчётом: ${bad.length}` : `✅ Все ${rows.length} строк совпадают с расчётом`);
      for (const x of bad.slice(0, 8)) {
        const diff = x.slip - x.calc;
        lines.push(`• ${esc(x.label)}: листок ${money(x.slip)}, расчёт ${money(x.calc)} (${diff > 0 ? '+' : '−'}${money(Math.abs(diff))})`);
      }
      if (bad.length) lines.push('', 'Проверьте налёт и ночные за месяц; подробная сверка — на сайте, вкладка «Расчёт».');
    } else lines.push('', 'Расчёта за этот месяц ещё нет — откройте сайт, листок уже там: месяц заполнится из него.');
    return lines.join('\n');
  }

  bot.on('message:document', async (ctx) => {
    const u = await who(ctx);
    if (!u) return;
    const doc = ctx.message.document;
    if (doc.mime_type !== 'application/pdf' && !/\.pdf$/i.test(doc.file_name ?? '')) return ctx.reply('Пришлите расчётный листок в PDF.');
    if (!(await requirePro(ctx, u, 'Загрузка расчётного листка'))) return;
    if ((doc.file_size ?? 0) > 5 * 1024 * 1024) return ctx.reply('Файл больше 5 МБ.');
    await ctx.replyWithChatAction('typing');
    const file = await ctx.getFile();
    const res = await fetch(`https://api.telegram.org/file/bot${o.token}/${file.file_path}`);
    if (!res.ok) return ctx.reply('Не удалось скачать файл из Telegram, попробуйте ещё раз.');
    const reg = await o.regulation();
    try {
      const r = await storePayslip(o.db, reg, u.id, doc.file_name ?? 'payslip.pdf', new Uint8Array(await res.arrayBuffer()));
      await ctx.reply(await payslipText(u.id, r.parsed), { parse_mode: 'HTML' });
    } catch (e) {
      await ctx.reply(e instanceof PayslipError ? e.message : 'Не удалось обработать листок.');
    }
  });

  // ---------- уведомления ----------

  const REMIND_HOURS = [19, 20, 21, 22, 23];
  function settingsView(u: { remindHour: number | null; monthlyOn: boolean }) {
    const text = [
      '🔔 <b>Уведомления</b>',
      '',
      `Напоминание о рейсе: <b>${u.remindHour == null ? 'выключено' : `в ${u.remindHour}:00`}</b>`,
      'Бот спросит, летали ли вы сегодня, и предложит вероятный рейс одной кнопкой. Если рейс за сегодня уже есть — промолчит.',
      '',
      `Итог месяца и дни выплат: <b>${u.monthlyOn ? 'включены' : 'выключены'}</b>`,
      'Сколько начислено за прошлый месяц, в дни выплат (15-го и 30-го) — сколько придёт, и напоминание прислать листок.',
    ].join('\n');
    const kb = new InlineKeyboard();
    kb.text(u.remindHour == null ? '• выкл' : 'выкл', 'n:r:off');
    for (const h of REMIND_HOURS) kb.text(`${u.remindHour === h ? '• ' : ''}${h}:00`, `n:r:${h}`);
    kb.row().text(u.monthlyOn ? '📊 Итог месяца: выключить' : '📊 Итог месяца: включить', `n:m:${u.monthlyOn ? 'off' : 'on'}`);
    return { text, kb };
  }

  async function showSettings(ctx: Context) {
    const u = await who(ctx);
    if (!u) return;
    const v = settingsView(u);
    await ctx.reply(v.text, { parse_mode: 'HTML', reply_markup: v.kb });
  }
  bot.command(['settings', 'notify'], showSettings);

  bot.callbackQuery(/^n:(r|m):(off|on|\d{1,2})$/, async (ctx) => {
    const u = await who(ctx);
    if (!u) return ctx.answerCallbackQuery();
    const [, what, val] = ctx.match;
    if (what === 'r') {
      const h = val === 'off' ? null : Number(val);
      if (h != null && !REMIND_HOURS.includes(h)) return ctx.answerCallbackQuery();
      await setNotify(o.db, u.id, { remindHour: h });
      u.remindHour = h;
    } else {
      await setNotify(o.db, u.id, { monthlyOn: val === 'on' });
      u.monthlyOn = val === 'on';
    }
    await ctx.answerCallbackQuery({ text: 'Сохранено' });
    const v = settingsView(u);
    await ctx.editMessageText(v.text, { parse_mode: 'HTML', reply_markup: v.kb }).catch(() => {});
  });

  // Вероятный рейс из напоминания: маршрут и дата в кнопке, время — из прошлого такого же рейса.
  bot.callbackQuery(/^q:([A-Z]{3}(?:-[A-Z]{3})+):(\d{4}-\d{2}-\d{2})$/, async (ctx) => {
    const u = await who(ctx);
    if (!u) return ctx.answerCallbackQuery();
    const [, route, date] = ctx.match;
    const known = (await routeMemory(o.db, u.id)).get(route);
    if (!known) return ctx.answerCallbackQuery({ text: 'Время этого маршрута не найдено — добавьте рейс вручную' });
    await ctx.answerCallbackQuery({ text: `Добавляю ${route}` });
    await ctx.editMessageReplyMarkup().catch(() => {});
    const line = `${dm(date)} ${route} ${known.block} ${known.night || '0:00'} ${known.duty || ''} ${known.dh ? 'DH' : ''}`.trim();
    await replyAdded(ctx, u, await addFlightsFromText(o.db, await o.regulation(), u.id, line));
  });
  bot.callbackQuery('q:none', async (ctx) => {
    await ctx.answerCallbackQuery({ text: 'Хорошо, до завтра' });
    await ctx.deleteMessage().catch(() => {});
  });

  /** Напоминание: летали сегодня? Если рейс за сегодня уже есть — молчим. */
  async function sendReminder(u: BotUser, now: Date) {
    if (!botAccess(o.admins, u).plan.pro) return false;
    const day = today(now);
    const flights = await userFlights(o.db, u.id);
    if (flights.some((f) => f.date === day)) return false;
    const s = nextLikely(flights, day);
    const kb = new InlineKeyboard();
    if (s) kb.text(`➕ ${s.flight.dh ? 'DH ' : ''}${s.flight.route} · ${s.flight.block}`, `q:${s.flight.route.toUpperCase()}:${day}`).row();
    if (app) kb.webApp(ADD, app).row();
    kb.text('Сегодня не летал', 'q:none');
    await bot.api.sendMessage(u.telegramId!, s ? `✈️ Летали сегодня? Похоже на <b>${esc(s.flight.route)}</b> — добавьте одним нажатием.` : '✈️ Летали сегодня? Добавьте рейс — это 10 секунд.', {
      parse_mode: 'HTML',
      reply_markup: kb,
    });
    return true;
  }

  async function sendMonthly(u: BotUser & { month: string }) {
    if (!botAccess(o.admins, u).plan.pro) return false;
    const m = await loadMonth(o.db, u.id, u.month);
    if (!m) return false;
    const text = await monthText(u, u.month);
    const png = await monthCard(u, u.month).catch((e) => (console.error('telegram card:', e), null));
    if (png) await bot.api.sendPhoto(u.telegramId!, new InputFile(png, `crewpay-${u.month}.png`)).catch((e) => console.error('telegram card send:', e));
    await bot.api.sendMessage(u.telegramId!, `🗓 <b>Итог за ${monthName(u.month)}</b>\n\n${text}\n\n🧾 Придёт расчётный листок — пришлите PDF сюда, сверю построчно.`, { parse_mode: 'HTML' });
    return true;
  }

  /** День выплаты: сколько примерно придёт и просьба прислать листок. */
  async function sendPayday(u: BotUser & { month: string; kinds: ('salary' | 'piece')[] }) {
    if (!botAccess(o.admins, u).plan.pro) return false;
    const m = await loadMonth(o.db, u.id, u.month);
    if (!m) return false;
    const reg = await o.regulation();
    const v = viewMonth(reg, u.month, m.state);
    if (v.result.errors.length) return false;
    const due = payouts(reg, u.month, v.result).filter((p) => u.kinds.includes(p.kind));
    if (!due.length) return false;
    const what = due.map((p) => `${p.kind === 'salary' ? 'оклад' : 'сдельная часть'} ≈ <b>${moneyRounded(p.net)} сум</b>`).join(', ');
    await bot.api.sendMessage(u.telegramId!, `💸 Сегодня срок выплаты за ${monthName(u.month)}: ${what}.\n\nПришёл расчётный листок? Пришлите PDF сюда — сверю построчно.`, { parse_mode: 'HTML' });
    return true;
  }

  /** Раз в несколько минут: напоминания и итоги месяца. Возвращает число отправленных сообщений. */
  async function tick(now = new Date()): Promise<number> {
    let sent = 0;
    for (const u of await claimReminders(o.db, now)) {
      if (botAccess(o.admins, u).access !== 'active') continue;
      sent += Number(await sendReminder(u, now).catch((e) => (console.error('telegram remind:', e), false)));
    }
    for (const u of await claimPayday(o.db, await o.regulation(), now)) {
      if (botAccess(o.admins, u).access !== 'active') continue;
      sent += Number(await sendPayday(u).catch((e) => (console.error('telegram payday:', e), false)));
    }
    for (const u of await claimMonthly(o.db, now)) {
      if (botAccess(o.admins, u).access !== 'active') continue;
      sent += Number(await sendMonthly(u).catch((e) => (console.error('telegram monthly:', e), false)));
    }
    return sent;
  }

  // ---------- администратор ----------

  bot.callbackQuery(/^a:([0-9a-f-]{36}):(active|blocked)$/, async (ctx) => {
    const admin = ctx.from ? await userByTelegram(o.db, ctx.from.id) : null;
    if (!admin || !o.admins.has(admin.email)) return ctx.answerCallbackQuery({ text: 'Только для администратора' });
    const [, userId, status] = ctx.match;
    const [target] = await o.db.select({ email: users.email, telegramId: users.telegramId }).from(users).where(eq(users.id, userId)).limit(1);
    if (!target) return ctx.answerCallbackQuery({ text: 'Пользователь не найден' });
    const res = await setAccess(o.db, userId, status as 'active' | 'blocked', o.trialDays);
    await notifyReferral(res.referrer);
    await ctx.answerCallbackQuery({ text: status === 'active' ? 'Доступ открыт' : 'Отклонено' });
    await ctx
      .editMessageText(`${status === 'active' ? '✅ Доступ открыт' : '❌ Отклонено'}: ${esc(target.email)}`, { parse_mode: 'HTML' })
      .catch(() => {});
    if (status === 'active' && target.telegramId)
      await bot.api.sendMessage(target.telegramId, '✅ Администратор открыл доступ к CrewPay — можно пользоваться.', { reply_markup: mainKeyboard }).catch(() => {});
  });

  /** Новая регистрация → администраторам с подключённым Telegram, с кнопками решения. */
  async function notifyNewUser(u: { id: string; email: string; name: string }) {
    const rows = await o.db.select({ email: users.email, telegramId: users.telegramId }).from(users);
    const targets = rows.filter((r) => o.admins.has(r.email) && r.telegramId);
    const kb = new InlineKeyboard().text('✅ Открыть доступ', `a:${u.id}:active`).text('❌ Отклонить', `a:${u.id}:blocked`);
    for (const t of targets)
      await bot.api
        .sendMessage(t.telegramId!, `🆕 Новая регистрация в CrewPay\n<b>${esc(u.email)}</b>${u.name ? ` · ${esc(u.name)}` : ''}`, { parse_mode: 'HTML', reply_markup: kb })
        .catch((e) => console.error('telegram notify:', e));
  }

  // ---------- рейсы сообщением ----------

  async function replyAdded(ctx: Context, u: BotUser, r: Awaited<ReturnType<typeof addFlightsFromText>>) {
    const reg = await o.regulation();
    for (const a of r.added) {
      const m = await loadMonth(o.db, u.id, a.month);
      const v = m ? viewMonth(reg, a.month, m.state) : null;
      const lines = [`✅ ${a.flights.length === 1 ? 'Добавлен рейс' : `Добавлено ${a.flights.length} ${plural(a.flights.length)}`} · ${monthName(a.month)}`];
      a.flights.forEach((f) => lines.push(flightLine(f)));
      if (v) {
        lines.push('', `За месяц: ${v.totals.count} ${plural(v.totals.count)} · налёт ${formatDuration(v.totals.flightMin)} · ночь ${formatDuration(v.totals.nightMin)}`);
        if (!v.result.errors.length) lines.push(`💰 К выплате ≈ <b>${money(v.result.net)} сум</b>`);
      }
      const key = randomBytes(6).toString('base64url');
      const last = a.flights[a.flights.length - 1];
      undo.set(key, { userId: u.id, month: a.month, ids: a.flights.map((f) => f.id), at: Date.now(), last });
      const kb = new InlineKeyboard().text('↩️ Отменить', `u:${key}`);
      if (last.route.includes('-')) kb.text(`🔁 ${last.route.split('-').reverse().join('-')}`, `r:${key}`);
      await ctx.reply(lines.join('\n'), { parse_mode: 'HTML', reply_markup: kb, link_preview_options: { is_disabled: true } });
    }
    if (r.rejected.length)
      await ctx.reply(`Не добавлено:\n${r.rejected.slice(0, 10).map((x) => `• ${esc(x.line)} — ${esc(x.reason)}`).join('\n')}`, { parse_mode: 'HTML' });
  }

  // «🔁 Обратный рейс»: тот же день, маршрут наоборот, время — из прошлого такого же рейса.
  bot.callbackQuery(/^r:([\w-]{6,16})$/, async (ctx) => {
    const u = await who(ctx);
    const item = undo.get(ctx.match[1]);
    if (!u || !item?.last || item.userId !== u.id) return ctx.answerCallbackQuery({ text: 'Кнопка устарела — напишите рейс сообщением' });
    const back = item.last.route.split('-').reverse().join('-');
    const known = (await routeMemory(o.db, u.id)).get(back);
    if (!known) {
      await ctx.answerCallbackQuery();
      const kb = app ? new InlineKeyboard().webApp(ADD, app) : undefined;
      return ctx.reply(`Рейсов ${back} ещё не было — напишите время: <code>${dm(item.last.date)} ${back} 3:00</code>`, { parse_mode: 'HTML', reply_markup: kb });
    }
    await ctx.answerCallbackQuery({ text: `Добавляю ${back}` });
    const line = `${dm(item.last.date)} ${back} ${known.block} ${known.night || '0:00'} ${known.duty || ''} ${known.dh ? 'DH' : ''}`.trim();
    await replyAdded(ctx, u, await addFlightsFromText(o.db, await o.regulation(), u.id, line));
  });

  bot.on('message:text', async (ctx) => {
    const text = ctx.message.text;
    if (text.startsWith('/')) return ctx.reply('Не знаю такой команды. /help — что умеет бот.');
    const u = await who(ctx);
    if (!u) return;
    if (!(await requirePro(ctx, u, 'Журнал рейсов'))) return;
    const reg = await o.regulation();
    const r = await addFlightsFromText(o.db, reg, u.id, text);
    if (!r.added.length) {
      const why = r.needSetup
        ? 'Сначала откройте сайт, выберите должность, укажите оклад и нажмите «Сохранить» — бот возьмёт их оттуда.'
        : `Не понял. Пример: <code>05.12 TAS-DXB 6:00 3:02 9:42</code>${r.rejected[0] ? `\n(${esc(r.rejected[0].reason)})` : ''}`;
      return ctx.reply(why, { parse_mode: 'HTML', reply_markup: r.needSetup ? linkHint() : undefined });
    }
    await replyAdded(ctx, u, r);
    // Старые ключи отмены больше часа не нужны.
    for (const [k, v] of undo) if (Date.now() - v.at > 3600_000) undo.delete(k);
  });

  /** Листок загружен на сайте → сверка в Telegram (если подключён). */
  async function notifyPayslip(userId: string, parsed: Payslip) {
    const [u] = await o.db.select({ telegramId: users.telegramId }).from(users).where(eq(users.id, userId)).limit(1);
    if (!u?.telegramId || !parsed.month) return;
    await bot.api.sendMessage(u.telegramId, await payslipText(userId, parsed, 'site'), { parse_mode: 'HTML' }).catch((e) => console.error('telegram payslip:', e));
  }

  let timer: ReturnType<typeof setInterval> | null = null;

  /** Аватар бота — из public/telegram-avatar.png; ставим только когда файл изменился. */
  async function syncAvatar() {
    const file = await readFile(fileURLToPath(new URL('../dist/telegram-avatar.png', import.meta.url))).catch(() => null);
    if (!file) return;
    const hash = createHash('sha256').update(file).digest('hex').slice(0, 16);
    const [row] = await o.db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, 'bot_avatar')).limit(1);
    if (row?.value === hash) return;
    await bot.api.setMyProfilePhoto({ type: 'static', photo: new InputFile(file, 'crewpay.png') });
    await o.db
      .insert(appSettings)
      .values({ key: 'bot_avatar', value: hash })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: hash, updatedAt: new Date() } });
    console.log('telegram: аватар бота обновлён');
  }

  return {
    bot,
    notifyNewUser,
    notifyPayslip,
    notifyPaid,
    notifyReferral,
    tick,
    stop: () => timer && clearInterval(timer),
    verifyInitData: (initData: string) => verifyInitData(o.token, initData),
    sendDocument: async (chatId: number, file: Buffer, filename: string, caption: string) => {
      await bot.api.sendDocument(chatId, new InputFile(file, filename), { caption });
    },
    /** Имя бота для ссылок t.me/<имя>; известно после init(). */
    // До успешного init() (или если Telegram недоступен) grammY бросает исключение — сайт от этого падать не должен.
    username: () => {
      try {
        return bot.botInfo.username ?? null;
      } catch {
        return null;
      }
    },
    async init(webhookUrl: string | null) {
      await bot.init();
      await bot.api.setMyCommands([
        { command: 'month', description: 'Итог месяца' },
        { command: 'flights', description: 'Мои рейсы' },
        { command: 'pdf', description: 'PDF-отчёт' },
        { command: 'settings', description: 'Уведомления' },
        { command: 'pro', description: 'Подписка Pro' },
        { command: 'calendar', description: 'Рейсы в календарь телефона' },
        { command: 'invite', description: 'Пригласить коллег' },
        { command: 'help', description: 'Как пользоваться' },
      ]);
      // Тексты профиля бота: то, что видно до «Старт» и в поиске. Ошибка здесь не мешает запуску.
      const [desc] = await bot.api.getMyDescription().then((d) => [d.description]).catch(() => [null]);
      if (desc !== BOT_DESCRIPTION)
        await Promise.all([
          bot.api.setMyDescription(BOT_DESCRIPTION),
          bot.api.setMyShortDescription(BOT_SHORT_DESCRIPTION),
        ]).catch((e) => console.error('telegram description:', e));
      await syncAvatar().catch((e) => console.error('telegram avatar:', e));
      if (app)
        await bot.api.setChatMenuButton({ menu_button: { type: 'web_app', text: '➕ Рейс', web_app: { url: app } } }).catch((e) => console.error('telegram menu:', e));
      if (webhookUrl) {
        await bot.api.setWebhook(webhookUrl, { secret_token: webhookSecret(o.token), allowed_updates: ['message', 'callback_query'] });
        console.log(`telegram: @${bot.botInfo.username}, вебхук ${webhookUrl}`);
      } else {
        await bot.api.deleteWebhook();
        bot.start({ allowed_updates: ['message', 'callback_query'] }).catch((e) => console.error('telegram polling:', e));
        console.log(`telegram: @${bot.botInfo.username}, long polling`);
      }
      // Напоминания и итоги месяца: проверка каждые 5 минут.
      timer ??= setInterval(() => void tick().catch((e) => console.error('telegram tick:', e)), 5 * 60_000);
      timer.unref?.();
    },
  };
}

export const BOT_DESCRIPTION =
  'CrewPay — налёт и зарплата экипажа в Telegram.\n\n' +
  '✈️ Добавляйте рейсы одной строкой или в мини-приложении — ночные, праздничные часы и Dead Head посчитаются сами.\n' +
  '💰 Итог месяца: сколько придёт на руки и когда.\n' +
  '🧾 Сверка расчётного листка — пришлите PDF.\n' +
  '📅 Рейсы в календаре телефона.\n\n' +
  'Нажмите «Старт», чтобы начать.';
export const BOT_SHORT_DESCRIPTION = 'Налёт и зарплата пилотов и бортпроводников: рейсы, итог месяца, сверка листка. crewpay.uz';

function plural(n: number): string {
  const a = n % 10;
  const b = n % 100;
  if (a === 1 && b !== 11) return 'рейс';
  if (a >= 2 && a <= 4 && (b < 12 || b > 14)) return 'рейса';
  return 'рейсов';
}
