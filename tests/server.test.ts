// Интеграционные тесты API на настоящем Postgres. Нужна переменная TEST_DATABASE_URL.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import regJson from '../data/regulation.json';
import { createApp } from '../server/app';
import { Pow, solve } from '../server/captcha';
import { addFlightsFromText, createLinkCode, currentMonth, loadMonth, redeemLinkCode, removeFlights, shiftMonth, today, userByTelegram, viewMonth } from '../server/bot-service';
import { createTelegram, verifyInitData } from '../server/telegram';
import { createHmac } from 'node:crypto';
import { isoDay, paymentSchedule } from '../src/calc/paydates';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { connect, migrate, needsTls } from '../server/db';
import { extractItems } from '../server/pdftext';
import { parsePayslip, payslipToInput, reconcile } from '../src/calc/payslip';
import { DEFAULT_SETTINGS } from '../src/calc/types';
import type { Regulation } from '../src/calc/types';
import { fakePayslipItems, fakePayslipPdf } from './fixtures/fake-payslip';
import { fakePayslipItemsNov, fakePayslipItemsPaid } from './fixtures/fake-payslip-nov';

const reg = regJson as Regulation;
const URL_ = process.env.TEST_DATABASE_URL;

/** initData, как его подписывает Telegram для мини-приложения. */
function signInitData(token: string, user: { id: number; username?: string }, authDate = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams({ auth_date: String(authDate), query_id: 'AAE', user: JSON.stringify(user) });
  const check = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  params.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
  return params.toString();
}

describe('Мини-приложение Telegram: проверка initData', () => {
  it('подпись, подделка, срок', () => {
    const good = signInitData('123:TEST', { id: 42, username: 'pilot' });
    expect(verifyInitData('123:TEST', good)).toEqual({ id: 42, username: 'pilot' });
    expect(verifyInitData('999:OTHER', good)).toBeNull();
    expect(verifyInitData('123:TEST', good.replace('42', '43'))).toBeNull();
    expect(verifyInitData('123:TEST', signInitData('123:TEST', { id: 42 }, Math.floor(Date.now() / 1000) - 2 * 86400))).toBeNull();
    expect(verifyInitData('123:TEST', '')).toBeNull();
  });
});

describe('Подключение к базе', () => {
  it('TLS — только для облачной базы', () => {
    expect(needsTls('postgresql://crewpay:x@crewpay-db:5432/crewpay')).toBe(false);
    expect(needsTls('postgresql://postgres@127.0.0.1:5433/crewpay')).toBe(false);
    expect(needsTls('postgresql://u:p@ep-x-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require')).toBe(true);
    expect(needsTls('postgresql://u:p@db.example.com/x?sslmode=disable')).toBe(false);
    expect(needsTls('postgresql://postgres:p@postgres.railway.internal:5432/railway')).toBe(false);
  });
});

describe('Парсер расчётного листка (синтетический листок)', () => {
  it('читает шапку, начисления и удержания', () => {
    const p = parsePayslip(fakePayslipItems());
    expect(p.month).toBe('2026-08');
    expect(p.name).toBe('IVANOVA ANNA PETROVNA');
    expect(p.employeeId).toBe('777');
    expect(p.organization).toBe('TEST AIRLINE MCHJ');
    expect(p.position).toBe('Бортпроводник-инструктор');
    expect(p.salaryRate).toBe(9_500_000);
    expect(p.gross).toBe(30_833_017.63);
    expect(p.net).toBe(27_133_055.51);
    expect(p.accruals.map((a) => a.label)).toEqual([
      'Оплата по окладу',
      'Оплата налета Dead head (50%)',
      'Оплата налёта до 70 часов включительно',
      'Оплата ночных часов',
      'Надбавка',
      'Медицинский осмотр',
    ]);
    expect(p.deductions.map((d) => d.label)).toEqual(['НДФЛ (в том числе ИНПС)', 'ИНПС']);
  });

  it('выводит норму, ставку и фактический Dead Head', () => {
    const i = payslipToInput(reg, parsePayslip(fakePayslipItems()));
    expect(i).toMatchObject({
      category: 'cabin',
      positionId: 'fa-instructor',
      norm: 25,
      worked: 23,
      hours: 56.2,
      nightHours: 0.79,
      deadheadHours: 6.9,
      rate: 220_000,
    });
    expect(i.extras).toEqual([
      { title: 'Надбавка', amount: 1_852_718.49 },
      { title: 'Медицинский осмотр', amount: 2_671_132.14 },
    ]);
  });

  it('раскладка ноября: часы в строке «Начислено», блок «Выплачено», переходящие долги', () => {
    const p = parsePayslip(fakePayslipItemsNov());
    expect(p.month).toBe('2026-11');
    expect(p.gross).toBe(33_650_816.46);
    expect(p.withheld).toBe(4_038_097.98); // ИНПС входит в НДФЛ — не складывается
    expect(p.net).toBe(29_612_718.48);
    expect(p.accruals.map((a) => a.label)).toEqual(['Оплата по окладу', 'Оплата налёта до 70 часов включительно', 'Оплата ночных часов', 'Надбавка']);
    expect(p.deductions.map((d) => d.label)).toEqual(['НДФЛ (в том числе ИНПС)', 'ИНПС']); // «Зарплата за месяц (Банк…)» — выплата, не удержание
    expect(p.carry?.map((c) => c.amount)).toEqual([0.01, 21_252_718.48]);
    const im = payslipToInput(reg, p);
    expect(im).toMatchObject({ month: '2026-11', positionId: 'fa-instructor', norm: 25, hours: 67.37, nightHours: 19.02, salary: 9_500_000 });
    expect(im.extras).toEqual([{ title: 'Надбавка', amount: 1_655_728.46 }]);
    const rows = reconcile(reg, DEFAULT_SETTINGS, p, {
      norm: 25,
      periods: [{ category: 'cabin', positionId: 'fa-instructor', aircraft: -1, hours: 67.37, nightHours: 19.02, holidayHours: 0, nightHolidayHours: 0, deadheadHours: 0, worked: 25, statusId: 'full', salary: 9_500_000, rate: 220_000 }],
      extras: im.extras,
    });
    expect(rows.filter((r) => !r.ok)).toEqual([]);
    expect(rows.length).toBe(6);
  });

  it('часть уже перечислена на карту: «к выплате» = начислено − удержано, а не долг на конец', () => {
    const p = parsePayslip(fakePayslipItemsPaid());
    expect(p.gross).toBe(29_357_253.48);
    expect(p.withheld).toBe(3_522_870.42);
    expect(p.net).toBe(25_834_383.06);
    expect(p.carry).toEqual([
      { label: 'Долг предприятия на начало', amount: 0 },
      { label: 'Долг предприятия на конец', amount: 17_260_262.65 },
    ]);
    expect(p.accruals.map((a) => a.label)).toContain('Медицинский осмотр');
  });

  it('читает настоящий PDF через pdf.js', async () => {
    const p = parsePayslip(await extractItems(await fakePayslipPdf()));
    expect(p.month).toBe('2026-08');
    expect(p.accruals).toHaveLength(6);
    expect(p.net).toBe(27_133_055.51);
  });
});

