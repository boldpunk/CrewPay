import type { OtpReport } from './calc/otp';
// Клиент API. Если сервера нет (предпросмотр, статический хостинг) — приложение работает локально.
import type { Payslip, PayslipImport } from './calc/payslip';
import type { PowChallenge, PowSolution } from './pow';

export interface Account {
  id: string;
  email: string;
  name: string;
}

export interface Plan {
  pro: boolean;
  /** Окончание Pro (ISO); null — бессрочно (администратор) или нет подписки. */
  until: string | null;
  source: 'trial' | 'paid' | 'admin' | null;
  admin: boolean;
}

/** Привязка Telegram-бота: подключён ли и имя бота для ссылок (null — бот на сервере не настроен). */
export interface TelegramLink {
  linked: boolean;
  username: string | null;
  bot: string | null;
}

/** Решение администратора о доступе к приложению. */
export type AccessState = 'pending' | 'active' | 'blocked';

export interface LegalInfo {
  operator?: string;
  inn?: string;
  email?: string;
  telegram?: string;
  phone?: string;
}

export interface PlanInfo {
  price: number;
  trialDays: number;
  terms: number[];
  contactUrl: string;
  /** Подключённые способы онлайн-оплаты. */
  providers?: PayProvider[];
  legal?: LegalInfo;
  /** Бот Telegram (без @). */
  bot?: string | null;
}

export type PayProvider = 'payme' | 'click';

export interface PayOrder {
  id: number;
  status: 'pending' | 'paid' | 'cancelled';
  months: number;
  amount: number;
  provider: PayProvider;
  paidAt: string | null;
}

export interface ProRequest {
  id: string;
  months: number;
  createdAt: string;
}

export interface AdminUser {
  email: string;
  name: string;
  proUntil: string | null;
  proSource: string | null;
  status: string;
  access: AccessState;
  createdAt: string;
  plan: Plan;
}

export interface AdminRequest {
  id: string;
  months: number;
  note: string;
  createdAt: string;
  email: string;
  name: string;
  proUntil: string | null;
}

export interface ServerProfile {
  name?: string;
  employeeId?: string;
  organization?: string;
  department?: string;
  salaries?: Record<string, string>;
  settings?: Record<string, string>;
  theme?: 'system' | 'light' | 'dark';
  airports?: string[];
}

export interface ServerMonth {
  month: string;
  state: unknown;
  /** errors — черновик: расчёт ещё не заполнен (сохранён только журнал рейсов). */
  totals: { total: number; net: number; tax: number; piece: number; time: number; extras: number; errors?: string[] };
  payslipId: string | null;
  updatedAt: string;
}

export interface UploadedPayslip {
  id: string;
  filename: string;
  createdAt: string;
  parsed: Payslip;
  imported: PayslipImport;
}

export interface PayslipSummary {
  id: string;
  month: string | null;
  filename: string;
  parsed: Payslip;
  createdAt: string;
}

export interface CalendarLinks {
  url: string;
  webcal: string;
  google: string;
}

export interface AdminStats {
  total: number;
  active: number;
  pro: number;
  paid: number;
  telegram: number;
  week: number;
  monthsActive: number;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}

async function req<T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('x-crewpay', '1');
  let body = init.body;
  if (init.json !== undefined) {
    headers.set('content-type', 'application/json');
    body = JSON.stringify(init.json);
  }
  const res = await fetch(path, { ...init, body, headers, credentials: 'same-origin' });
  if (!res.ok) {
    let msg = 'Сервер недоступен';
    let code: string | undefined;
    try {
      const j = (await res.json()) as { error?: string; code?: string };
      msg = j.error ?? msg;
      code = j.code;
    } catch {
      /* не JSON */
    }
    throw new ApiError(res.status, msg, code);
  }
  const type = res.headers.get('content-type') ?? '';
  return (type.includes('application/json') ? res.json() : res.blob()) as Promise<T>;
}