describe.skipIf(!URL_)('API (Postgres)', () => {
  const { db, pool } = connect(URL_ ?? 'postgres://x@localhost/x');
  const notified: string[] = [];
  const docs: { chatId: number; size: number; filename: string; caption: string }[] = [];
  const app = createApp({
    db,
    regulation: async () => reg,
    siteUrl: 'https://crewpay.test',
    pow: new Pow({ max: 2000, minMs: 0 }),
    registerLimit: 100,
    plan: { trialDays: 7, price: 29000, adminEmails: ['admin@example.com'] },
    telegram: {
      username: () => 'crewpay_test_bot',
      notifyNewUser: async (u) => void notified.push(u.email),
      verifyInitData: (d) => verifyInitData('123:TEST', d),
      sendDocument: async (chatId, file, filename, caption) => void docs.push({ chatId, size: file.length, filename, caption }),
    },
    payments: {
      payme: { merchantId: 'merchant-1', key: 'payme-key' },
      click: { serviceId: '111', merchantId: '222', secretKey: 'click-secret' },
    },
  });
  let cookie = '';

  const call = (path: string, init: RequestInit & { json?: unknown } = {}) => {
    const headers = new Headers(init.headers);
    if (init.method && init.method !== 'GET') headers.set('x-crewpay', '1');
    if (cookie) headers.set('cookie', cookie);
    if (init.json !== undefined) {
      headers.set('content-type', 'application/json');
      init.body = JSON.stringify(init.json);
    }
    return app.request(path, { ...init, headers });
  };

  /** Регистрация как в браузере: задача → перебор → отправка. */
  /** Регистрация как в браузере: задача → перебор → отправка. По умолчанию сразу открываем доступ (как администратор). */
  const register = async (json: Record<string, unknown>, opts: { pending?: boolean } = {}) => {
    const ch = await (await call('/api/auth/challenge')).json();
    const r = await call('/api/auth/register', { method: 'POST', json: { accept: true, ...json, captcha: solve(ch) } });
    if (r.status === 201 && !opts.pending)
      await pool.query(
        `update users set status = 'active', pro_until = coalesce(pro_until, now() + interval '7 days'), pro_source = coalesce(pro_source, 'trial')
         where email = $1`,
        [String(json.email).trim().toLowerCase()],
      );
    return r;
  };

  const state = {
    norm: '25',
    periods: [
      {
        category: 'cabin',
        positionId: 'fa-instructor',
        aircraft: -1,
        hours: '56,2',
        nightHours: '0,79',
        holidayHours: '',
        nightHolidayHours: '',
        deadheadHours: '6,9',
        worked: '23',
        statusId: 'full',
        salary: '9 500 000',
        rate: '220 000',
      },
    ],
    extras: [
      { title: 'Надбавка', amount: '1 852 718,49' },
      { title: 'Медицинский осмотр', amount: '2 671 132,14' },
    ],
    settings: { over94Mode: 'replace', proportionBasis: 'days' },
  };

  beforeAll(async () => {
    await pool.query('drop table if exists telegram_links, app_settings, click_transactions, payme_transactions, orders, pro_grants, pro_requests, payslips, months, profiles, sessions, users cascade');
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.end();
  });

  it('без заголовка приложения изменяющие запросы отклоняются', async () => {
    const r = await app.request('/api/auth/login', { method: 'POST', body: '{}' });
    expect(r.status).toBe(403);
  });

  it('регистрация, вход, профиль', async () => {
    const weak = await register({ email: 'a@b.uz', password: '123' });
    expect(weak.status).toBe(400);

    const r = await register({ email: ' Test@Example.com ', password: 'correct horse', name: 'Test' });
    expect(r.status).toBe(201);
    cookie = r.headers.get('set-cookie')!.split(';')[0];
    expect(r.headers.get('set-cookie')).toMatch(/HttpOnly/i);

    const dup = await register({ email: 'test@example.com', password: 'another pass' });
    expect(dup.status).toBe(409);

    const me = await call('/api/me');
    expect(me.status).toBe(200);
    expect((await me.json()).user.email).toBe('test@example.com');

    const saved = await call('/api/profile', {
      method: 'PUT',
      json: { name: 'IVANOVA ANNA', employeeId: '777', salaries: { 'fa-instructor': '9 500 000' } },
    });
    expect(saved.status).toBe(200);

    await call('/api/auth/logout', { method: 'POST' });
    const gone = await call('/api/me');
    expect(gone.status).toBe(401);
    const guest = await call('/api/session');
    expect(guest.status).toBe(200);
    expect(await guest.json()).toEqual({ user: null });

    cookie = '';
    const bad = await call('/api/auth/login', { method: 'POST', json: { email: 'test@example.com', password: 'wrong pass' } });
    expect(bad.status).toBe(401);
    const unknown = await call('/api/auth/login', { method: 'POST', json: { email: 'nobody@example.com', password: 'whatever1' } });
    expect(unknown.status).toBe(401);
    const ok = await call('/api/auth/login', { method: 'POST', json: { email: 'TEST@example.com', password: 'correct horse' } });
    expect(ok.status).toBe(200);
    cookie = ok.headers.get('set-cookie')!.split(';')[0];
  });

  let payslipId = '';

  it('загрузка листка: распознаёт и сохраняет', async () => {
    const fd = new FormData();
    fd.set('file', new File([Buffer.from(await fakePayslipPdf())], 'Листок август.pdf', { type: 'application/pdf' }));
    const r = await call('/api/payslips', { method: 'POST', body: fd });
    expect(r.status).toBe(201);
    const j = await r.json();
    payslipId = j.id;
    expect(j.parsed.month).toBe('2026-08');
    expect(j.imported.norm).toBe(25);

    const notPdf = new FormData();
    notPdf.set('file', new File(['hello'], 'x.pdf'));
    expect((await call('/api/payslips', { method: 'POST', body: notPdf })).status).toBe(415);

    const file = await call(`/api/payslips/${payslipId}/file`);
    expect(file.headers.get('content-type')).toBe('application/pdf');
  });

  it('месяц: итоги считает сервер; сверка совпадает построчно', async () => {
    const r = await call('/api/months/2026-08', { method: 'PUT', json: { state, payslipId } });
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.totals).toMatchObject({ total: 30_833_017.63, tax: 3_699_962.12, net: 27_133_055.51 });

    const list = await (await call('/api/months')).json();
    expect(list.months).toHaveLength(1);
    expect(list.months[0].payslipId).toBe(payslipId);

    const recon = await (await call('/api/reconcile', { method: 'POST', json: { month: '2026-08', state, payslipId } })).json();
    expect(recon.rows.length).toBe(7);
    expect(recon.rows.every((x: { ok: boolean }) => x.ok)).toBe(true);
  });

  it('PDF-отчёт', async () => {
    const r = await call('/api/report', { method: 'POST', json: { month: '2026-08', state, payslipId } });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('application/pdf');
    const bytes = new Uint8Array(await r.arrayBuffer());
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-');
    const text = (await extractItems(bytes)).map((i) => i.s).join(' ');
    expect(text).toContain('27 133 055,51');
    expect(text).toContain('crewpay.test');
  });

  it('журнал рейсов: сохраняется в месяце и попадает в PDF', async () => {
    const withFlights = {
      ...state,
      periods: [
        {
          ...state.periods[0],
          hours: '9,07',
          nightHours: '3,03',
          flights: [
            { id: 'f1', date: '2026-08-05', route: 'TAS-DXB', block: '6:00', night: '3:02', duty: '9:42', dh: false },
            { id: 'f2', date: '2026-08-06', route: 'DXB-TAS', block: '3:04', night: '', duty: '5:10', dh: false },
          ],
        },
      ],
    };
    const r = await call('/api/months/2026-08', { method: 'PUT', json: { state: withFlights, payslipId: null } });
    expect(r.status).toBe(200);
    const list = await (await call('/api/months')).json();
    expect(list.months[0].state.periods[0].flights).toHaveLength(2);

    const bad = await call('/api/months/2026-08', {
      method: 'PUT',
      json: { state: { ...withFlights, periods: [{ ...withFlights.periods[0], flights: [{ id: 'x', evil: true }] }] } },
    });
    expect(bad.status).toBe(400);

    const pdf = await call('/api/report', { method: 'POST', json: { month: '2026-08', state: withFlights } });
    const text = (await extractItems(new Uint8Array(await pdf.arrayBuffer()))).map((i) => i.s).join(' ');
    expect(text).toContain('Журнал рейсов');
    expect(text).toContain('TAS-DXB');
    expect(text).toContain('9:04');
  });

  it('календарь рейсов: секретная ссылка, время вылета из ростера, смена ссылки', async () => {
    const ym = new Date().toISOString().slice(0, 7);
    const withFlights = {
      ...state,
      periods: [
        {
          ...state.periods[0],
          flights: [
            { id: 'c1', date: `${ym}-05`, route: 'TAS-DXB', block: '3:30', night: '', duty: '', dh: false, dep: '14:05', depTz: 5 },
            { id: 'c2', date: `${ym}-06`, route: 'DXB-TAS', block: '3:00', night: '', duty: '', dh: false },
          ],
        },
      ],
    };
    expect((await call(`/api/months/${ym}`, { method: 'PUT', json: { state: withFlights, payslipId: null } })).status).toBe(200);
    const links = await (await call('/api/calendar')).json();
    expect(links.url).toMatch(/\/cal\/[A-Za-z0-9_-]{32}\.ics$/);
    expect(links.webcal.startsWith('webcal:')).toBe(true);
    expect(links.google).toContain('calendar.google.com');
    expect((await (await call('/api/calendar')).json()).url).toBe(links.url);
    const path = new URL(links.url).pathname;
    const feed = await app.request(path);
    expect(feed.status).toBe(200);
    expect(feed.headers.get('content-type')).toContain('text/calendar');
    const ics = await feed.text();
    expect(ics).toContain(`DTSTART:${ym.replace('-', '')}05T090500Z`);
    expect(ics).toContain('SUMMARY:✈ DXB-TAS');
    const fresh = await (await call('/api/calendar/reset', { method: 'POST' })).json();
    expect(fresh.url).not.toBe(links.url);
    expect((await app.request(path)).status).toBe(404);
    expect((await app.request('/cal/nope.ics')).status).toBe(404);
  });

  it('чужие данные недоступны', async () => {
    cookie = '';
    const r = await register({ email: 'other@example.com', password: 'other password' });
    cookie = r.headers.get('set-cookie')!.split(';')[0];
    expect((await call(`/api/payslips/${payslipId}/file`)).status).toBe(404);
    expect((await (await call('/api/months')).json()).months).toHaveLength(0);
  });

  it('отчёты OTP: сохранение, обновление, удаление, чужие не видны', async () => {
    cookie = '';
    const r = await register({ email: 'otp@example.com', password: 'otp password 1' });
    cookie = r.headers.get('set-cookie')!.split(';')[0];
    const rep = { id: 'otp-abc123', date: '2026-06-28', flightNo: 'XX101', route: 'AAA-BBB', aircraft: 'A320', values: { '4': '21:38/21:48', junk: 'x' }, notes: '', updatedAt: '2026-06-28T20:00:00Z' };
    expect((await call('/api/otp/otp-abc123', { method: 'PUT', json: rep })).status).toBe(200);
    expect((await call('/api/otp/otp-abc123', { method: 'PUT', json: { ...rep, values: { '4': '21:38/21:50' } } })).status).toBe(200);
    expect((await call('/api/otp/bad', { method: 'PUT', json: rep })).status).toBe(400);
    let list = (await (await call('/api/otp')).json()).reports;
    expect(list).toHaveLength(1);
    expect(list[0].values).toEqual({ '4': '21:38/21:50' });
    const mine = cookie;
    cookie = '';
    const o = await register({ email: 'otp2@example.com', password: 'otp password 2' });
    cookie = o.headers.get('set-cookie')!.split(';')[0];
    expect((await (await call('/api/otp')).json()).reports).toHaveLength(0);
    await call('/api/otp/otp-abc123', { method: 'DELETE' });
    cookie = mine;
    expect((await (await call('/api/otp')).json()).reports).toHaveLength(1);
    await call('/api/otp/otp-abc123', { method: 'DELETE' });
    list = (await (await call('/api/otp')).json()).reports;
    expect(list).toHaveLength(0);
    // PDF-бланк в чат бота: без Telegram — подсказка, с Telegram — документ на оба рейса.
    const back = { ...rep, id: 'otp-def456', flightNo: 'XX102', route: 'BBB-AAA' };
    expect((await call('/api/otp/send', { method: 'POST', json: { reports: [rep, back] } })).status).toBe(409);
    await pool.query(`update users set telegram_id = 9001 where email = 'otp@example.com'`);
    expect((await call('/api/otp/send', { method: 'POST', json: { reports: [{ id: 'x' }] } })).status).toBe(400);
    expect((await call('/api/otp/send', { method: 'POST', json: { reports: [rep, back] } })).status).toBe(200);
    expect(docs.at(-1)).toMatchObject({ chatId: 9001, filename: 'OTP_2026-06-28_XX101_AAA-BBB.pdf' });
    expect(docs.at(-1)!.size).toBeGreaterThan(5000);
    expect(docs.at(-1)!.caption).toContain('XX102 / BBB-AAA');
    // Отчёт OTP — функция Pro.
    await pool.query(`update users set pro_until = null, pro_source = null where email = 'otp@example.com'`);
    expect((await call('/api/otp/otp-abc123', { method: 'PUT', json: rep })).status).toBe(402);
    expect((await call('/api/otp/send', { method: 'POST', json: { reports: [rep] } })).status).toBe(402);
  });

  it('защита от ботов: без решения, повтор, скрытое поле', async () => {
    cookie = '';
    const none = await call('/api/auth/register', { method: 'POST', json: { email: 'bot1@example.com', password: 'password1' } });
    expect(none.status).toBe(400);
    expect((await none.json()).code).toBe('captcha');

    const ch = await (await call('/api/auth/challenge')).json();
    const sol = solve(ch);
    const wrong = await call('/api/auth/register', {
      method: 'POST',
      json: { email: 'bot2@example.com', password: 'password1', accept: true, captcha: { ...sol, number: (sol.number + 1) % 2001 } },
    });
    expect(wrong.status).toBe(400);
    const forged = await call('/api/auth/register', {
      method: 'POST',
      json: { email: 'bot2@example.com', password: 'password1', accept: true, captcha: { ...sol, salt: sol.salt.replace(/\.\d+$/, '.0') } },
    });
    expect(forged.status).toBe(400);

    const honeypot = await call('/api/auth/register', {
      method: 'POST',
      json: { email: 'bot3@example.com', password: 'password1', accept: true, captcha: sol, website: 'http://spam' },
    });
    expect(honeypot.status).toBe(400);

    const first = await call('/api/auth/register', { method: 'POST', json: { email: 'human@example.com', password: 'password1', accept: true, captcha: sol } });
    expect(first.status).toBe(201);
    const replay = await call('/api/auth/register', { method: 'POST', json: { email: 'human2@example.com', password: 'password1', accept: true, captcha: sol } });
    expect(replay.status).toBe(400);

    // Слишком быстрая отправка формы.
    const slow = new Pow({ max: 50, minMs: 60_000 });
    expect(slow.verify(solve(slow.create()))).toBe('too-fast');
    const old = new Pow({ max: 50, minMs: 0, ttlMs: 1000 });
    expect(old.verify(solve(old.create(Date.now() - 5000)))).toBe('expired');
  });

  it('подписка: пробный период, блокировка Pro-функций, заявка и выдача администратором', async () => {
    // Администратор открывает доступ сразу при регистрации.
    cookie = '';
    const a = await register({ email: 'admin@example.com', password: 'password1' }, { pending: true });
    expect(await a.json()).toMatchObject({ access: 'active', plan: { pro: true, admin: true } });
    const adminCookie = a.headers.get('set-cookie')!.split(';')[0];

    // Новый пользователь ждёт решения администратора: ни ставок, ни расчётов.
    cookie = '';
    const r = await register({ email: 'pilot@example.com', password: 'password1' }, { pending: true });
    expect(await r.json()).toMatchObject({ access: 'pending', plan: { pro: false } });
    cookie = r.headers.get('set-cookie')!.split(';')[0];
    const pilotCookie = cookie;
    const denied = await call('/api/regulation');
    expect(denied.status).toBe(403);
    expect((await denied.json()).code).toBe('access');
    expect((await call('/api/months/2026-08', { method: 'PUT', json: { state } })).status).toBe(403);
    expect((await call('/api/months')).status).toBe(403);
    expect((await call('/api/admin/access', { method: 'POST', json: { email: 'pilot@example.com', status: 'active' } })).status).toBe(403);

    cookie = adminCookie;
    const pend = await (await call('/api/admin/subscriptions')).json();
    // human@example.com из теста защиты от ботов тоже ждёт — он регистрировался напрямую.
    expect(pend.pending.map((x: { email: string }) => x.email)).toContain('pilot@example.com');
    const opened = await (await call('/api/admin/access', { method: 'POST', json: { email: 'pilot@example.com', status: 'active' } })).json();
    expect(opened).toMatchObject({ access: 'active', plan: { pro: true, source: 'trial' } });
    expect((await (await call('/api/admin/subscriptions')).json()).pending.map((x: { email: string }) => x.email)).not.toContain('pilot@example.com');

    cookie = pilotCookie;
    expect((await (await call('/api/me')).json())).toMatchObject({ access: 'active', plan: { pro: true, source: 'trial' } });
    const regRes = await call('/api/regulation');
    expect(regRes.status).toBe(200);
    expect(regRes.headers.get('cache-control')).toContain('no-store');
    expect((await regRes.json()).pilot).toBeTruthy();

    // Пробный период закончился.
    await pool.query(`update users set pro_until = now() - interval '1 day' where email = 'pilot@example.com'`);
    const me = await (await call('/api/me')).json();
    expect(me.plan.pro).toBe(false);
    const fd = new FormData();
    fd.set('file', new File([Buffer.from(await fakePayslipPdf())], 'x.pdf', { type: 'application/pdf' }));
    const locked = await call('/api/payslips', { method: 'POST', body: fd });
    expect(locked.status).toBe(402);
    expect((await locked.json()).code).toBe('pro');
    expect((await call('/api/report', { method: 'POST', json: { month: '2026-08', state } })).status).toBe(402);
    // Расчёт и журнал — тоже Pro.
    expect((await call('/api/months/2026-08', { method: 'PUT', json: { state } })).status).toBe(402);

    expect((await call('/api/subscription/request', { method: 'POST', json: { months: 5 } })).status).toBe(400);
    const req = await call('/api/subscription/request', { method: 'POST', json: { months: 3, note: 'Telegram @pilot' } });
    expect(req.status).toBe(201);
    expect((await (await call('/api/me')).json()).request.months).toBe(3);
    expect((await call('/api/admin/subscriptions')).status).toBe(403);
    expect((await call('/api/admin/grant', { method: 'POST', json: { email: 'pilot@example.com', months: 12 } })).status).toBe(403);

    cookie = adminCookie;
    const list = await (await call('/api/admin/subscriptions')).json();
    expect(list.requests).toHaveLength(1);
    expect(list.requests[0]).toMatchObject({ email: 'pilot@example.com', months: 3, note: 'Telegram @pilot' });
    const found = await (await call('/api/admin/subscriptions?q=pilot')).json();
    expect(found.users.map((u: { email: string }) => u.email)).toEqual(['pilot@example.com']);
    expect((await call('/api/admin/grant', { method: 'POST', json: { email: 'nobody@example.com', months: 1 } })).status).toBe(404);
    const g = await (await call('/api/admin/grant', { method: 'POST', json: { email: 'pilot@example.com', months: 3 } })).json();
    expect(g.plan).toMatchObject({ pro: true, source: 'paid' });
    expect((await (await call('/api/admin/subscriptions')).json()).requests).toHaveLength(0);

    cookie = pilotCookie;
    const after = await (await call('/api/me')).json();
    expect(after.plan.pro).toBe(true);
    expect(after.request).toBeNull();
    const until = new Date(after.plan.until).getTime();
    expect(until).toBeGreaterThan(Date.now() + 85 * 864e5);
    expect((await call('/api/report', { method: 'POST', json: { month: '2026-08', state } })).status).toBe(200);

    cookie = adminCookie;
    await call('/api/admin/grant', { method: 'POST', json: { email: 'pilot@example.com', months: 0 } });
    cookie = pilotCookie;
    expect((await (await call('/api/me')).json()).plan.pro).toBe(false);
  });
  // ---------- оплата ----------

  let payKey = 'payme-key';
  const payme = async (method: string, params: Record<string, unknown>, key = payKey) => {
    const r = await app.request('/payments/payme', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(`Paycom:${key}`).toString('base64')}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }),
    });
    expect(r.status).toBe(200);
    return (await r.json()) as { id: number; result: any; error?: { code: number; message: { ru: string } } };
  };
  const md5 = (x: string) => createHash('md5').update(x).digest('hex');
  const click = async (step: 'prepare' | 'complete', f: Record<string, string>, secret = 'click-secret') => {
    const action = step === 'prepare' ? '0' : '1';
    const base: Record<string, string> = { service_id: '111', click_paydoc_id: '9', action, sign_time: '2026-10-04 12:00:00', error: '0', error_note: 'Success', ...f };
    const sign = md5(
      base.click_trans_id + base.service_id + secret + base.merchant_trans_id + (step === 'complete' ? base.merchant_prepare_id : '') + base.amount + action + base.sign_time,
    );
    const r = await app.request(`/payments/click/${step}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...base, sign_string: sign }).toString(),
    });
    return r.json();
  };
  const planNow = async () => (await (await call('/api/me')).json()).plan;

  it('Payme: заказ, создание, оплата, проверка, выписка, возврат', async () => {
    cookie = '';
    const r = await register({ email: 'payer@example.com', password: 'password1' });
    cookie = r.headers.get('set-cookie')!.split(';')[0];
    await pool.query(`update users set pro_until = null, pro_source = null where email = 'payer@example.com'`);

    const info = await (await call('/api/plan')).json();
    expect(info.providers).toEqual(['payme', 'click']);
    expect((await call('/api/pay/checkout', { method: 'POST', json: { provider: 'payme', months: 5 } })).status).toBe(400);
    const co = await (await call('/api/pay/checkout', { method: 'POST', json: { provider: 'payme', months: 3 } })).json();
    expect(co.url).toMatch(/^https:\/\/checkout\.paycom\.uz\//);
    const decoded = Buffer.from(co.url.split('/').pop(), 'base64').toString();
    expect(decoded).toBe(`m=merchant-1;ac.order_id=${co.orderId};a=8700000;c=https://crewpay.test/?paid=${co.orderId};l=ru`);
    const order = co.orderId as number;
    const account = { order_id: String(order) };

    expect((await payme('CheckPerformTransaction', { amount: 8_700_000, account }, 'wrong')).error!.code).toBe(-32504);
    expect((await payme('CheckPerformTransaction', { amount: 100, account })).error!.code).toBe(-31001);
    const unknown = await payme('CheckPerformTransaction', { amount: 8_700_000, account: { order_id: '999999' } });
    expect(unknown.error!.code).toBe(-31050);
    expect(unknown.error!.message.ru).toBeTruthy();
    expect(unknown.id).toBe(7);
    expect((await payme('CheckPerformTransaction', { amount: 8_700_000, account })).result).toEqual({ allow: true });

    const time = Date.now();
    const c1 = await payme('CreateTransaction', { id: 'pay-1', time, amount: 8_700_000, account });
    expect(c1.result.state).toBe(1);
    const again = await payme('CreateTransaction', { id: 'pay-1', time, amount: 8_700_000, account });
    expect(again.result).toEqual(c1.result);
    expect((await payme('CreateTransaction', { id: 'pay-2', time, amount: 8_700_000, account })).error!.code).toBe(-31050);
    expect((await payme('CheckPerformTransaction', { amount: 8_700_000, account })).error!.code).toBe(-31008);
    expect((await planNow()).pro).toBe(false);

    const perf = await payme('PerformTransaction', { id: 'pay-1' });
    expect(perf.result.state).toBe(2);
    expect((await payme('PerformTransaction', { id: 'pay-1' })).result).toEqual(perf.result);
    const plan = await planNow();
    expect(plan).toMatchObject({ pro: true, source: 'paid' });
    expect(new Date(plan.until).getTime()).toBeGreaterThan(Date.now() + 85 * 864e5);
    expect((await (await call(`/api/pay/orders/${order}`)).json()).order.status).toBe('paid');

    const check = await payme('CheckTransaction', { id: 'pay-1' });
    expect(check.result).toMatchObject({ state: 2, perform_time: perf.result.perform_time, cancel_time: 0, reason: null });
    const st = await payme('GetStatement', { from: time - 1000, to: time + 1000 });
    expect(st.result.transactions).toHaveLength(1);
    expect(st.result.transactions[0]).toMatchObject({ id: 'pay-1', amount: 8_700_000, account, state: 2 });

    const cancel = await payme('CancelTransaction', { id: 'pay-1', reason: 5 });
    expect(cancel.result.state).toBe(-2);
    expect((await payme('CancelTransaction', { id: 'pay-1', reason: 5 })).result).toEqual(cancel.result);
    expect((await planNow()).pro).toBe(false);
    expect((await payme('CheckTransaction', { id: 'pay-1' })).result).toMatchObject({ state: -2, reason: 5 });

    expect((await payme('PerformTransaction', { id: 'nope' })).error!.code).toBe(-31003);
    expect((await payme('Unknown', {})).error!.code).toBe(-32601);
  });

  it('Payme: отмена по таймауту 12 часов, отмена до оплаты, смена ключа', async () => {
    const co = await (await call('/api/pay/checkout', { method: 'POST', json: { provider: 'payme', months: 1 } })).json();
    const account = { order_id: String(co.orderId) };
    await payme('CreateTransaction', { id: 'pay-3', time: Date.now(), amount: 2_900_000, account });
    await pool.query(`update payme_transactions set create_time = create_time - 43300000 where payme_id = 'pay-3'`);
    expect((await payme('PerformTransaction', { id: 'pay-3' })).error!.code).toBe(-31008);
    expect((await payme('CheckTransaction', { id: 'pay-3' })).result).toMatchObject({ state: -1, reason: 4 });
    expect((await planNow()).pro).toBe(false);

    const co2 = await (await call('/api/pay/checkout', { method: 'POST', json: { provider: 'payme', months: 1 } })).json();
    await payme('CreateTransaction', { id: 'pay-4', time: Date.now(), amount: 2_900_000, account: { order_id: String(co2.orderId) } });
    expect((await payme('CancelTransaction', { id: 'pay-4', reason: 3 })).result.state).toBe(-1);
    expect((await (await call(`/api/pay/orders/${co2.orderId}`)).json()).order.status).toBe('cancelled');

    expect((await payme('ChangePassword', { password: 'new-key' })).result).toEqual({ success: true });
    expect((await payme('CheckTransaction', { id: 'pay-4' })).error!.code).toBe(-32504);
    payKey = 'new-key';
    expect((await payme('CheckTransaction', { id: 'pay-4' })).result.state).toBe(-1);
  });

  it('Click: подпись, сумма, prepare → complete, отмена, повторная оплата', async () => {
    const co = await (await call('/api/pay/checkout', { method: 'POST', json: { provider: 'click', months: 1 } })).json();
    expect(co.url).toContain('https://my.click.uz/services/pay?service_id=111&merchant_id=222&amount=29000');
    const tr = String(co.orderId);

    expect((await click('prepare', { click_trans_id: '5001', merchant_trans_id: tr, amount: '29000.00' }, 'bad')).error).toBe(-1);
    expect((await click('prepare', { click_trans_id: '5001', merchant_trans_id: tr, amount: '100' })).error).toBe(-2);
    expect((await click('prepare', { click_trans_id: '5001', merchant_trans_id: '999999', amount: '29000' })).error).toBe(-5);
    const prep = await click('prepare', { click_trans_id: '5001', merchant_trans_id: tr, amount: '29000.00' });
    expect(prep).toMatchObject({ error: 0, click_trans_id: 5001, merchant_trans_id: tr });
    expect(prep.merchant_prepare_id).toBeGreaterThan(0);

    expect(
      (await click('complete', { click_trans_id: '5001', merchant_trans_id: tr, merchant_prepare_id: '999', amount: '29000.00' })).error,
    ).toBe(-6);
    const done = await click('complete', { click_trans_id: '5001', merchant_trans_id: tr, merchant_prepare_id: String(prep.merchant_prepare_id), amount: '29000.00' });
    expect(done).toMatchObject({ error: 0, merchant_confirm_id: prep.merchant_prepare_id });
    expect((await planNow()).pro).toBe(true);
    const twice = await click('complete', { click_trans_id: '5001', merchant_trans_id: tr, merchant_prepare_id: String(prep.merchant_prepare_id), amount: '29000.00' });
    expect(twice.error).toBe(-4);
    expect((await click('prepare', { click_trans_id: '5002', merchant_trans_id: tr, amount: '29000' })).error).toBe(-4);

    // Списание не прошло — Click присылает complete с ошибкой.
    const co2 = await (await call('/api/pay/checkout', { method: 'POST', json: { provider: 'click', months: 1 } })).json();
    const p2 = await click('prepare', { click_trans_id: '5003', merchant_trans_id: String(co2.orderId), amount: '29000' });
    const failed = await click('complete', {
      click_trans_id: '5003',
      merchant_trans_id: String(co2.orderId),
      merchant_prepare_id: String(p2.merchant_prepare_id),
      amount: '29000',
      error: '-5017',
    });
    expect(failed.error).toBe(-9);
    expect((await (await call(`/api/pay/orders/${co2.orderId}`)).json()).order.status).toBe('cancelled');

    // Чужой заказ не виден.
    const other = cookie;
    cookie = '';
    const r = await register({ email: 'stranger@example.com', password: 'password1' });
    cookie = r.headers.get('set-cookie')!.split(';')[0];
    expect((await call(`/api/pay/orders/${co.orderId}`)).status).toBe(404);
    cookie = other;
  });
  it('регистрация требует согласия с условиями; закрытие доступа завершает сессии', async () => {
    cookie = '';
    const ch = await (await call('/api/auth/challenge')).json();
    const no = await call('/api/auth/register', { method: 'POST', json: { email: 'noterms@example.com', password: 'password1', captcha: solve(ch) } });
    expect(no.status).toBe(400);
    expect((await no.json()).code).toBe('terms');

    const r = await register({ email: 'blockme@example.com', password: 'password1' });
    const userCookie = r.headers.get('set-cookie')!.split(';')[0];
    const [{ terms_accepted_at }] = (await pool.query(`select terms_accepted_at from users where email = 'blockme@example.com'`)).rows;
    expect(terms_accepted_at).toBeTruthy();

    const login = await call('/api/auth/login', { method: 'POST', json: { email: 'admin@example.com', password: 'password1' } });
    cookie = login.headers.get('set-cookie')!.split(';')[0];
    expect((await call('/api/admin/access', { method: 'POST', json: { email: 'admin@example.com', status: 'blocked' } })).status).toBe(400);
    expect((await (await call('/api/admin/access', { method: 'POST', json: { email: 'blockme@example.com', status: 'blocked' } })).json()).access).toBe('blocked');

    cookie = userCookie;
    expect((await call('/api/me')).status).toBe(401);
    const again = await call('/api/auth/login', { method: 'POST', json: { email: 'blockme@example.com', password: 'password1' } });
    expect((await again.json()).access).toBe('blocked');
    cookie = again.headers.get('set-cookie')!.split(';')[0];
    expect((await (await call('/api/regulation')).json()).error).toContain('закрыт');
  });
  it('смена пароля и сброс администратором', async () => {
    cookie = '';
    const r = await register({ email: 'pw@example.com', password: 'old-password' });
    const first = r.headers.get('set-cookie')!.split(';')[0];
    const second = (await call('/api/auth/login', { method: 'POST', json: { email: 'pw@example.com', password: 'old-password' } }))
      .headers.get('set-cookie')!.split(';')[0];

    cookie = first;
    const wrong = await call('/api/auth/password', { method: 'POST', json: { current: 'nope-nope', next: 'new-password' } });
    expect(wrong.status).toBe(400);
    expect((await wrong.json()).code).toBe('current');
    expect((await call('/api/auth/password', { method: 'POST', json: { current: 'old-password', next: 'short' } })).status).toBe(400);
    expect((await call('/api/auth/password', { method: 'POST', json: { current: 'old-password', next: 'old-password' } })).status).toBe(400);
    expect((await call('/api/auth/password', { method: 'POST', json: { current: 'old-password', next: 'new-password' } })).status).toBe(200);

    expect((await call('/api/me')).status).toBe(200); // текущая сессия осталась
    cookie = second;
    expect((await call('/api/me')).status).toBe(401); // другое устройство вышло
    cookie = '';
    expect((await call('/api/auth/login', { method: 'POST', json: { email: 'pw@example.com', password: 'old-password' } })).status).toBe(401);
    expect((await call('/api/auth/login', { method: 'POST', json: { email: 'pw@example.com', password: 'new-password' } })).status).toBe(200);

    cookie = first;
    expect((await call('/api/admin/password-reset', { method: 'POST', json: { email: 'pw@example.com' } })).status).toBe(403);
    const adm = await call('/api/auth/login', { method: 'POST', json: { email: 'admin@example.com', password: 'password1' } });
    cookie = adm.headers.get('set-cookie')!.split(';')[0];
    expect((await call('/api/admin/password-reset', { method: 'POST', json: { email: 'admin@example.com' } })).status).toBe(400);
    const reset = await (await call('/api/admin/password-reset', { method: 'POST', json: { email: 'pw@example.com' } })).json();
    expect(reset.password).toMatch(/^[a-zA-Z2-9]{10}$/);
    cookie = first;
    expect((await call('/api/me')).status).toBe(401);
    cookie = '';
    expect((await call('/api/auth/login', { method: 'POST', json: { email: 'pw@example.com', password: 'new-password' } })).status).toBe(401);
    expect((await call('/api/auth/login', { method: 'POST', json: { email: 'pw@example.com', password: reset.password } })).status).toBe(200);
  });
  it('Telegram: привязка, рейсы сообщением, итог, удаление; уведомление админу о регистрации', async () => {
    cookie = '';
    const r = await register({ email: 'tgpilot@example.com', password: 'password1' });
    cookie = r.headers.get('set-cookie')!.split(';')[0];
    const [{ id: userId }] = (await pool.query(`select id from users where email = 'tgpilot@example.com'`)).rows;

    const link = await (await call('/api/telegram/link', { method: 'POST' })).json();
    expect(link.url).toMatch(/^https:\/\/t\.me\/crewpay_test_bot\?start=[\w-]{16}$/);
    const code = link.url.split('start=')[1];
    expect(await redeemLinkCode(db, 'wrong-code-123', { id: 555 })).toBeNull();
    const u = await redeemLinkCode(db, code, { id: 555, username: 'tgpilot' });
    expect(u?.email).toBe('tgpilot@example.com');
    expect(await redeemLinkCode(db, code, { id: 555 })).toBeNull(); // одноразовый
    expect((await (await call('/api/me')).json()).telegram).toMatchObject({ linked: true, username: 'tgpilot', bot: 'crewpay_test_bot' });

    // Без сохранённого месяца бот просит заполнить расчёт на сайте.
    const none = await addFlightsFromText(db, reg, userId, '05.12 TAS-DXB 6:00 3:02 9:42', new Date('2026-12-10T08:00:00Z'));
    expect(none.added).toHaveLength(0);
    expect(none.needSetup).toBe(true);

    // Ноябрь сохранён на сайте → декабрь создаётся по нему (должность, оклад), налёт — из рейсов.
    expect((await call('/api/months/2026-11', { method: 'PUT', json: { state } })).status).toBe(200);
    const now = new Date('2026-12-10T08:00:00Z');
    const res = await addFlightsFromText(db, reg, userId, '05.12 TAS-DXB 6:00 3:02 9:42\nDXB-TAS 3:04\nчепуха\n30.11 TAS-IST 4:30 1:00', now);
    expect(res.added.map((a) => [a.month, a.flights.length])).toEqual([
      ['2026-12', 2],
      ['2026-11', 1],
    ]);
    expect(res.rejected.map((x) => x.line)).toEqual(['чепуха']);
    const dec = (await loadMonth(db, userId, '2026-12'))!;
    expect(dec.state.periods[0].positionId).toBe('fa-instructor');
    expect(dec.state.periods[0].salary).toBe('9 500 000');
    expect(dec.state.periods[0].flights!.map((f) => f.date)).toEqual(['2026-12-05', '2026-12-10']); // без даты — сегодня
    expect(dec.state.periods[0].hours).toBe('9,07');
    expect(dec.state.periods[0].nightHours).toBe('3,03');
    const v = viewMonth(reg, '2026-12', dec.state);
    expect(v.result.errors).toEqual([]);
    expect(v.totals.count).toBe(2);
    expect(v.result.net).toBeGreaterThan(0);

    // Сайт видит те же рейсы и итоги.
    const list = await (await call('/api/months')).json();
    const decRow = list.months.find((m: { month: string }) => m.month === '2026-12');
    expect(decRow.state.periods[0].flights).toHaveLength(2);
    expect(decRow.totals.net).toBe(v.result.net);

    // Удаление (кнопка «Отменить» / 🗑).
    expect(await removeFlights(db, reg, userId, '2026-12', [dec.state.periods[0].flights![0].id])).toBe(1);
    expect((await loadMonth(db, userId, '2026-12'))!.state.periods[0].hours).toBe('3,07');

    // Повторная привязка того же Telegram к другому аккаунту снимает её с первого.
    expect((await userByTelegram(db, 555))?.email).toBe('tgpilot@example.com');
    expect((await call('/api/telegram', { method: 'DELETE' })).status).toBe(200);
    expect(await userByTelegram(db, 555)).toBeNull();
    expect(await createLinkCode(db, userId)).toMatch(/^[\w-]{16}$/);

    // Регистрация, ждущая решения, уведомляет администраторов.
    cookie = '';
    await register({ email: 'waiting@example.com', password: 'password1' }, { pending: true });
    expect(notified).toContain('waiting@example.com');
  });
  it('Telegram-бот целиком: /start, рейс сообщением, «Отменить», итог месяца, решение администратора', async () => {
    // Поддельный Bot API: запоминаем, что бот отправил.
    const sent: { method: string; body: Record<string, any> }[] = [];
    const fake = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const method = req.url!.split('/').pop()!;
        // Фото уходят multipart-формой — разбирать незачем, хватит факта отправки.
        const body = !raw ? {} : req.headers['content-type']?.startsWith('multipart/') ? { multipart: raw.length } : JSON.parse(raw);
        sent.push({ method, body });
        const result = method === 'sendMessage' ? { message_id: sent.length, date: 0, chat: { id: body.chat_id, type: 'private' }, text: body.text } : true;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, result }));
      });
    });
    await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
    const port = (fake.address() as AddressInfo).port;
    const tg = createTelegram({
      token: '123:TEST',
      db,
      regulation: async () => reg,
      admins: new Set(['admin@example.com']),
      trialDays: 7,
      siteUrl: 'https://crewpay.test',
      pay: { price: 29000, terms: [1, 3, 6, 12], config: { payme: { merchantId: 'merchant-1', key: 'k', test: true } } },
      botConfig: {
        client: { apiRoot: `http://127.0.0.1:${port}` },
        botInfo: { id: 1, is_bot: true, first_name: 'CrewPay', username: 'crewpay_test_bot' } as any,
      },
    });
    let uid = 1000;
    const from = (id: number) => ({ id, is_bot: false, first_name: 'Test', username: `u${id}` });
    const text = (id: number, t: string) =>
      tg.bot.handleUpdate({
        update_id: uid++,
        message: {
          message_id: uid,
          date: 0,
          chat: { id, type: 'private', first_name: 'Test' },
          from: from(id),
          text: t,
          ...(t.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: t.split(' ')[0].length }] } : {}),
        },
      } as any);
    const click = (id: number, data: string) =>
      tg.bot.handleUpdate({
        update_id: uid++,
        callback_query: { id: String(uid), from: from(id), chat_instance: 'x', data, message: { message_id: 1, date: 0, chat: { id, type: 'private' } } },
      } as any);
    const lastText = () => [...sent].reverse().find((x) => x.method === 'sendMessage' || x.method === 'editMessageText')!.body.text as string;

    try {
      // Не подключён.
      await text(701, 'привет');
      expect(lastText()).toContain('Вы ещё не в CrewPay');

      cookie = '';
      const r = await register({ email: 'botuser@example.com', password: 'password1' });
      cookie = r.headers.get('set-cookie')!.split(';')[0];
      const [{ id: userId }] = (await pool.query(`select id from users where email = 'botuser@example.com'`)).rows;
      const prev = shiftMonth(currentMonth(), -1);
      expect((await call(`/api/months/${prev}`, { method: 'PUT', json: { state } })).status).toBe(200);

      await text(701, `/start ${await createLinkCode(db, userId)}`);
      expect(sent.some((x) => x.method === 'sendMessage' && String(x.body.text).includes('Telegram подключён'))).toBe(true);

      const d = today();
      await text(701, `${d.slice(8, 10)}.${d.slice(5, 7)} TAS-DXB 6:00 3:02 9:42`);
      const added = [...sent].reverse().find((x) => x.method === 'sendMessage' && String(x.body.text).includes('Добавлен рейс'))!;
      expect(added.body.text).toContain('TAS-DXB · 6:00 · ночь 3:02 · раб. 9:42');
      expect(added.body.text).toContain('К выплате ≈');
      const undoData = added.body.reply_markup.inline_keyboard[0][0].callback_data as string;
      expect((await loadMonth(db, userId, currentMonth()))!.state.periods[0].flights).toHaveLength(1);

      // «🔁 KUF…» — обратного ещё не было: бот просит время.
      const revData = added.body.reply_markup.inline_keyboard[0][1].callback_data as string;
      expect(added.body.reply_markup.inline_keyboard[0][1].text).toBe('🔁 DXB-TAS');
      await click(701, revData);
      expect(lastText()).toContain('Рейсов DXB-TAS ещё не было');

      await click(701, undoData);
      expect(lastText()).toContain('Отменено: 1 рейс');

      // Обратный уже летали → одно нажатие добавляет его с тем же временем.
      await text(701, `${d.slice(8, 10)}.${d.slice(5, 7)} DXB-TAS 3:04 0:30 5:10`);
      await text(701, `${d.slice(8, 10)}.${d.slice(5, 7)} TAS-DXB 6:00 3:02 9:42`);
      const fwd = [...sent].reverse().find((x) => x.method === 'sendMessage' && String(x.body.text).includes('TAS-DXB · 6:00'))!;
      await click(701, fwd.body.reply_markup.inline_keyboard[0][1].callback_data);
      expect(lastText()).toContain('DXB-TAS · 3:04 · ночь 0:30 · раб. 5:10');
      expect((await loadMonth(db, userId, currentMonth()))!.state.periods[0].flights).toHaveLength(3);
      await removeFlights(db, reg, userId, currentMonth(), (await loadMonth(db, userId, currentMonth()))!.state.periods[0].flights!.map((f) => f.id));
      expect((await loadMonth(db, userId, currentMonth()))!.state.periods[0].flights).toHaveLength(0);

      await text(701, '📊 Итог месяца');
      expect(lastText()).toContain('К выплате');
      expect(lastText()).toContain('Справочный расчёт');

      // Уведомления: включаем напоминание в 21:00.
      await text(701, '/settings');
      expect(lastText()).toContain('Напоминание о рейсе: <b>выключено</b>');
      await click(701, 'n:r:21');
      expect(lastText()).toContain('в 21:00');
      expect((await pool.query(`select remind_hour from users where id = $1`, [userId])).rows[0].remind_hour).toBe(21);

      // Вчера прилетели в DXB → вечером бот предлагает обратный DXB-TAS одной кнопкой.
      const dmOf = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;
      const ago = (n: number) => today(new Date(Date.now() - n * 864e5));
      await text(701, `${dmOf(ago(3))} DXB-TAS 3:04 0:30 5:10`);
      await text(701, `${dmOf(ago(1))} TAS-DXB 6:00 3:02 9:42`);
      const evening = new Date(`${d}T16:10:00Z`); // 21:10 по Ташкенту
      // Если сегодня день выплаты — то сообщение проверяется отдельным тестом; здесь только напоминание.
      await pool.query(`update users set pay_sent = $1`, [d]);
      const before = sent.length;
      expect(await tg.tick(evening)).toBe(1);
      const remind = sent.slice(before).find((x) => x.method === 'sendMessage' && x.body.chat_id === 701)!;
      expect(remind.body.text).toContain('Летали сегодня');
      const qBtn = remind.body.reply_markup.inline_keyboard[0][0];
      expect(qBtn.text).toBe('➕ DXB-TAS · 3:04');
      expect(await tg.tick(evening)).toBe(0); // уже напомнили сегодня
      await click(701, qBtn.callback_data);
      expect(lastText()).toContain('DXB-TAS · 3:04 · ночь 0:30');
      expect((await loadMonth(db, userId, currentMonth()))!.state.periods[0].flights!.some((f) => f.date === d && f.route === 'DXB-TAS')).toBe(true);
      // Рейс за сегодня есть — завтра в это же время напомнит, а сегодня повторно нет; сбросим отметку и проверим молчание.
      await pool.query(`update users set remind_sent = null where id = $1`, [userId]);
      expect(await tg.tick(evening)).toBe(0);

      // 1-го числа в 11:00 — итог прошлого месяца, один раз.
      const next1 = `${shiftMonth(currentMonth(), 1)}-01`;
      const morning = new Date(`${next1}T06:00:00Z`);
      const b2 = sent.length;
      expect(await tg.tick(morning)).toBe(1);
      const monthly = sent.slice(b2).find((x) => x.method === 'sendMessage' && x.body.chat_id === 701)!;
      expect(monthly.body.text).toContain('Итог за');
      expect(monthly.body.text).toContain('пришлите PDF');
      // Перед текстом — карточка «Итог месяца» картинкой.
      expect(sent.slice(b2).findIndex((x) => x.method === 'sendPhoto')).toBeLessThan(sent.slice(b2).indexOf(monthly));
      expect(sent.slice(b2).find((x) => x.method === 'sendPhoto')!.body.multipart).toBeGreaterThan(10_000);
      expect(await tg.tick(morning)).toBe(0);
      // День выплаты сдельной за этот месяц (30-е следующего, с переносом с выходных) — сколько придёт.
      const pay = paymentSchedule(reg, currentMonth())!;
      const payMorning = new Date(`${isoDay(pay.piece)}T06:00:00Z`);
      const b3 = sent.length;
      expect(await tg.tick(payMorning)).toBe(1);
      const payMsg0 = sent.slice(b3).find((x) => x.method === 'sendMessage' && x.body.chat_id === 701)!;
      expect(payMsg0.body.text).toContain('Сегодня срок выплаты');
      expect(payMsg0.body.text).toContain('сдельная часть ≈');
      expect(await tg.tick(payMorning)).toBe(0);
      await text(701, '📊 Итог месяца');
      expect(lastText()).toContain('💸 оклад до');
      await click(701, 'n:m:off');
      expect((await pool.query(`select monthly_on from users where id = $1`, [userId])).rows[0].monthly_on).toBe(false);

      // Подписка: срок → ссылка Payme (способ один) → оплата → подтверждение в чате.
      await text(701, '/pro');
      expect(lastText()).toContain('29 000 сум в месяц');
      await click(701, 'p:3');
      const payMsg = [...sent].reverse().find((x) => x.method === 'editMessageText')!;
      expect(payMsg.body.text).toContain('Pro на 3 месяца — <b>87 000 сум</b>');
      const payUrl = payMsg.body.reply_markup.inline_keyboard[0][0].url as string;
      expect(payUrl).toMatch(/^https:\/\/checkout\.test\.paycom\.uz\//);
      const [order] = (await pool.query(`select id, amount, months from orders where user_id = $1 order by id desc limit 1`, [userId])).rows;
      expect([Number(order.amount), order.months]).toEqual([87000, 3]);
      expect(Buffer.from(payUrl.split('/').pop()!, 'base64').toString()).toContain(`ac.order_id=${order.id};a=8700000`);
      await tg.notifyPaid(order.id); // ещё не оплачен — молчим
      expect(lastText()).not.toContain('Оплата получена');
      await pool.query(`update orders set status = 'paid' where id = $1`, [order.id]);
      await tg.notifyPaid(order.id);
      expect(lastText()).toContain(`Оплата получена — заказ №${order.id}`);

      // Календарь: ссылка подписки и кнопка Google.
      await text(701, '/calendar');
      expect(lastText()).toMatch(/crewpay\.test\/cal\/[A-Za-z0-9_-]{32}\.ics/);

      // Без Pro: заглушка с кнопкой «пригласить коллегу» → ссылка-приглашение.
      const proUntil = (await pool.query(`select pro_until, pro_source from users where id = $1`, [userId])).rows[0];
      await pool.query(`update users set pro_until = null where id = $1`, [userId]);
      await text(701, '/month');
      const gate = [...sent].reverse().find((x) => x.method === 'sendMessage' && x.body.chat_id === 701)!;
      expect(gate.body.text).toContain('в CrewPay Pro');
      expect(gate.body.reply_markup.inline_keyboard.flat().some((b: { callback_data?: string }) => b.callback_data === 'inv')).toBe(true);
      await click(701, 'inv');
      expect(lastText()).toContain('+14 дней Pro');
      await pool.query(`update users set pro_until = $2 where id = $1`, [userId, proUntil.pro_until]);

      // Приглашение: ссылка; незнакомец по ссылке t.me/…?start=ref_… получает кнопку регистрации.
      await text(701, '/invite');
      expect(lastText()).toContain('+14 дней Pro');
      const code = /\?ref=(\w+)/.exec(lastText())![1];
      await text(555, `/start ref_${code}`);
      const welcome = [...sent].reverse().find((x) => x.method === 'sendMessage' && x.body.chat_id === 555)!;
      expect(welcome.body.reply_markup.inline_keyboard[0][0].url).toBe(`https://crewpay.test/?ref=${code}`);

      // Администратор с подключённым Telegram решает заявку кнопкой.
      const [{ id: adminId }] = (await pool.query(`select id from users where email = 'admin@example.com'`)).rows;
      await redeemLinkCode(db, await createLinkCode(db, adminId), { id: 900 });
      cookie = '';
      await register({ email: 'newcomer@example.com', password: 'password1' }, { pending: true });
      const [{ id: newId }] = (await pool.query(`select id from users where email = 'newcomer@example.com'`)).rows;
      await tg.notifyNewUser({ id: newId, email: 'newcomer@example.com', name: '' });
      const note = [...sent].reverse().find((x) => x.method === 'sendMessage' && x.body.chat_id === 900)!;
      expect(note.body.text).toContain('newcomer@example.com');
      await click(701, `a:${newId}:active`); // не администратор
      expect((await pool.query(`select status from users where id = $1`, [newId])).rows[0].status).toBe('pending');
      await click(900, note.body.reply_markup.inline_keyboard[0][0].callback_data);
      expect((await pool.query(`select status, pro_source from users where id = $1`, [newId])).rows[0]).toMatchObject({ status: 'active', pro_source: 'trial' });
      expect(lastText()).toContain('Доступ открыт');
    } finally {
      fake.close();
    }
  });
  it('мини-приложение: вход по initData, привязка Telegram при входе паролем', async () => {
    cookie = '';
    const init = signInitData('123:TEST', { id: 8080, username: 'miniapp' });
    // Telegram ещё не привязан и пользователь не вошёл — просим войти.
    const no = await call('/api/telegram/webapp', { method: 'POST', json: { initData: init } });
    expect(no.status).toBe(404);
    expect((await no.json()).code).toBe('not-linked');
    expect((await call('/api/telegram/webapp', { method: 'POST', json: { initData: 'hash=bad' } })).status).toBe(401);

    // Вошёл паролем внутри мини-приложения → Telegram привязывается.
    const r = await register({ email: 'miniapp@example.com', password: 'password1' });
    cookie = r.headers.get('set-cookie')!.split(';')[0];
    expect((await call('/api/telegram/webapp', { method: 'POST', json: { initData: init } })).status).toBe(200);
    expect((await (await call('/api/me')).json()).telegram).toMatchObject({ linked: true, username: 'miniapp' });

    // Следующий раз — без пароля: только initData.
    cookie = '';
    const auto = await call('/api/telegram/webapp', { method: 'POST', json: { initData: init } });
    expect(auto.status).toBe(200);
    cookie = auto.headers.get('set-cookie')!.split(';')[0];
    expect((await (await call('/api/me')).json()).user.email).toBe('miniapp@example.com');
  });

  it('приглашение коллег: ссылка, регистрация по коду, бонус обоим при открытии доступа — один раз', async () => {
    cookie = '';
    const inv = await register({ email: 'inviter@example.com', password: 'password1' });
    cookie = inv.headers.get('set-cookie')!.split(';')[0];
    const r1 = await (await call('/api/referral')).json();
    expect(r1).toMatchObject({ invited: 0, rewarded: 0, bonusDays: 14, botUrl: `https://t.me/crewpay_test_bot?start=ref_${r1.code}` });
    expect(r1.url).toBe(`https://crewpay.test/?ref=${r1.code}`);
    expect((await (await call('/api/referral')).json()).code).toBe(r1.code); // код постоянный
    const before = (await pool.query(`select pro_until from users where email = 'inviter@example.com'`)).rows[0].pro_until as Date;

    cookie = '';
    await register({ email: 'colleague@example.com', password: 'password1', ref: r1.code }, { pending: true });
    await register({ email: 'stranger@example.com', password: 'password1', ref: 'nosuchcode' }, { pending: true });
    expect((await pool.query(`select referred_by from users where email = 'stranger@example.com'`)).rows[0].referred_by).toBeNull();

    const adm = await call('/api/auth/login', { method: 'POST', json: { email: 'admin@example.com', password: 'password1' } });
    cookie = adm.headers.get('set-cookie')!.split(';')[0];
    expect((await call('/api/admin/access', { method: 'POST', json: { email: 'colleague@example.com', status: 'active' } })).status).toBe(200);
    const col = (await pool.query(`select pro_until, pro_source, ref_rewarded from users where email = 'colleague@example.com'`)).rows[0];
    expect(col.ref_rewarded).toBe(true);
    expect(col.pro_source).toBe('trial');
    // 7 дней пробного + 14 за приглашение.
    expect(Math.round((col.pro_until.getTime() - Date.now()) / 864e5)).toBe(21);
    const after = (await pool.query(`select pro_until from users where email = 'inviter@example.com'`)).rows[0].pro_until as Date;
    expect(Math.round((after.getTime() - before.getTime()) / 864e5)).toBe(14);

    // Повторное открытие доступа бонус не дублирует.
    await call('/api/admin/access', { method: 'POST', json: { email: 'colleague@example.com', status: 'blocked' } });
    await call('/api/admin/access', { method: 'POST', json: { email: 'colleague@example.com', status: 'active' } });
    expect(((await pool.query(`select pro_until from users where email = 'inviter@example.com'`)).rows[0].pro_until as Date).getTime()).toBe(after.getTime());

    cookie = inv.headers.get('set-cookie')!.split(';')[0];
    expect(await (await call('/api/referral')).json()).toMatchObject({ invited: 1, rewarded: 1 });
  });
});