export const api = {
  async available(): Promise<boolean> {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 4000);
      const res = await fetch('api/health', { signal: ctrl.signal, cache: 'no-store' });
      clearTimeout(t);
      return res.ok && (res.headers.get('content-type') ?? '').includes('json');
    } catch {
      return false;
    }
  },
  me: async () => {
    const r = await req<{ user: Account | null; profile: ServerProfile; plan: Plan; access: AccessState; request: ProRequest | null; telegram?: TelegramLink }>(
      'api/session',
      { cache: 'no-store' },
    );
    if (!r.user) throw new ApiError(401, 'Войдите в аккаунт');
    return { ...r, user: r.user };
  },
  telegramWebapp: (initData: string) => req<{ ok: true }>('api/telegram/webapp', { method: 'POST', json: { initData } }),
  linkTelegram: () => req<{ url: string }>('api/telegram/link', { method: 'POST' }),
  unlinkTelegram: () => req<{ ok: true }>('api/telegram', { method: 'DELETE' }),
  regulation: () => req<unknown>('api/regulation', { cache: 'no-store' }),
  challenge: () => req<PowChallenge>('api/auth/challenge', { cache: 'no-store' }),
  referral: () => req<Referral>('api/referral', { cache: 'no-store' }),
  calendar: () => req<CalendarLinks>('api/calendar', { cache: 'no-store' }),
  calendarReset: () => req<CalendarLinks>('api/calendar/reset', { method: 'POST' }),
  register: (body: { email: string; password: string; name: string; captcha: PowSolution; website: string; accept: boolean; ref?: string }) =>
    req<{ user: Account; plan: Plan }>('api/auth/register', { method: 'POST', json: body }),
  login: (email: string, password: string) => req<{ user: Account }>('api/auth/login', { method: 'POST', json: { email, password } }),
  logout: () => req<{ ok: true }>('api/auth/logout', { method: 'POST' }),
  changePassword: (current: string, next: string) =>
    req<{ ok: true }>('api/auth/password', { method: 'POST', json: { current, next } }),
  saveProfile: (p: ServerProfile) => req<{ profile: ServerProfile }>('api/profile', { method: 'PUT', json: p }),
  months: () => req<{ months: ServerMonth[] }>('api/months'),
  saveMonth: (month: string, state: unknown, payslipId: string | null, draft = false) =>
    req<{ month: string; totals: ServerMonth['totals'] }>(`api/months/${month}${draft ? '?draft=1' : ''}`, { method: 'PUT', json: { state, payslipId } }),
  deleteMonth: (month: string) => req<{ ok: true }>(`api/months/${month}`, { method: 'DELETE' }),
  otpList: () => req<{ reports: OtpReport[] }>('api/otp'),
  otpSave: (r: OtpReport) => req<{ ok: true }>(`api/otp/${encodeURIComponent(r.id)}`, { method: 'PUT', json: r }),
  otpSend: (reports: OtpReport[]) => req<{ ok: true }>('api/otp/send', { method: 'POST', json: { reports } }),
  otpDelete: (id: string) => req<{ ok: true }>(`api/otp/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  uploadPayslip: (file: File) => {
    const fd = new FormData();
    fd.set('file', file);
    return req<UploadedPayslip>('api/payslips', { method: 'POST', body: fd });
  },
  payslips: () => req<{ payslips: PayslipSummary[] }>('api/payslips'),
  deletePayslip: (id: string) => req<{ ok: true }>(`api/payslips/${id}`, { method: 'DELETE' }),
  payslipUrl: (id: string) => `api/payslips/${id}/file`,
  report: (body: unknown) => req<Blob>('api/report', { method: 'POST', json: body }),
  planInfo: () => req<PlanInfo>('api/plan'),
  requestPro: (months: number, note: string) =>
    req<{ request: ProRequest }>('api/subscription/request', { method: 'POST', json: { months, note } }),
  cancelProRequest: () => req<{ ok: true }>('api/subscription/request', { method: 'DELETE' }),
  adminSubscriptions: (q = '') =>
    req<{ requests: AdminRequest[]; pending: AdminUser[]; users: AdminUser[]; stats?: AdminStats }>(`api/admin/subscriptions${q ? `?q=${encodeURIComponent(q)}` : ''}`),
  adminGrant: (email: string, months: number) =>
    req<{ email: string; plan: Plan }>('api/admin/grant', { method: 'POST', json: { email, months } }),
  checkout: (provider: PayProvider, months: number) =>
    req<{ orderId: number; url: string }>('api/pay/checkout', { method: 'POST', json: { provider, months } }),
  order: (id: number) => req<{ order: PayOrder; plan: Plan }>(`api/pay/orders/${id}`, { cache: 'no-store' }),
  adminAccess: (email: string, status: AccessState) =>
    req<{ email: string; access: AccessState; plan: Plan }>('api/admin/access', { method: 'POST', json: { email, status } }),
  adminResetPassword: (email: string) =>
    req<{ email: string; password: string }>('api/admin/password-reset', { method: 'POST', json: { email } }),
  adminReject: (id: string) => req<{ ok: true }>(`api/admin/requests/${id}/reject`, { method: 'POST' }),
};

export interface Referral {
  code: string;
  url: string;
  botUrl: string | null;
  invited: number;
  rewarded: number;
  bonusDays: number;
}
