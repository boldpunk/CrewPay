// Шрифты — со своего сервера (быстрее, без запросов к Google): нужны начертания из макета.
import './fonts.css';
import './style.css';
import { availableAircraft, calculateMonth, findPosition, positionsFor, statusesFor } from './calc/engine';
import { hours as fmtHours, money, moneyRounded, num, parseHours, parseMoney } from './calc/format';
import { monthOutlook } from './calc/outlook';
import { homeBase as homeBaseOf, nextLikely } from './calc/suggest';
import { type RosterFlight, parseRoster } from './calc/roster';
import { formatDate, paymentSchedule, payouts, workingDays } from './calc/paydates';
import { type ReconRow, reconcile } from './calc/payslip';
import {
  type FlightForm,
  formatDuration,
  isPublicHoliday,
  normalizeRoute,
  parseDuration,
  parseQuickLine,
  summarizeFlights,
  validRoute,
} from './calc/flights';
import { type Account, ApiError, type CalendarLinks, type Referral, type ServerProfile, type UploadedPayslip, api, type Plan, type PlanInfo, type PayOrder, type PayProvider, type ProRequest, type TelegramLink } from './api';
import type { Category, MonthResult, Regulation, ResolvedPosition } from './calc/types';
import {
  type AppState,
  type Backup,
  type HistoryEntry,
  type PeriodForm,
  type Profile,
  type Theme,
  EXTRA_PRESETS,
  defaultPeriod,
  defaultState,
  hasSavedState,
  loadHistory,
  loadProfile,
  loadSalaries,
  loadState,
  makeBackup,
  parseBackup,
  saveHistory,
  saveProfile,
  saveSalaries,
  saveState,
  sanitize,
  syncFlightsToPeriod as syncPeriodFlights,
  toMonthInput,
} from './state';
import { icon, logoMark } from './ui/icons';
import { type PowChallenge, type PowSolution, solvePow } from './pow';
import { haptic, loadTelegram, setTelegram, telegramApp } from './tgapp';
import { type OtpCtx, otpCount, otpSync, otpUnsynced, renderOtp } from './otpview';
import { CENTRUM_AIRPORTS, cityOf, isCentrum, matchAirport } from './airports';

type View = 'calc' | 'flights' | 'history' | 'profile' | 'settings' | 'pro' | 'legal' | 'otp';
/** guest — не вошёл; pending — ждёт администратора; blocked — доступ закрыт; offline — нет связи и нет сохранённого доступа. */
type Access = 'guest' | 'pending' | 'blocked' | 'active' | 'offline';

/** Сборка для предпросмотра во встроенном окне (claude.ai): там нет печати, скачивания файлов и service worker. */
const IS_EMBED = import.meta.env.VITE_TARGET === 'embed';
const CAN_PRINT = !IS_EMBED;
const CAN_DOWNLOAD = !IS_EMBED;

const CREDIT_URL = 'https://boldstudio.uz';

// Ставки приходят с сервера только после того, как администратор открыл доступ.
let reg!: Regulation;
let access: Access = 'guest';
let state: AppState;
let history: HistoryEntry[] = [];
let profile: Profile | null = null;
let salaries: Record<string, string> = {};
/** Свои направления пользователя (не из списка Centrum Air). */
let myAirports: string[] = (() => {
  try {
    const v = JSON.parse(localStorage.getItem('crewpay.airports') ?? '[]');
    return Array.isArray(v) ? v.filter((x) => /^[A-Z]{3}$/.test(x)) : [];
  } catch {
    return [];
  }
})();
let view: View = 'calc';
let lastResult: MonthResult | null = null;
/** Последняя показанная сумма «К выплате» — от неё «докручиваем» до новой. */
let shownNet: number | null = null;
let netAnim = 0;

const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

/** Сумма плавно перетекает к новому значению (как счётчик), а не прыгает. */
function animateNet(el: HTMLElement, to: number) {
  cancelAnimationFrame(netAnim);
  const from = shownNet;
  shownNet = to;
  const paint = (v: number) => (el.innerHTML = `${money(v)}<span class="cur">сум</span>`);
  if (from === null || from === to || reducedMotion()) return paint(to);
  el.classList.remove('bump');
  void el.offsetWidth;
  el.classList.add('bump');
  const start = performance.now();
  const dur = Math.min(700, 260 + Math.log10(Math.abs(to - from) + 1) * 60);
  const step = (t: number) => {
    const k = Math.min(1, (t - start) / dur);
    const e = 1 - Math.pow(1 - k, 3);
    paint(k < 1 ? Math.round(from + (to - from) * e) : to);
    if (k < 1) netAnim = requestAnimationFrame(step);
  };
  netAnim = requestAnimationFrame(step);
}
/** Сервер доступен (на статическом хостинге и в предпросмотре — нет). */
let serverUp = false;
let account: Account | null = null;
/** Подписка текущего аккаунта. */
let plan: Plan | null = null;
let proRequest: ProRequest | null = null;
let planInfo: PlanInfo | null = null;
let telegram: TelegramLink | null = null;

const PLAN_KEY = 'crewpay.plan';

/**
 * Pro-функции: журнал рейсов, загрузка листков, PDF-отчёт.
 * Без сервера (предпросмотр) всё открыто; офлайн — по последнему известному плану аккаунта.
 */
function isPro(): boolean {
  if (serverUp) return !!plan?.pro;
  if (IS_EMBED) return true;
  try {
    const p = JSON.parse(localStorage.getItem(PLAN_KEY) ?? 'null') as Plan | null;
    return !!p && (p.admin || (!!p.until && new Date(p.until).getTime() > Date.now()));
  } catch {
    return false;
  }
}

function rememberPlan() {
  try {
    if (plan) localStorage.setItem(PLAN_KEY, JSON.stringify(plan));
    else localStorage.removeItem(PLAN_KEY);
  } catch {
    /* хранилище недоступно */
  }
}

const app = document.getElementById('app')!;

// ---------- helpers ----------

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);

const period = () => state.periods[state.active];

function persist() {
  saveState(state);
}

function monthLabel(ym: string, short = false): string {
  const [y, m] = ym.split('-').map(Number);
  if (!y || !m) return ym;
  const d = new Date(y, m - 1, 1);
  if (short) return d.toLocaleDateString('ru-RU', { month: 'short' }).replace('.', '');
  const s = d.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' }).replace(' г.', '');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** «за август 2026» */
function monthFor(ym: string): string {
  return `за ${monthLabel(ym).toLowerCase()}`;
}

function shiftMonth(ym: string, delta: number): string {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/** В листке фамилия идёт первой: «IVANOV IVAN IVANOVICH» → «Ivan Ivanov». */
function displayName(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  if (parts.length >= 2) return `${cap(parts[1])} ${cap(parts[0])}`;
  return parts.map(cap).join(' ');
}

function initials(name: string): string {
  return displayName(name)
    .split(' ')
    .map((w) => w[0] ?? '')
    .join('')
    .slice(0, 2)
    .toUpperCase();
}

function applyTheme() {
  const root = document.documentElement;
  // До открытия доступа состояния расчёта ещё нет — тему берём из сохранённого.
  const theme = (state as AppState | undefined)?.theme ?? savedTheme();
  // В Telegram «как в системе» — значит как в Telegram.
  const tg = telegramApp();
  if (theme === 'system' && tg) root.setAttribute('data-theme', tg.colorScheme);
  else if (theme === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', theme);
  // Шапка Telegram — край неба; фон — фон приложения.
  if (tg) {
    tg.setHeaderColor?.('#0a1440');
    const bg = getComputedStyle(root).getPropertyValue('--bg').trim();
    if (bg) tg.setBackgroundColor?.(bg);
  }
}

function savedTheme(): AppState['theme'] {
  try {
    const t = (JSON.parse(localStorage.getItem('crewpay.state.v1') ?? 'null') as { theme?: string } | null)?.theme;
    return t === 'light' || t === 'dark' ? t : 'system';
  } catch {
    return 'system';
  }
}

function isValidRegulation(x: unknown): x is Regulation {
  const r = x as Regulation;
  return !!r && Array.isArray(r.aircraft) && !!r.pilot && !!r.cabin && !!r.constants && !!r.regulation;
}

const REG_KEY = 'crewpay.reg';
const ACCESS_KEY = 'crewpay.access';

/** Ставки — только для пользователей с открытым доступом; копия на устройстве — для работы офлайн. */
async function fetchRegulation(): Promise<Regulation | null> {
  try {
    const data: unknown = await api.regulation();
    if (isValidRegulation(data)) {
      try {
        localStorage.setItem(REG_KEY, JSON.stringify(data));
      } catch {
        /* хранилище недоступно */
      }
      return data;
    }
  } catch {
    /* сеть — берём копию */
  }
  return cachedRegulation();
}

function cachedRegulation(): Regulation | null {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(REG_KEY) ?? 'null');
    return isValidRegulation(data) ? data : null;
  } catch {
    return null;
  }
}

/** Выход или закрытый доступ: на устройстве не остаётся ни ставок, ни отметки о доступе. */
function forgetAccess() {
  try {
    localStorage.removeItem(REG_KEY);
    localStorage.removeItem(ACCESS_KEY);
  } catch {
    /* хранилище недоступно */
  }
}

function rememberAccess() {
  try {
    localStorage.setItem(ACCESS_KEY, access);
  } catch {
    /* хранилище недоступно */
  }
}

/** Первичная загрузка данных приложения — когда ставки уже есть. */
function initData(r: Regulation) {
  reg = r;
  state = loadState(reg);
}

function positionSalary(pos: ResolvedPosition): number | null {
  if (pos.guaranteed) return pos.guaranteed.salary ?? null;
  if (pos.cabin) return pos.cabin.salary ?? null;
  const all = [
    ...reg.pilot.normative.positions,
    ...reg.pilot.fixedSalary,
    ...reg.cabin.includedInSalary.positions,
    ...reg.cabin.fixedSalary,
  ];
  return all.find((p) => p.id === pos.id)?.salary ?? null;
}

/** Оклад для должности: сначала личный (запомненный), затем по штатному расписанию. */
function salaryFor(pos: ResolvedPosition | undefined): { value: string; source: 'mine' | 'table' | null } {
  if (!pos) return { value: '', source: null };
  if (salaries[pos.id]) return { value: salaries[pos.id], source: 'mine' };
  const table = positionSalary(pos);
  if (table) return { value: num(table), source: 'table' };
  return { value: '', source: null };
}

// ---------- position search ----------

/** Как должности называют в обиходе — поиск находит и по этим словам. */
const ALIASES: Record<string, string[]> = {
  captain: ['квс', 'командир', 'cpt', 'captain'],
  'first-officer': ['2п', 'второй', 'fo', 'first officer', 'копилот'],
  'pilot-instructor': ['пи', 'инструктор', 'tri', 'спецрейсы'],
  'pilot-examiner': ['экзаменатор', 'tre', 'examiner'],
  fa: ['бп', 'стюард', 'стюардесса', 'flight attendant', 'cabin crew'],
  'fa-purser': ['бригадир', 'старший', 'сбп', 'purser', 'senior'],
  'fa-instructor': ['инструктор', 'бп инструктор', 'instructor'],
  'pilot-crm': ['crm'],
  'fa-crm': ['crm'],
};

const normText = (s: string) =>
  s.toLowerCase().replace(/ё/g, 'е').replace(/[-–—]/g, ' ').replace(/\s+/g, ' ').trim();

interface PositionOption {
  pos: ResolvedPosition;
  group: string;
}

function groupTitle(pos: ResolvedPosition): string {
  switch (pos.kind) {
    case 'guaranteed':
      return 'Пилоты · гарантированный налёт';
    case 'normative':
      return 'Пилоты · гарантия 20 ч (технические, методисты, инспекторы, CRM)';
    case 'cabin':
      return 'Бортпроводники';
    case 'cabinIncluded':
      return 'Бортпроводники · налёт в окладе';
    default:
      return pos.category === 'pilot' ? 'Пилоты · фиксированный оклад' : 'Бортпроводники · фиксированный оклад';
  }
}

function searchPositions(query: string, category: Category): PositionOption[] {
  const all = [...positionsFor(reg, 'pilot'), ...positionsFor(reg, 'cabin')].map((pos) => ({
    pos,
    group: groupTitle(pos),
  }));
  const q = normText(query);
  if (!q) return all.filter((o) => o.pos.category === category);
  const words = q.split(' ');
  return all
    .map((o) => {
      const hay = normText(o.pos.label);
      const aliases = (ALIASES[o.pos.id] ?? []).map(normText);
      let score = 0;
      if (aliases.includes(q)) score = 110;
      else if (hay.startsWith(q)) score = 100;
      else if (aliases.some((a) => a.startsWith(q))) score = 70;
      else if (words.every((w) => hay.split(' ').some((t) => t.startsWith(w)))) score = 60;
      else if (hay.includes(q)) score = 40;
      if (score && o.pos.category === category) score += 5;
      return { o, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.o);
}

// ---------- shell ----------

const TABS: [View, string, string][] = [
  ['calc', 'Расчёт', 'calc'],
  ['flights', 'Рейсы', 'plane'],
  ['history', 'История', 'history'],
  ['profile', 'Профиль', 'user'],
  ['settings', 'Настройки', 'sliders'],
];
/** На телефоне 5 вкладок; «Настройки» открываются из профиля. */
const MOBILE_TABS = TABS.filter(([id]) => id !== 'settings');
/** Отчёт OTP — отдельный раздел (бумажная отчётность бригадира), не связан с налётом. */
const OTP_TAB: [View, string, string] = ['otp', 'OTP', 'receipt'];
const withOtp = (tabs: [View, string, string][]) => {
  if (!showOtp()) return tabs;
  const i = tabs.findIndex(([id]) => id === 'profile' || id === 'settings');
  return [...tabs.slice(0, i), OTP_TAB, ...tabs.slice(i)];
};

function renderShell() {
  const ini = profile?.name ? initials(profile.name) : '';
  const open = access === 'active';
  app.classList.toggle('gated', !open);
  app.innerHTML = `
    <header class="topbar">
      <div class="topbar-inner">
        <button class="brand" data-view="calc" aria-label="CrewPay — к расчёту">
          ${logoMark(34)}
          <span class="wordmark">Crew<span>Pay</span></span>
        </button>
        ${open ? `<nav class="nav-desktop" aria-label="Разделы">
          ${withOtp(TABS.filter(([id]) => id !== 'profile'))
            .map(
              ([id, label, ic]) =>
                `<button class="nav-link${view === id ? ' active' : ''}" data-view="${id}" ${view === id ? 'aria-current="page"' : ''}>${icon(ic)}<span>${label}</span></button>`,
            )
            .join('')}
        </nav>
        <button class="avatar${view === 'profile' ? ' active' : ''}" data-view="profile" aria-label="Профиль">
          ${ini ? `<span>${esc(ini)}</span>` : icon('user')}
        </button>` : ''}
      </div>
    </header>
    <main id="view"></main>
    <footer class="site-footer">
      <div class="footer-inner">
        <div class="footer-brand">
          ${logoMark(22)}
          <span>© ${new Date().getFullYear()} CrewPay</span>
          <button class="footer-link" data-view="legal">Условия и контакты</button>
        </div>
        <a class="credit" href="${CREDIT_URL}" target="_blank" rel="noopener">
          <span>Дизайн и разработка —</span>
          <b>@boldpunk</b>
          <span class="credit-domain">boldstudio.uz</span>
          ${icon('arrowUpRight', 'icon credit-arrow')}
        </a>
      </div>
    </footer>
    ${open && telegramApp() && showOtp() ? `<nav class="tg-tabbar" aria-label="Разделы">
      <button class="tab${view !== 'otp' ? ' active' : ''}" data-view="flights">${icon('plane')}<span>Рейсы</span></button>
      <button class="tab${view === 'otp' ? ' active' : ''}" data-view="otp">${icon('receipt')}<span>Отчёт OTP</span></button>
    </nav>` : ''}
    ${open ? `<nav class="tabbar" aria-label="Разделы" style="--tabs:${withOtp(MOBILE_TABS).length}">
      ${withOtp(MOBILE_TABS).map(
        ([id, label, ic]) =>
          `<button class="tab${view === id || (id === 'profile' && (view === 'settings' || view === 'pro')) ? ' active' : ''}" data-view="${id}" ${view === id ? 'aria-current="page"' : ''}>${icon(ic)}<span>${label}</span></button>`,
      ).join('')}
    </nav>` : ''}
    <div id="toast" class="toast" role="status" aria-live="polite"></div>
  `;
  app.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((b) =>
    b.addEventListener('click', () => go(b.dataset.view as View)),
  );
  renderView();
  syncTelegramChrome();
}

/** Кнопки Telegram под мини-приложением: «Добавить рейс» на странице рейсов, «Назад» — на остальных. */
function syncTelegramChrome() {
  const tg = telegramApp();
  if (!tg) return;
  const form = access === 'active' && !!document.getElementById('nf-form');
  const route = draft && draft.from.length === 3 && draft.to.length === 3 ? ` ${draft.from}-${draft.to}` : '';
  tg.MainButton.setParams({ text: `Добавить рейс${route}`, is_visible: form && view !== 'otp', is_active: true });
  if (view === 'otp') tg.BackButton.show();
  else tg.BackButton.hide();
}

function go(v: View) {
  const from = withOtp(TABS).findIndex(([id]) => id === view);
  const to = withOtp(TABS).findIndex(([id]) => id === v);
  view = v;
  syncPath();
  renderShell();
  window.scrollTo({ top: 0 });
  // Переход между разделами: страница въезжает с той стороны, куда идём по вкладкам.
  const el = $('#view');
  if (el && !reducedMotion()) {
    el.classList.add('enter', to >= 0 && from >= 0 && to < from ? 'from-left' : 'from-right');
    setTimeout(() => el.classList.remove('enter', 'from-left', 'from-right'), 700);
  }
}

/** У страницы условий свой адрес — его можно дать платёжной системе: crewpay.uz/legal. */
function syncPath() {
  if (IS_EMBED) return;
  const path = view === 'legal' ? '/legal' : '/';
  if (location.pathname !== path) window.history.replaceState(null, '', path);
}

function renderView() {
  const root = $('#view')!;
  if (view === 'legal') return renderLegal(root);
  if (access !== 'active') return renderGate(root);
  if (view === 'otp') return renderOtp(root, otpCtx());
  // В Telegram — только быстрый ввод рейса; журнал, расчёт и отчёты — на сайте.
  if (telegramApp()) return renderQuick(root);
  if (view === 'calc') renderCalc(root);
  else if (view === 'flights') renderFlights(root);
  else if (view === 'history') renderHistory(root);
  else if (view === 'profile') renderProfile(root);
  else if (view === 'pro') renderPro(root);
  else renderSettings(root);
}

const localIso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Уведомление с кнопкой «Вернуть» (после удаления свайпом). */
function undoToast(msg: string, onUndo: () => void, ic = 'trash') {
  const t = $('#toast');
  if (!t) return;
  t.innerHTML = `${icon(ic)}<span>${esc(msg)}</span><button type="button" class="toast-undo">Вернуть</button>`;
  t.classList.add('show', 'has-action');
  t.querySelector('button')!.addEventListener('click', () => {
    t.classList.remove('show', 'has-action');
    haptic.tap();
    onUndo();
  });
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.remove('show', 'has-action'), 5000);
}

let toastTimer = 0;
function toast(msg: string) {
  const t = $('#toast');
  if (!t) return;
  t.innerHTML = `${icon('check')}<span>${esc(msg)}</span>`;
  t.classList.remove('has-action');
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.remove('show'), 2400);
}

/** Подтверждение внутри страницы (нативный confirm() недоступен во встроенных окнах и плохо выглядит на телефоне). */
function ask(message: string, okLabel: string, danger = false): Promise<boolean> {
  return new Promise((resolve) => {
    const prevFocus = document.activeElement as HTMLElement | null;
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `
      <div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="modal-msg">
        <div class="modal-icon${danger ? ' danger' : ''}">${icon(danger ? 'trash' : 'info')}</div>
        <p id="modal-msg">${esc(message)}</p>
        <div class="modal-actions">
          <button class="btn" data-answer="no">Отмена</button>
          <button class="btn ${danger ? 'danger-fill' : 'primary'}" data-answer="yes">${esc(okLabel)}</button>
        </div>
      </div>`;
    const close = (answer: boolean) => {
      overlay.remove();
      document.removeEventListener('keydown', onKey);
      if (prevFocus?.isConnected) prevFocus.focus();
      resolve(answer);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close(false);
    };
    overlay.addEventListener('click', (e) => {
      const t = e.target as HTMLElement;
      if (t === overlay) return close(false);
      const a = t.closest<HTMLElement>('[data-answer]')?.dataset.answer;
      if (a) close(a === 'yes');
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(overlay);
    overlay.querySelector<HTMLButtonElement>('[data-answer=yes]')!.focus();
  });
}

// ---------- calculator ----------

type FieldKind = 'hours' | 'money';

function field(
  name: string,
  label: string,
  value: string,
  opts: { hint?: string; placeholder?: string; kind?: FieldKind; suffix?: string; ic?: string; badge?: string } = {},
) {
  const kind = opts.kind ?? 'hours';
  const id = `f-${name}`;
  return `
    <div class="field">
      <label class="field-label" for="${id}">${opts.ic ? icon(opts.ic) : ''}<span>${label}</span>${opts.badge ?? ''}</label>
      <div class="input-wrap">
        <input id="${id}" type="text" inputmode="${kind === 'money' ? 'numeric' : 'decimal'}" autocomplete="off" spellcheck="false"
          name="${name}" data-kind="${kind}" value="${esc(value)}" placeholder="${esc(opts.placeholder ?? '0')}" />
        ${opts.suffix ? `<span class="suffix">${opts.suffix}</span>` : ''}
      </div>
    </div>`;
}

function prettyMoney(raw: string): string {
  const v = parseMoney(raw);
  return raw.trim() !== '' && Number.isFinite(v) ? num(v) : raw;
}

function renderCalc(root: HTMLElement) {
  document.body.classList.remove('typing');
  if (!isPro()) {
    root.innerHTML = `
      <section class="page">
        <div class="page-head"><h1>Расчёт</h1></div>
        ${proGate('Калькулятор налёта и зарплаты — в CrewPay Pro', 'Введите налёт и должность — CrewPay посчитает, сколько придёт на руки, и сверит с расчётным листком.')}
      </section>`;
    return;
  }
  const p = period();
  const position = findPosition(reg, p.category, p.positionId);
  const avail = availableAircraft(reg, position);
  const statuses = statusesFor(reg, p.category);
  const unit = state.settings.proportionBasis === 'days' ? 'дн.' : 'ч';
  const isFixed = position?.kind === 'fixed';
  const multi = state.periods.length > 1;
  const sal = salaryFor(position);
  const salaryBadge =
    p.salary.trim() !== '' && sal.source && parseMoney(sal.value) === parseMoney(p.salary)
      ? `<span class="badge">${sal.source === 'mine' ? 'мой' : 'штатное'}</span>`
      : '';
  const five = workingDays(reg, state.month, false);
  const six = workingDays(reg, state.month, true);

  root.innerHTML = `
    <div class="layout">
      <section class="form-col" aria-label="Ввод данных">
        ${uploadCard()}
        <div class="card">
          <div class="month-stepper">
            <button class="icon-btn" data-month="-1" aria-label="Предыдущий месяц">${icon('chevron', 'icon rot90')}</button>
            <label class="month-pick">
              ${icon('calendar')}
              <span class="month-name">${esc(monthLabel(state.month))}</span>
              <input type="month" id="f-month" value="${esc(state.month)}" aria-label="Расчётный месяц" />
            </label>
            <button class="icon-btn" data-month="1" aria-label="Следующий месяц">${icon('chevron', 'icon rot-90')}</button>
          </div>
          <div class="grid2">
            ${field('norm', `Норма месяца, ${unit}`, state.norm, {
              placeholder: state.settings.proportionBasis === 'days' ? 'напр. 25' : 'напр. 176',
              ic: 'calendar',
            })}
            ${field('worked', `Отработано, ${unit}`, p.worked, { placeholder: multi ? '0' : '= норме', ic: 'check' })}
          </div>
          ${
            state.settings.proportionBasis === 'days' && five && six
              ? `<div class="suggest">
                  <span class="muted small">Норма по календарю:</span>
                  <button class="chip${state.norm === String(five) ? ' active' : ''}" data-norm="${five}">5-дневка · ${five}</button>
                  <button class="chip${state.norm === String(six) ? ' active' : ''}" data-norm="${six}">6-дневка · ${six}</button>
                </div>`
              : ''
          }
        </div>

        <div class="periods" role="tablist" aria-label="Периоды">
          ${
            multi
              ? state.periods
                  .map(
                    (_, i) =>
                      `<button class="chip${i === state.active ? ' active' : ''}" data-period="${i}">Период ${i + 1}</button>`,
                  )
                  .join('') +
                `<button class="chip ghost danger" data-action="remove-period">${icon('trash')}Удалить период ${state.active + 1}</button>`
              : `<button class="chip ghost" data-action="add-period">${icon('split')}Перевод на другую должность в этом месяце</button>`
          }
        </div>

        <div class="card">
          <div class="card-head">${icon('briefcase')}<h2>Должность${multi ? ` · период ${state.active + 1}` : ''}</h2></div>
          <div class="segmented" role="radiogroup" aria-label="Категория">
            ${(['pilot', 'cabin'] as Category[])
              .map(
                (c) => `
              <button role="radio" aria-checked="${p.category === c}" class="seg${p.category === c ? ' active' : ''}" data-category="${c}">
                ${icon(c === 'pilot' ? 'plane' : 'crew')}<span>${c === 'pilot' ? 'Пилоты' : 'Бортпроводники'}</span>
              </button>`,
              )
              .join('')}
          </div>
          <div class="field">
            <label class="field-label" for="pos-input">${icon('search')}<span>Должность в полёте</span></label>
            <div class="combo" id="pos-combo">
              <input id="pos-input" type="text" role="combobox" aria-expanded="false" aria-controls="pos-list" aria-autocomplete="list"
                autocomplete="off" spellcheck="false" value="${esc(position?.label ?? '')}" placeholder="Начните писать: КВС, бригадир, инструктор…" />
              <button class="combo-toggle" type="button" tabindex="-1" aria-label="Показать все должности">${icon('chevron')}</button>
              <ul id="pos-list" class="combo-list" role="listbox" hidden></ul>
            </div>
          </div>
          ${
            position?.needsAircraft
              ? `
          <div class="field">
            <span class="field-label">${icon('plane')}<span>Тип ВС</span></span>
            <div class="aircraft" role="radiogroup" aria-label="Тип ВС">
              ${reg.aircraft
                .map((a, i) => {
                  const ok = avail.includes(i);
                  return `<button role="radio" class="ac${p.aircraft === i ? ' active' : ''}" data-aircraft="${i}" ${ok ? '' : 'disabled title="Недоступно для этой должности"'} aria-checked="${p.aircraft === i}">${esc(a)}</button>`;
                })
                .join('')}
            </div>
          </div>`
              : ''
          }
          <div class="field">
            <label class="field-label" for="f-statusId">${icon('shield')}<span>Статус допуска</span></label>
            <div class="select-wrap">
              <select id="f-statusId">
                ${statuses
                  .map(
                    (s) =>
                      `<option value="${esc(s.id)}"${s.id === p.statusId ? ' selected' : ''}>${esc(s.label)}</option>`,
                  )
                  .join('')}
              </select>
              ${icon('chevron', 'icon select-chevron')}
            </div>
          </div>
        </div>

        ${
          isFixed
            ? ''
            : `
        <div class="card">
          <div class="card-head">${icon('clock')}<h2>Налёт за ${multi ? 'период' : 'месяц'}</h2>${
            p.flights.length
              ? ''
              : `<button class="chip head-note-btn" data-go="flights">${icon('plane')}По рейсам</button>`
          }</div>
          ${
            p.flights.length
              ? fromLogHtml(p)
              : `<div class="grid2">
            ${field('hours', 'Фактический налёт', p.hours, { suffix: 'ч', ic: 'clock', hint: 'Всего, с ночными и праздничными. Можно 65:30' })}
            ${field('nightHours', 'Из них ночной', p.nightHours, { suffix: 'ч', ic: 'moon' })}
            ${field('holidayHours', 'Из них праздничный', p.holidayHours, { suffix: 'ч', ic: 'star' })}
            ${field('nightHolidayHours', 'Ночью в праздник', p.nightHolidayHours, { suffix: 'ч', ic: 'moon', hint: 'Входят и в ночные, и в праздничные' })}
            ${field('deadheadHours', 'Dead Head', p.deadheadHours, {
              suffix: 'ч',
              ic: 'plane',
              hint:
                reg.constants.deadheadMultiplier > 0
                  ? `Фактические часы; оплата ${num(reg.constants.deadheadMultiplier * 100)} %`
                  : 'Не оплачивается',
            })}
          </div>`
          }
        </div>`
        }

        <div class="card">
          <div class="card-head">${icon('wallet')}<h2>Оклад и ставка</h2></div>
          <div class="grid2">
            ${field('salary', 'Должностной оклад', prettyMoney(p.salary), {
              kind: 'money',
              suffix: 'сум',
              ic: 'briefcase',
              placeholder: 'тариф',
              badge: salaryBadge,
              hint: 'Запоминается для этой должности',
            })}
            ${
              isFixed
                ? ''
                : field('rate', 'Часовая ставка', prettyMoney(p.rate), {
                    kind: 'money',
                    suffix: 'сум',
                    ic: 'coin',
                    hint: `По умолчанию ${money(p.category === 'pilot' ? reg.pilot.defaultRate : reg.cabin.defaultRate)}`,
                  })
            }
          </div>
        </div>

        <div class="card">
          <div class="card-head">${icon('sparkle')}<h2>Прочие начисления</h2></div>
          ${
            state.extras.length
              ? `<div class="extras">
            ${state.extras
              .map(
                (x, i) => `
              <div class="extra-row">
                <input type="text" class="extra-title" id="x-title-${i}" data-extra="${i}" data-prop="title" value="${esc(x.title)}" placeholder="Название" aria-label="Название начисления ${i + 1}" />
                <div class="input-wrap">
                  <input type="text" inputmode="decimal" id="x-amount-${i}" data-extra="${i}" data-prop="amount" data-kind="money" value="${esc(prettyMoney(x.amount))}" placeholder="0" aria-label="Сумма: ${esc(x.title || 'начисление ' + (i + 1))}" />
                  <span class="suffix">сум</span>
                </div>
                <button class="icon-btn" data-remove-extra="${i}" aria-label="Удалить ${esc(x.title || 'начисление')}">${icon('x')}</button>
              </div>`,
              )
              .join('')}
          </div>`
              : ''
          }
          <div class="suggest">
            ${EXTRA_PRESETS.filter((t) => !state.extras.some((x) => x.title === t))
              .map((t) => `<button class="chip" data-add-extra="${esc(t)}">${icon('plus')}${esc(t)}</button>`)
              .join('')}
            <button class="chip ghost" data-add-extra="">${icon('plus')}Другое</button>
          </div>
        </div>

        <div class="form-actions">
          <button class="btn ghost" data-action="new-month">${icon('refresh')}Следующий месяц</button>
        </div>
      </section>

      <section class="result-col" id="result" aria-live="polite" aria-label="Результат"></section>
    </div>
    <a href="#result" class="sticky-total" id="sticky-total" aria-label="Перейти к результату"></a>
  `;

  bindCalc(root);
  renderResult();
}

// ---------- расчётный листок ----------

let importNotes: string[] = [];

function uploadCard(): string {
  if (!serverUp) return '';
  if (!account)
    return `
    <div class="card upload upload-guest">
      <div class="upload-icon">${icon('receipt')}</div>
      <div class="upload-text">
        <b>Загрузите расчётный листок — посчитаем сами</b>
        <span class="muted small">Войдите, чтобы загружать листки PDF и хранить расчёты в облаке.</span>
      </div>
      <button class="btn primary small" data-go="profile">${icon('user')}Войти</button>
    </div>`;
  if (!isPro())
    return `
    <div class="card upload upload-guest">
      <div class="upload-icon">${icon('receipt')}</div>
      <div class="upload-text">
        <b>Загрузка расчётного листка ${proTag()}</b>
        <span class="muted small">PDF из 1С — месяц, часы и суммы заполнятся сами, каждая строка будет сверена.</span>
      </div>
      <button class="btn primary small" data-pro>${icon('crown')}Оформить</button>
    </div>`;
  const ps = state.payslip;
  return `
    <div class="card upload" id="upload">
      <input type="file" id="payslip-file" accept="application/pdf,.pdf" hidden />
      <label for="payslip-file" class="dropzone" id="dropzone">
        <span class="upload-icon">${icon('upload')}</span>
        <span class="upload-text">
          <b>${ps ? 'Загрузить другой листок' : 'Загрузить расчётный листок'}</b>
          <span class="muted small">PDF из 1С — месяц, часы и суммы заполнятся сами, каждая строка будет сверена</span>
        </span>
      </label>
      ${
        ps
          ? `<div class="attached">
              ${icon('receipt')}
              <span class="attached-name">${esc(ps.filename)}</span>
              <a class="chip" href="${api.payslipUrl(ps.id)}" target="_blank" rel="noopener">${icon('arrowUpRight')}PDF</a>
              <button class="chip ghost" data-action="detach">${icon('x')}Открепить</button>
            </div>`
          : ''
      }
      ${importNotes.length ? `<div class="alert warn">${icon('alert')}<ul>${importNotes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul></div>` : ''}
    </div>`;
}

function applyImport(u: UploadedPayslip) {
  const im = u.imported;
  const prev = period();
  const base = defaultPeriod(reg, im.category);
  const pos = im.positionId ? findPosition(reg, im.category, im.positionId) : undefined;
  const hrs = (n: number) => (n ? num(n) : '');
  state = {
    ...state,
    month: im.month ?? state.month,
    norm: im.norm ? String(im.norm) : state.norm,
    active: 0,
    periods: [
      {
        ...base,
        positionId: pos?.id ?? (prev.category === im.category ? prev.positionId : base.positionId),
        aircraft: prev.category === im.category && prev.positionId === pos?.id ? prev.aircraft : -1,
        statusId: prev.category === im.category ? prev.statusId : base.statusId,
        hours: hrs(im.hours),
        nightHours: hrs(im.nightHours),
        holidayHours: hrs(im.holidayHours),
        deadheadHours: hrs(im.deadheadHours),
        worked: im.worked ? num(im.worked) : '',
        salary: im.salary ? num(im.salary) : '',
        rate: im.rate ? num(im.rate) : base.rate,
      },
    ],
    extras: im.extras.map((x) => ({ title: x.title, amount: num(x.amount) })),
    payslip: { id: u.id, filename: u.filename, uploadedAt: u.createdAt, parsed: u.parsed },
  };
  if (pos && im.salary) {
    salaries[pos.id] = num(im.salary);
    saveSalaries(salaries);
  }
  // Пустые поля профиля заполняем из шапки листка.
  const pr = u.parsed;
  profile = {
    name: profile?.name || pr.name,
    email: profile?.email || account?.email || '',
    employeeId: profile?.employeeId || pr.employeeId,
    organization: profile?.organization || pr.organization,
    department: profile?.department || pr.department,
    createdAt: profile?.createdAt || new Date().toISOString(),
  };
  saveProfile(profile);
  syncProfileSoon();
  importNotes = im.notes;
  persist();
}

async function handleUpload(root: HTMLElement, file: File) {
  const zone = $('#dropzone', root);
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') return toast('Нужен PDF-файл');
  zone?.classList.add('busy');
  const title = zone?.querySelector('b');
  if (title) title.textContent = 'Распознаю листок…';
  try {
    const u = await api.uploadPayslip(file);
    applyImport(u);
    renderShell();
    const rows = currentRecon();
    const bad = rows.filter((r) => !r.ok).length;
    toast(
      rows.length
        ? bad
          ? `${monthLabel(state.month)}: расхождений ${bad}`
          : `${monthLabel(state.month)}: все ${rows.length} строк совпадают`
        : `Листок за ${monthLabel(state.month).toLowerCase()} загружен`,
    );
  } catch (e) {
    zone?.classList.remove('busy');
    if (title) title.textContent = 'Загрузить расчётный листок';
    if (proExpired(e)) return;
    toast(e instanceof ApiError ? e.message : 'Не удалось загрузить файл');
  }
}

function bindUpload(root: HTMLElement) {
  $('[data-go=profile]', root)?.addEventListener('click', () => go('profile'));
  const input = $<HTMLInputElement>('#payslip-file', root);
  const zone = $('#dropzone', root);
  if (!input || !zone) return;
  input.addEventListener('change', () => {
    const f = input.files?.[0];
    if (f) handleUpload(root, f);
  });
  zone.addEventListener('dragover', (e) => {
    e.preventDefault();
    zone.classList.add('over');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('over');
    const f = e.dataTransfer?.files?.[0];
    if (f) handleUpload(root, f);
  });
  $('[data-action=detach]', root)?.addEventListener('click', () => {
    state.payslip = null;
    importNotes = [];
    persist();
    renderCalc(root);
  });
}

/** Сверка текущего расчёта с прикреплённым листком (тот же код, что на сервере). */
function currentRecon(): ReconRow[] {
  const ps = state.payslip;
  if (!ps || ps.parsed.month !== state.month) return [];
  try {
    return reconcile(reg, state.settings, ps.parsed, toMonthInput(state));
  } catch {
    return [];
  }
}

/** Налёт из журнала рейсов — только просмотр, правка на странице «Рейсы». */
function fromLogHtml(p: PeriodForm): string {
  const t = summarizeFlights(reg, state.month, p.flights);
  const errs = t.issues.filter((i) => i.severity === 'error').length;
  const row = (label: string, min: number, ic: string) =>
    min ? `<li>${icon(ic)}<span>${label}</span><b>${formatDuration(min)}</b><span class="muted">${num(Math.round((min / 60) * 100) / 100)} ч</span></li>` : '';
  return `
    <div class="from-log">
      <p class="muted small">Из журнала: ${t.count} ${plural(t.count, 'рейс', 'рейса', 'рейсов')}${errs ? ` · <span class="danger">${errs} с ошибками</span>` : ''}</p>
      <ul class="kv-time">
        ${row('Налёт', t.flightMin, 'clock')}
        ${row('Ночные', t.nightMin, 'moon')}
        ${row('Праздничные', t.holidayMin, 'star')}
        ${row('Ночью в праздник', t.nightHolidayMin, 'moon')}
        ${row('Dead Head', t.deadheadMin, 'plane')}
        ${row('Рабочее время', t.dutyMin, 'briefcase')}
      </ul>
      <button class="btn small" data-go="flights">${icon('plane')}Открыть рейсы</button>
    </div>`;
}

function selectPosition(root: HTMLElement, category: Category, id: string) {
  const p = period();
  const prevSalary = salaryFor(findPosition(reg, p.category, p.positionId));
  if (p.category !== category) {
    const fresh = defaultPeriod(reg, category);
    Object.assign(p, { category, statusId: fresh.statusId, rate: fresh.rate });
  }
  p.positionId = id;
  const pos = findPosition(reg, category, id);
  const avail = availableAircraft(reg, pos);
  if (!avail.includes(p.aircraft)) p.aircraft = avail.length === 1 ? avail[0] : -1;
  const sal = salaryFor(pos);
  // Подставляем оклад новой должности; оклад прежней не переносим, чтобы не посчитать чужой тариф.
  if (sal.source) p.salary = sal.value;
  else if (prevSalary.source && parseMoney(prevSalary.value) === parseMoney(p.salary)) p.salary = '';
  persist();
  renderCalc(root);
}

function bindCombo(root: HTMLElement) {
  const input = $<HTMLInputElement>('#pos-input', root)!;
  const list = $<HTMLUListElement>('#pos-list', root)!;
  const toggle = $<HTMLButtonElement>('.combo-toggle', root)!;
  let options: PositionOption[] = [];
  let active = 0;
  const currentLabel = () => findPosition(reg, period().category, period().positionId)?.label ?? '';

  const draw = () => {
    if (!options.length) {
      list.innerHTML = `<li class="combo-empty">Ничего не найдено</li>`;
      return;
    }
    let lastGroup = '';
    list.innerHTML = options
      .map((o, i) => {
        const head = o.group !== lastGroup ? `<li class="combo-group" role="presentation">${esc(o.group)}</li>` : '';
        lastGroup = o.group;
        const sal = salaryFor(o.pos);
        const selected = o.pos.id === period().positionId && o.pos.category === period().category;
        return `${head}<li role="option" id="opt-${i}" class="combo-opt${i === active ? ' active' : ''}" aria-selected="${selected}" data-i="${i}">
          <span class="opt-label">${esc(o.pos.label)}${o.pos.ref ? ` <span class="ref">${esc(o.pos.ref)}</span>` : ''}</span>
          ${sal.value ? `<span class="opt-salary">${esc(sal.value)}</span>` : ''}
          ${selected ? icon('check', 'icon opt-check') : ''}
        </li>`;
      })
      .join('');
    input.setAttribute('aria-activedescendant', `opt-${active}`);
    list.querySelector('.combo-opt.active')?.scrollIntoView({ block: 'nearest' });
  };
  const open = (query: string) => {
    options = searchPositions(query, period().category);
    active = query ? 0 : Math.max(0, options.findIndex((o) => o.pos.id === period().positionId));
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    draw();
  };
  const close = () => {
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
  };
  const choose = (i: number) => {
    const o = options[i];
    if (!o) return;
    close();
    selectPosition(root, o.pos.category, o.pos.id);
  };

  input.addEventListener('focus', () => {
    document.body.classList.add('typing');
    input.select();
    open('');
  });
  input.addEventListener('input', () => open(input.value));
  input.addEventListener('keydown', (e) => {
    if (list.hidden && (e.key === 'ArrowDown' || e.key === 'Enter')) {
      e.preventDefault();
      return open(input.value);
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      active = Math.min(options.length - 1, active + 1);
      draw();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      active = Math.max(0, active - 1);
      draw();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(active);
    } else if (e.key === 'Escape') {
      close();
      input.value = currentLabel();
    }
  });
  input.addEventListener('blur', () => {
    document.body.classList.remove('typing');
    window.setTimeout(() => {
      if (!input.isConnected) return;
      close();
      input.value = currentLabel();
    }, 150);
  });
  list.addEventListener('mousedown', (e) => e.preventDefault());
  list.addEventListener('click', (e) => {
    const li = (e.target as HTMLElement).closest<HTMLElement>('[data-i]');
    if (li) choose(Number(li.dataset.i));
  });
  toggle.addEventListener('mousedown', (e) => e.preventDefault());
  toggle.addEventListener('click', () => (list.hidden ? input.focus() : close()));
}

function rememberSalary(raw: string) {
  const id = period().positionId;
  const v = parseMoney(raw);
  if (raw.trim() === '') delete salaries[id];
  else if (Number.isFinite(v) && v > 0) salaries[id] = num(v);
  saveSalaries(salaries);
  syncProfileSoon();
}

function bindCalc(root: HTMLElement) {
  bindUpload(root);
  root.querySelectorAll<HTMLButtonElement>('[data-go=flights]').forEach((b) => b.addEventListener('click', () => go('flights')));
  root.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input, select').forEach((el) => {
    if (el.id === 'pos-input') return;
    // На телефоне плавающий итог не должен закрывать поле над клавиатурой.
    el.addEventListener('focus', () => document.body.classList.add('typing'));
    el.addEventListener('blur', () => document.body.classList.remove('typing'));
  });

  root.querySelectorAll<HTMLInputElement>('input[name]').forEach((input) => {
    input.addEventListener('input', () => {
      const name = input.name;
      if (name === 'norm') state.norm = input.value;
      else {
        (period() as unknown as Record<string, string>)[name] = input.value;
        if (name === 'salary') rememberSalary(input.value);
      }
      persist();
      renderResult();
    });
    if (input.dataset.kind === 'money') {
      input.addEventListener('blur', () => {
        const v = parseMoney(input.value);
        if (input.value.trim() !== '' && Number.isFinite(v)) {
          input.value = num(v);
          (period() as unknown as Record<string, string>)[input.name] = input.value;
          persist();
        }
      });
    }
  });

  root.querySelectorAll<HTMLInputElement>('[data-extra]').forEach((input) => {
    input.addEventListener('input', () => {
      const x = state.extras[Number(input.dataset.extra)];
      if (!x) return;
      x[input.dataset.prop as 'title' | 'amount'] = input.value;
      persist();
      renderResult();
    });
    if (input.dataset.kind === 'money')
      input.addEventListener('blur', () => {
        const v = parseMoney(input.value);
        if (input.value.trim() !== '' && Number.isFinite(v)) input.value = num(v);
      });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-add-extra]').forEach((b) =>
    b.addEventListener('click', () => {
      state.extras.push({ title: b.dataset.addExtra ?? '', amount: '' });
      persist();
      renderCalc(root);
      const i = state.extras.length - 1;
      $<HTMLInputElement>(b.dataset.addExtra ? `#x-amount-${i}` : `#x-title-${i}`, root)?.focus();
    }),
  );
  root.querySelectorAll<HTMLButtonElement>('[data-remove-extra]').forEach((b) =>
    b.addEventListener('click', () => {
      state.extras.splice(Number(b.dataset.removeExtra), 1);
      persist();
      renderCalc(root);
    }),
  );

  const monthInput = $<HTMLInputElement>('#f-month', root)!;
  monthInput.addEventListener('change', () => {
    if (!monthInput.value) return;
    state.month = monthInput.value;
    if (state.payslip?.parsed.month !== state.month) state.payslip = null;
    persist();
    renderCalc(root);
  });
  root.querySelectorAll<HTMLButtonElement>('[data-month]').forEach((b) =>
    b.addEventListener('click', () => {
      state.month = shiftMonth(state.month, Number(b.dataset.month));
      if (state.payslip?.parsed.month !== state.month) state.payslip = null;
      persist();
      renderCalc(root);
    }),
  );
  root.querySelectorAll<HTMLButtonElement>('[data-norm]').forEach((b) =>
    b.addEventListener('click', () => {
      state.norm = b.dataset.norm!;
      persist();
      renderCalc(root);
    }),
  );

  bindCombo(root);

  $<HTMLSelectElement>('#f-statusId', root)!.addEventListener('change', (e) => {
    period().statusId = (e.target as HTMLSelectElement).value;
    persist();
    renderResult();
  });

  root.querySelectorAll<HTMLButtonElement>('[data-category]').forEach((b) =>
    b.addEventListener('click', () => {
      const cat = b.dataset.category as Category;
      if (period().category === cat) return;
      selectPosition(root, cat, defaultPeriod(reg, cat).positionId);
    }),
  );

  root.querySelectorAll<HTMLButtonElement>('[data-aircraft]').forEach((b) =>
    b.addEventListener('click', () => {
      period().aircraft = Number(b.dataset.aircraft);
      persist();
      renderCalc(root);
    }),
  );

  root.querySelectorAll<HTMLButtonElement>('[data-period]').forEach((b) =>
    b.addEventListener('click', () => {
      state.active = Number(b.dataset.period);
      persist();
      renderCalc(root);
    }),
  );

  $('[data-action=add-period]', root)?.addEventListener('click', () => {
    const src = period();
    if (src.worked.trim() === '') src.worked = state.norm;
    state.periods.push({
      ...src,
      hours: '',
      nightHours: '',
      holidayHours: '',
      nightHolidayHours: '',
      deadheadHours: '',
      worked: '',
      flights: [],
    });
    state.active = state.periods.length - 1;
    persist();
    renderCalc(root);
    toast('Добавлен период 2 — выберите новую должность');
  });

  $('[data-action=remove-period]', root)?.addEventListener('click', async () => {
    if (!(await ask(`Удалить период ${state.active + 1}?`, 'Удалить', true))) return;
    state.periods.splice(state.active, 1);
    state.active = 0;
    persist();
    renderCalc(root);
  });

  $('[data-action=new-month]', root)!.addEventListener('click', async () => {
    if (!(await ask('Начать следующий месяц? Часы и прочие начисления очистятся, должность и оклад останутся.', 'Начать')))
      return;
    const first = state.periods[0];
    state.periods = [
      { ...first, hours: '', nightHours: '', holidayHours: '', nightHolidayHours: '', deadheadHours: '', worked: '', flights: [] },
    ];
    state.extras = [];
    state.active = 0;
    state.norm = '';
    state.payslip = null;
    importNotes = [];
    state.month = shiftMonth(state.month, 1);
    persist();
    renderCalc(root);
  });
}

/** Шкала налёта с порогами: гарантия и 94,5 ч у пилотов, 70 и 100 ч у бортпроводников. */
function gauge(): string {
  const p = period();
  const pos = findPosition(reg, p.category, p.positionId);
  const input = toMonthInput(state).periods[state.active];
  if (!pos || !Number.isFinite(input.hours) || input.hours <= 0) return '';
  const normV = parseHours(state.norm);
  const P = normV > 0 && Number.isFinite(input.worked) ? Math.min(1, input.worked / normV) : 1;
  const H = input.hours;
  const marks: { at: number; label: string }[] = [];
  if (pos.kind === 'guaranteed') {
    const ac = state.periods[state.active].aircraft;
    marks.push({ at: (pos.guaranteed!.guaranteedHoursAc?.[ac] ?? pos.guaranteed!.guaranteedHours) * P, label: 'гарантия' });
    marks.push({ at: reg.constants.pilotThresholdHours, label: '×2' });
  } else if (pos.kind === 'normative') {
    marks.push({ at: reg.pilot.normative.normHours * P, label: 'гарантия' });
  } else if (pos.kind === 'cabin') {
    marks.push({ at: reg.constants.cabinTier1Hours, label: 'ступень' });
    marks.push({ at: reg.constants.cabinSanitaryHours, label: '×2' });
  } else return '';
  const max = Math.ceil((Math.max(H, ...marks.map((m) => m.at)) * 1.08) / 10) * 10;
  const pct = (x: number) => `${Math.min(100, (x / max) * 100).toFixed(2)}%`;
  return `
    <div class="card gauge" role="img" aria-label="Налёт ${fmtHours(H)} ч; пороги: ${marks.map((m) => `${m.label} ${fmtHours(m.at)} ч`).join(', ')}">
      <div class="gauge-top"><span>${icon('plane')}Налёт за месяц</span><b>${fmtHours(H)} ч</b></div>
      <div class="gauge-track">
        <div class="gauge-fill" style="width:${pct(H)}"></div>
        ${marks
          .map(
            (m) => `<div class="gauge-mark${H >= m.at ? ' passed' : ''}" style="left:${pct(m.at)}">
              <span class="gauge-label">${esc(m.label)} <b>${fmtHours(m.at)}</b></span></div>`,
          )
          .join('')}
      </div>
    </div>`;
}

/** Ночные и все лётные часы месяца — для горизонта «Синего часа». */
function nightSplit(): { night: number; total: number } {
  let night = 0;
  let total = 0;
  const input = toMonthInput(state).periods;
  state.periods.forEach((pf, i) => {
    if (pf.flights.length) {
      const t = summarizeFlights(reg, state.month, pf.flights);
      total += t.flightMin / 60;
      night += t.nightMin / 60;
      return;
    }
    const p = input[i];
    if (Number.isFinite(p.hours) && p.hours > 0) total += p.hours;
    if (Number.isFinite(p.nightHours) && p.nightHours > 0) night += p.nightHours;
  });
  return { night: Math.min(night, total), total };
}

/** Подписи и линия горизонта: тёмная, пока идут ночные часы, светлеет там, где они кончаются. */
function horizonHtml(): string {
  const { night, total } = nightSplit();
  if (!(total > 0)) return `<div class="horizon" aria-hidden="true"></div>`;
  const share = Math.round((night / total) * 100);
  const hm = (h: number) => formatDuration(Math.round(h * 60));
  return `
    <div class="sky-legend">
      <span class="tag-sky">ночь <b>${hm(night)}</b> из ${hm(total)} — ${share}&nbsp;%</span>
      <span class="tag-sky day">день <b>${hm(total - night)}</b></span>
    </div>
    <div class="horizon" aria-hidden="true"></div>`;
}

/** Стиль неба: точка рассвета = доля ночных часов. */
function skyAttrs(): string {
  const { night, total } = nightSplit();
  return total > 0 ? `class="sky" style="--dawn-x:${((night / total) * 100).toFixed(1)}%"` : 'class="sky no-dawn"';
}

/** Крупная сумма: копейки мельче, чтобы длинное число влезало в строку. */
function skySum(v: number): string {
  const [int, frac] = money(v).split(',');
  return `<span>${int}${frac ? `<span class="kop">,${frac}</span>` : ''}</span><small>сум</small>`;
}

/** Небо месяца: переключатель, сумма к выплате, сроки, горизонт. */
function skyMonth(navAttr: string): string {
  const result = calculateMonth(reg, state.settings, toMonthInput(state));
  const ok = !result.errors.length && state.norm.trim() !== '' && result.net > 0;
  const schedule = paymentSchedule(reg, state.month);
  const short = (d: Date) => d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
  const attrs = skyAttrs().replace('class="', 'class="sky-month ');
  return `
    <div ${attrs}>
      <div class="sky-nav">
        <button class="icon-btn" ${navAttr}="-1" aria-label="Предыдущий месяц">${icon('chevron', 'icon rot90')}</button>
        <b>${esc(monthLabel(state.month))}</b>
        <button class="icon-btn" ${navAttr}="1" aria-label="Следующий месяц">${icon('chevron', 'icon rot-90')}</button>
      </div>
      <div class="sky-lbl"><span>К выплате ${esc(monthFor(state.month))}</span></div>
      <div class="sky-sum${ok ? '' : ' is-empty'}">${ok ? skySum(result.net) : '—'}</div>
      <div class="sky-dates">${
        ok && schedule
          ? `оклад <b>до ${esc(short(schedule.salary))}</b> · сдельная <b>до ${esc(short(schedule.piece))}</b>`
          : state.norm.trim() === ''
            ? 'укажите норму месяца в расчёте — появится сумма'
            : nightSplit().total > 0
              ? 'выберите должность и тип ВС в расчёте — появится сумма'
              : 'добавьте рейсы — сумма посчитается сама'
      }</div>
      ${horizonHtml()}
    </div>`;
}

function markInvalidFields() {
  document.querySelectorAll<HTMLInputElement>('input[data-kind]').forEach((el) => {
    const v = el.dataset.kind === 'money' ? parseMoney(el.value) : parseHours(el.value);
    const bad = !Number.isFinite(v);
    el.classList.toggle('invalid', bad);
    el.setAttribute('aria-invalid', String(bad));
  });
}

function lineIcon(title: string): string {
  if (/Dead Head/.test(title)) return 'plane';
  if (/Ночн/.test(title)) return 'moon';
  if (/Праздн/.test(title)) return 'star';
  if (/оклад/i.test(title)) return 'briefcase';
  return 'clock';
}

function renderResult() {
  const root = $('#result');
  const sticky = $('#sticky-total');
  if (!root) return;
  markInvalidFields();
  const result = calculateMonth(reg, state.settings, toMonthInput(state));
  lastResult = result;
  const multi = result.periods.length > 1;
  const schedule = paymentSchedule(reg, state.month);

  // Незаполненная форма — это не ошибка: показываем, что осталось ввести.
  const missing: string[] = [];
  if (state.norm.trim() === '') missing.push('норму месяца');
  state.periods.forEach((p, i) => {
    const pos = findPosition(reg, p.category, p.positionId);
    if (pos?.needsAircraft && p.aircraft < 0) missing.push(multi ? `тип ВС (период ${i + 1})` : 'тип ВС');
  });
  if (missing.length) result.errors = result.errors.filter((e) => !/Норма рабочего|Выберите тип ВС/.test(e));
  const incomplete = !result.errors.length && missing.length > 0;
  const ok = !result.errors.length && !missing.length;
  if (!ok) lastResult = null;

  if (sticky) {
    sticky.innerHTML = ok
      ? `<span>К выплате</span><strong>${money(result.net)} <small>сум</small></strong>`
      : incomplete
        ? `<span>Укажите ${esc(missing.join(', '))}</span>${icon('chevron')}`
        : `${icon('alert')}<span>Проверьте данные</span>`;
    sticky.classList.toggle('error', !ok && !incomplete);
  }

  const extraLines = ok
    ? state.extras
        .map((x) => ({ title: x.title.trim() || 'Прочее начисление', amount: parseMoney(x.amount) }))
        .filter((x) => Number.isFinite(x.amount) && x.amount > 0)
    : [];

  const lineRows = result.periods
    .map((pr, i) => {
      const head = multi
        ? `<li class="period-head">Период ${i + 1} · ${esc(findPosition(reg, state.periods[i].category, state.periods[i].positionId)?.label ?? '')}</li>`
        : '';
      return (
        head +
        pr.lines
          .map(
            (l) => `
          <li class="line ${l.part}">
            <span class="line-icon">${icon(lineIcon(l.title))}</span>
            <div class="line-main">
              <div class="line-title">${esc(l.title)}</div>
            </div>
            <div class="line-amount">${l.part === 'info' ? '—' : money(l.amount)}</div>
          </li>`,
          )
          .join('')
      );
    })
    .join('');
  const extraRows = extraLines
    .map(
      (x) => `
      <li class="line extra">
        <span class="line-icon">${icon('sparkle')}</span>
        <div class="line-main"><div class="line-title">${esc(x.title)}</div></div>
        <div class="line-amount">${money(x.amount)}</div>
      </li>`,
    )
    .join('');

  const recon = ok ? currentRecon() : [];
  const reconBad = recon.filter((r) => !r.ok).length;
  const ps = state.payslip;
  const reconCard =
    ps && ok
      ? ps.parsed.month !== state.month
        ? `<div class="alert warn">${icon('alert')}<div>Прикреплён листок за ${esc(monthLabel(ps.parsed.month ?? ''))}, а расчёт — ${esc(monthFor(state.month))}.</div></div>`
        : `
    <div class="card recon">
      <div class="card-head">${icon('receipt')}<h2>Сверка с расчётным листком</h2><span class="muted small head-note">${esc(ps.filename)}</span></div>
      <div class="recon-summary ${reconBad ? 'bad' : 'good'}">${icon(reconBad ? 'alert' : 'check')}<span>${
        reconBad
          ? `Расхождений: ${reconBad} из ${recon.length}. Проверьте отмеченные строки.`
          : `Все ${recon.length} строк совпадают — начисление верное.`
      }</span></div>
      <ul class="recon-list">
        ${recon
          .map(
            (r) => `
          <li class="${r.ok ? 'ok' : 'bad'}">
            <span class="recon-label">${esc(r.label)}</span>
            <span class="recon-vals"><span class="muted small">листок</span> ${money(r.slip)}<br /><span class="muted small">расчёт</span> ${money(r.calc)}</span>
            <span class="recon-status">${icon(r.ok ? 'check' : 'alert')}${r.ok ? '' : `${r.diff > 0 ? '+' : '−'}${money(Math.abs(r.diff))}`}</span>
          </li>`,
          )
          .join('')}
      </ul>
    </div>`
      : '';

  const parts = [
    { key: 'piece', label: 'Сдельная', value: result.piece },
    { key: 'time', label: 'Оклад', value: result.time },
    { key: 'extra', label: 'Прочее', value: result.extras },
  ].filter((x) => x.value > 0);
  const pctOf = (v: number) => num((v / result.total) * 100, 0);
  const split =
    ok && result.total > 0 && parts.length > 1
      ? `
      <div class="card split">
        <div class="split-bar" role="img" aria-label="${parts.map((x) => `${x.label} ${pctOf(x.value)} %`).join(', ')}">
          ${parts
            .map(
              (x) =>
                `<span class="seg-${x.key}" style="flex-grow:${x.value}" title="${x.label}: ${money(x.value)} сум · ${pctOf(x.value)} %"></span>`,
            )
            .join('')}
        </div>
        <ul class="split-legend">
          ${parts
            .map(
              (x) =>
                `<li><i class="dot seg-${x.key}"></i><span>${x.label}</span><b>${money(x.value)}</b><span class="muted">${pctOf(x.value)} %</span></li>`,
            )
            .join('')}
        </ul>
      </div>`
      : '';

  root.innerHTML = `
    <div ${skyAttrs().replace('class="', `class="hero${ok ? '' : ' hero-empty'} `)}>
      <div class="hero-label">${icon('wallet')}К выплате ${esc(monthFor(state.month))}</div>
      <div class="hero-value">${ok ? `${money(result.net)}<span class="cur">сум</span>` : '—'}</div>
      <dl class="hero-rows">
        <div><dt>Начислено</dt><dd>${ok ? money(result.total) : '—'}</dd></div>
        <div><dt>НДФЛ ${num(reg.constants.incomeTaxRate * 100)} %</dt><dd>${ok ? `−${money(result.tax)}` : '—'}</dd></div>
      </dl>
      ${
        ok && recon.length
          ? `<div class="hero-check ${reconBad ? 'bad' : 'good'}">${icon(reconBad ? 'alert' : 'check')}${
              reconBad ? `Расхождения с листком: ${reconBad}` : 'Совпадает с расчётным листком'
            }</div>`
          : ''
      }
      ${horizonHtml()}
    </div>

    ${incomplete ? `<div class="alert info">${icon('info')}<div>Чтобы посчитать, укажите ${esc(missing.join(', '))}.</div></div>` : ''}
    ${
      result.errors.length
        ? `<div class="alert error">${icon('alert')}<div><b>Исправьте данные</b><ul>${result.errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div></div>`
        : ''
    }
    ${
      result.warnings.length && ok
        ? `<div class="alert warn">${icon('alert')}<ul>${result.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>`
        : ''
    }

    ${split}
    ${ok ? gauge() : ''}

    ${
      ok && (lineRows || extraRows)
        ? `
    <div class="card lines-card">
      <div class="card-head">${icon('receipt')}<h2>Расчёт по строкам</h2></div>
      <ul class="lines">${lineRows}${extraRows}</ul>
      <dl class="totals">
        <div><dt>Сдельная часть</dt><dd>${money(result.piece)}</dd></div>
        <div><dt>Повременная часть</dt><dd>${money(result.time)}</dd></div>
        ${result.extras ? `<div><dt>Прочие начисления</dt><dd>${money(result.extras)}</dd></div>` : ''}
        <div class="grand"><dt>Начислено</dt><dd>${money(result.total)}</dd></div>
        <div><dt>НДФЛ, вкл. ИНПС</dt><dd>−${money(result.tax)}</dd></div>
        <div class="grand net"><dt>К выплате</dt><dd>${money(result.net)}</dd></div>
      </dl>
    </div>`
        : ''
    }

    ${reconCard}


    ${
      schedule
        ? `
    <div class="card paydates">
      <div class="card-head">${icon('calendar')}<h2>Сроки выплат</h2></div>
      <div class="paydate"><span>Оклад</span><b>до ${esc(formatDate(schedule.salary))}</b></div>
      <div class="paydate"><span>Сдельная часть</span><b>до ${esc(formatDate(schedule.piece))}</b></div>
    </div>`
        : ''
    }

    <p class="disclaimer">${icon('info')}<span>Справочный расчёт по введённым данным — не официальный документ. Размер оплаты определяет работодатель.
      <button class="link" data-view="legal">Условия</button></span></p>

    <div class="result-actions">
      <button class="btn primary" data-action="save-history" ${ok ? '' : 'disabled'}>${icon('save')}Сохранить ${esc(monthLabel(state.month, true))}</button>
      <button class="btn" data-action="copy" ${ok ? '' : 'disabled'}>${icon('copy')}Копировать</button>
      ${
        serverUp && !isPro()
          ? `<button class="btn" data-pro title="PDF-отчёт — в CrewPay Pro">${icon('lock')}PDF</button>`
          : serverUp || CAN_PRINT
            ? `<button class="btn" data-action="pdf" ${ok ? '' : 'disabled'}>${icon('download')}PDF</button>`
            : ''
      }
    </div>
    <div class="print-only print-meta">
      ${esc(monthLabel(state.month))} · ${esc(profile?.name ?? '')} · ${esc(result.periods.map((_, i) => describePeriod(i)).join('; '))} · CrewPay
    </div>
  `;

  const hv = $('.hero-value', root);
  if (hv && ok) animateNet(hv, result.net);
  else if (!ok) shownNet = null;
  $('[data-action=save-history]', root)?.addEventListener('click', saveToHistory);
  $<HTMLButtonElement>('[data-action=pdf]', root)?.addEventListener('click', (e) => downloadReport(e.currentTarget as HTMLButtonElement));
  $('[data-action=copy]', root)?.addEventListener('click', () => copySummary(result, extraLines));
}

/** Красивый PDF строит сервер; без сервера — печать страницы. */
async function downloadReport(btn: HTMLButtonElement) {
  if (!serverUp) return window.print();
  const label = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `${icon('refresh', 'icon spin')}PDF`;
  try {
    const blob = await api.report({
      month: state.month,
      state: { norm: state.norm, periods: state.periods, extras: state.extras, settings: state.settings },
      payslipId: account ? (state.payslip?.id ?? null) : null,
      profile: profile
        ? { name: profile.name, employeeId: profile.employeeId, organization: profile.organization, department: profile.department }
        : undefined,
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `CrewPay-${state.month}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    toast('PDF готов');
  } catch (e) {
    if (proExpired(e)) return;
    toast(e instanceof ApiError ? e.message : 'Не удалось сформировать PDF');
  } finally {
    btn.disabled = false;
    btn.innerHTML = label;
  }
}

function copySummary(result: MonthResult, extras: { title: string; amount: number }[]) {
  const rows = [
    `CrewPay — ${monthLabel(state.month)}`,
    ...(profile?.name ? [profile.name] : []),
    state.periods.map((_, i) => describePeriod(i)).join(' → '),
    '',
    ...result.periods.flatMap((pr) => pr.lines.filter((l) => l.part !== 'info').map((l) => `${l.title}: ${money(l.amount)}`)),
    ...extras.map((x) => `${x.title}: ${money(x.amount)}`),
    '',
    `Начислено: ${money(result.total)} сум`,
    `НДФЛ: −${money(result.tax)} сум`,
    `К выплате: ${money(result.net)} сум`,
  ];
  const text = rows.join('\n').replace(/ /g, ' ');
  try {
    navigator.clipboard
      .writeText(text)
      .then(() => toast('Расчёт скопирован'))
      .catch(() => toast('Не удалось скопировать'));
  } catch {
    toast('Не удалось скопировать');
  }
}

function describePeriod(i: number): string {
  const p = state.periods[i];
  const pos = findPosition(reg, p.category, p.positionId);
  const ac = pos?.needsAircraft && p.aircraft >= 0 ? `, ${reg.aircraft[p.aircraft]}` : '';
  const st = statusesFor(reg, p.category).find((s) => s.id === p.statusId);
  return `${pos?.label ?? ''}${ac}${st && st.factor !== 1 ? `, ${st.label}` : ''}`;
}

async function saveToHistory() {
  if (!lastResult) return;
  const entry: HistoryEntry = {
    month: state.month,
    savedAt: new Date().toISOString(),
    total: lastResult.total,
    net: lastResult.net,
    piece: lastResult.piece,
    time: lastResult.time,
    extras: lastResult.extras,
    label: state.periods.map((_, i) => describePeriod(i)).join(' → '),
    state: structuredClone({ norm: state.norm, periods: state.periods, extras: state.extras, settings: state.settings }),
  };
  if (history.some((h) => h.month === entry.month)) {
    if (!(await ask(`${monthLabel(entry.month)} уже есть в истории. Заменить?`, 'Заменить'))) return;
  }
  entry.payslipId = state.payslip?.id ?? null;
  if (account) {
    try {
      // Итоги пересчитывает сервер — в истории хранятся проверенные суммы.
      const r = await api.saveMonth(entry.month, entry.state, entry.payslipId ?? null);
      Object.assign(entry, { total: r.totals.total, net: r.totals.net, piece: r.totals.piece, time: r.totals.time, extras: r.totals.extras });
    } catch (e) {
      return toast(e instanceof ApiError ? e.message : 'Не удалось сохранить в аккаунт');
    }
  }
  history = [entry, ...history.filter((h) => h.month !== entry.month)].sort((a, b) => b.month.localeCompare(a.month));
  saveHistory(history);
  toast(account ? `Сохранено в аккаунте: ${monthLabel(entry.month)}` : `Сохранено: ${monthLabel(entry.month)}`);
}

// ---------- рейсы ----------

const newId = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

/** Время без двоеточия: «600» → «6:00», «1302» → «13:02», «6.30» → «6:30». */
function autoColon(v: string): string {
  const t = v.trim();
  if (/^\d{3,4}$/.test(t)) return `${Number(t.slice(0, -2))}:${t.slice(-2)}`;
  return t.replace(/^(\d{1,3})[.,](\d{2})$/, '$1:$2');
}

const reverseRoute = (r: string) => normalizeRoute(r).split('-').reverse().join('-');

/** Последний рейс по каждому маршруту — из журнала и истории: время подставляется само. */
function routeMemory(): Map<string, FlightForm> {
  const all = [
    ...history.flatMap((h) => h.state.periods.flatMap((p) => p.flights ?? [])),
    ...state.periods.flatMap((p) => p.flights),
  ].sort((a, b) => a.date.localeCompare(b.date));
  const mem = new Map<string, FlightForm>();
  for (const f of all) {
    const r = normalizeRoute(f.route);
    if (validRoute(r) && f.block.trim()) mem.set(r, f);
  }
  return mem;
}

/** Часы периода берутся из журнала рейсов. */
function syncFlightsToPeriod(p: PeriodForm) {
  syncPeriodFlights(reg, state.month, p);
}

function monthBounds(ym: string) {
  const [y, m] = ym.split('-').map(Number);
  const last = new Date(y, m, 0).getDate();
  return { min: `${ym}-01`, max: `${ym}-${String(last).padStart(2, '0')}` };
}

function defaultFlightDate(p: PeriodForm): string {
  const last = [...p.flights].reverse().find((f) => f.date.startsWith(state.month));
  if (last) return last.date;
  const today = new Date();
  const t = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  return t.startsWith(state.month) ? t : `${state.month}-01`;
}

/** Мини-горизонт рейса: доля ночных часов в полётном. */
function miniHorizon(f: FlightForm): string {
  const b = parseDuration(f.block);
  if (!(b > 0)) return '';
  if (f.dh) return '<span class="mini-horizon dh" aria-hidden="true"></span>';
  const n = Math.max(0, Math.min(1, (parseDuration(f.night) || 0) / b));
  return `<span class="mini-horizon" style="--n:${(n * 100).toFixed(1)}%" aria-hidden="true"></span>`;
}

function flightRow(f: FlightForm, issues: { field: string; message: string; severity: string }[]): string {
  const { min, max } = monthBounds(state.month);
  const holiday = !f.dh && isPublicHoliday(reg, f.date);
  const bad = (field: string) => (issues.some((i) => i.field === field && i.severity === 'error') ? ' invalid' : '');
  const time = (field: 'block' | 'night' | 'duty', label: string, ic: string) => `
    <label class="fl-time">
      <span>${icon(ic)}${label}</span>
      <input type="text" inputmode="numeric" autocomplete="off" data-f="${field}" value="${esc(f[field])}" placeholder="0:00" class="${bad(field).trim()}" aria-label="${label}" />
    </label>`;
  return `
    <li class="flight${f.dh ? ' is-dh' : ''}${holiday ? ' is-holiday' : ''}" data-id="${esc(f.id)}">
      <div class="fl-top">
        <input type="date" data-f="date" value="${esc(f.date)}" min="${min}" max="${max}" class="fl-date${bad('date')}" aria-label="Дата вылета" />
        <input type="text" data-f="route" value="${esc(f.route)}" list="known-routes" placeholder="TAS-DXB" autocapitalize="characters" autocomplete="off" spellcheck="false" class="fl-route${bad('route')}" aria-label="Маршрут" />
        <button type="button" class="chip dh${f.dh ? ' active' : ''}" data-act="dh" aria-pressed="${f.dh}" title="Перелёт пассажиром (Dead Head)">DH</button>
      </div>
      <div class="fl-times">
        ${time('block', 'Полётное', 'clock')}
        ${time('night', 'Ночные', 'moon')}
        ${time('duty', 'Рабочее', 'briefcase')}
      </div>
      <div class="fl-foot">
        ${holiday ? `<span class="tag holiday">${icon('star')}праздник — двойная оплата</span>` : ''}
        ${f.dh ? `<span class="tag">${icon('plane')}Dead Head · ${num(reg.constants.deadheadMultiplier * 100)} %</span>` : ''}
        ${miniHorizon(f)}
        <span class="fl-issues">${issues.map((i) => `<span class="${i.severity}">${esc(i.message)}</span>`).join('')}</span>
        <span class="fl-actions">
          <button type="button" class="icon-btn small" data-act="reverse" title="Обратный рейс" aria-label="Добавить обратный рейс">${icon('refresh')}</button>
          <button type="button" class="icon-btn small" data-act="delete" title="Удалить" aria-label="Удалить рейс">${icon('trash')}</button>
        </span>
      </div>
    </li>`;
}

function flightTotalsHtml(): string {
  const p = period();
  const t = summarizeFlights(reg, state.month, p.flights);
  const tile = (label: string, min: number, ic: string, accent = '') => `
    <div class="ft-tile${accent}">
      <span class="ft-label">${icon(ic)}${label}</span>
      <b>${formatDuration(min)}</b>
      <span class="muted small">${num(Math.round((min / 60) * 100) / 100)} ч</span>
    </div>`;
  return `
    ${tile('Налёт', t.flightMin, 'plane', ' main')}
    ${tile('Ночные', t.nightMin, 'moon')}
    ${tile('Праздники', t.holidayMin, 'star')}
    ${tile('DH', t.deadheadMin, 'plane')}
    ${tile('Рабочее', t.dutyMin, 'briefcase')}
    <div class="ft-tile">
      <span class="ft-label">${icon('calendar')}Рейсов</span>
      <b>${t.count}</b>
      <span class="muted small">${new Set(p.flights.filter((f) => f.route.trim()).map((f) => f.date)).size} дн.</span>
    </div>`;
}

// ---------- форма «Новый рейс» ----------

interface FlightDraft {
  date: string;
  from: string;
  to: string;
  block: string;
  night: string;
  duty: string;
  dh: boolean;
}

let draft: FlightDraft | null = null;
let draftHint = '';
let draftFocus: string | null = null;

function freshDraft(): FlightDraft {
  return { date: defaultFlightDate(period()), from: '', to: '', block: '', night: '', duty: '', dh: false };
}

/** Набрано в русской раскладке: «ЕФЫ» → «TAS». */
const RU_TO_EN: Record<string, string> = Object.fromEntries(
  [...'ЙЦУКЕНГШЩЗФЫВАПРОЛДЯЧСМИТЬ'].map((ch, i) => [ch, 'QWERTYUIOPASDFGHJKLZXCVBNM'[i]]),
);
function iata(v: string): string {
  return [...v.toUpperCase()]
    .map((ch) => RU_TO_EN[ch] ?? ch)
    .filter((ch) => /[A-Z]/.test(ch))
    .join('')
    .slice(0, 3);
}

function newFlightForm(): string {
  if (!draft || !draft.date.startsWith(state.month)) draft = { ...freshDraft(), from: draft?.from ?? '' };
  const d = draft;
  // В Telegram аэропорт выбирается из списка, а не набирается.
  const picker = telegramApp() ? 'readonly data-picker' : '';
  if (picker && !d.from) d.from = lastArrival() ?? 'TAS';
  const { min, max } = monthBounds(state.month);
  const airports = [...new Set([...routeMemory().keys()].flatMap((r) => r.split('-')).concat(myAirports, CENTRUM_AIRPORTS.map((a) => a.code)))].sort();
  const timeField = (id: 'block' | 'night' | 'duty', label: string, ic: string, ph: string) => `
    <div class="nf-field nf-time" data-swipe="${id}">
      <label class="nf-label" for="nf-${id}">${icon(ic)}${label}</label>
      <div class="nf-stepper">
        <button type="button" class="nf-step" data-step="-5" data-for="${id}" aria-label="${label}: минус 5 минут">−</button>
        <input id="nf-${id}" type="text" inputmode="numeric" autocomplete="off" value="${esc(d[id])}" placeholder="${ph}" data-nf="${id}" />
        <button type="button" class="nf-step" data-step="5" data-for="${id}" aria-label="${label}: плюс 5 минут">+</button>
      </div>
    </div>`;
  // Быстрый выбор: дни и недавние маршруты — одно нажатие вместо набора.
  const todayIso = localIso(new Date());
  const yesterdayIso = localIso(new Date(Date.now() - 864e5));
  const dayChips = [
    ['Сегодня', todayIso],
    ['Вчера', yesterdayIso],
  ].filter(([, iso]) => iso >= min && iso <= max);
  const recent = [...routeMemory().values()].reverse().slice(0, 8);
  const pairs = routePairs();
  return `
    <form class="card new-flight" id="nf-form" autocomplete="off" novalidate>
      <div class="card-head">${icon('plus')}<h2>Новый рейс</h2><button type="button" class="btn small ghost nf-roster" data-roster title="Рейсы со скриншотов расписания Meridian Crew">${icon('upload')}Ростер</button></div>
      ${pendingBanner()}
      ${
        recent.length || dayChips.length
          ? `<div class="nf-quick">
        ${
          pairs.length
            ? `<div class="chip-row pair-routes" role="group" aria-label="Туда-обратно одним нажатием">${pairs
                .map(
                  ([a, b]) =>
                    `<button type="button" class="chip pair" data-pair="${esc(a.route)}|${esc(b.route)}" title="Добавить оба рейса"><b>${esc(a.route.replace('-', ' ⇄ '))}</b><small>туда-обратно · ${formatDuration(parseDuration(a.block) + parseDuration(b.block))}</small></button>`,
                )
                .join('')}</div>`
            : ''
        }
        ${dayChips.length ? `<div class="chip-row" role="group" aria-label="День">${dayChips.map(([t, iso]) => `<button type="button" class="chip day-chip${d.date === iso ? ' active' : ''}" data-day="${iso}">${icon('calendar')}${t}</button>`).join('')}</div>` : ''}
        ${
          recent.length
            ? `<div class="chip-row recent-routes" role="group" aria-label="Недавние маршруты">${recent
                .map(
                  (f) =>
                    `<button type="button" class="chip qr${d.from && `${d.from}-${d.to}` === f.route ? ' active' : ''}" data-qr="${esc(f.route)}"><b>${esc(f.route)}</b><small>${esc(f.block)}${f.night && parseDuration(f.night) > 0 ? ` · ночь ${esc(f.night)}` : ''}</small></button>`,
                )
                .join('')}</div>`
            : ''
        }
      </div>`
          : ''
      }
      <div class="nf-grid">
        <label class="nf-field nf-date" for="nf-date">
          <span class="nf-label">${icon('calendar')}Дата вылета</span>
          <input id="nf-date" type="date" value="${esc(d.date)}" min="${min}" max="${max}" data-nf="date" />
        </label>
        <div class="nf-route">
          <label class="nf-field" for="nf-from">
            <span class="nf-label">${icon('plane')}Откуда</span>
            <input id="nf-from" class="iata" type="text" maxlength="3" autocapitalize="characters" spellcheck="false" list="known-airports" value="${esc(d.from)}" placeholder="TAS" data-nf="from" ${picker} />
            ${picker ? `<span class="iata-city">${esc(cityOf(d.from) || 'выбрать')}</span>` : ''}
          </label>
          <button type="button" class="nf-swap" id="nf-swap" title="Поменять местами" aria-label="Поменять аэропорты местами">⇄</button>
          <label class="nf-field" for="nf-to">
            <span class="nf-label">${icon('plane')}Куда</span>
            <input id="nf-to" class="iata" type="text" maxlength="3" autocapitalize="characters" spellcheck="false" list="known-airports" value="${esc(d.to)}" placeholder="DXB" data-nf="to" ${picker} />
            ${picker ? `<span class="iata-city">${esc(cityOf(d.to) || 'выбрать')}</span>` : ''}
          </label>
        </div>
        <div class="nf-times">
          ${timeField('block', 'Полётное', 'clock', '6:00')}
          ${timeField('night', 'Ночные', 'moon', '0:00')}
          ${timeField('duty', 'Рабочее', 'briefcase', '0:00')}
        </div>
      </div>
      <datalist id="known-airports">${airports.map((a) => `<option value="${a}">${esc(cityOf(a))}</option>`).join('')}</datalist>
      ${draftHint ? `<p class="nf-note">${icon('sparkle')}${esc(draftHint)}</p>` : ''}
      <p class="nf-error" id="nf-error" role="alert" hidden></p>
      <div class="nf-actions">
        <label class="switch">
          <input type="checkbox" id="nf-dh" ${d.dh ? 'checked' : ''} />
          <span class="switch-track" aria-hidden="true"></span>
          <span>Перелёт пассажиром <b>DH</b></span>
        </label>
        <button class="btn primary" type="submit">${icon('plus')}Добавить рейс</button>
      </div>
      <details class="paste">
        <summary>${icon('copy')}Вставить списком</summary>
        <textarea id="paste-input" rows="4" spellcheck="false" placeholder="05.08 TAS-DXB 6:00 3:02 9:42&#10;06.08 DXB-TAS 3:04 0:00 5:10&#10;10.08 DH IST-TAS 5:05"></textarea>
        <div class="paste-row">
          <button type="button" class="btn small" id="paste-add">${icon('plus')}Добавить все</button>
        </div>
      </details>
    </form>`;
}

function bindNewFlight(root: HTMLElement) {
  const form = $<HTMLFormElement>('#nf-form', root);
  if (!form || !draft) return;
  const d = draft;
  const el = (id: string) => $<HTMLInputElement>(`#nf-${id}`, root)!;
  const err = $('#nf-error', root)!;
  const fail = (msg: string, focusId: string) => {
    err.textContent = msg;
    err.hidden = false;
    el(focusId).classList.add('invalid');
    el(focusId).focus();
    haptic.error();
  };

  // Время маршрута из прошлых рейсов — если поля ещё пустые.
  const suggest = () => {
    if (d.from.length !== 3 || d.to.length !== 3 || d.block) return;
    const known = routeMemory().get(`${d.from}-${d.to}`);
    if (!known) return;
    d.block = known.block;
    d.night = known.night;
    d.duty = known.duty;
    for (const k of ['block', 'night', 'duty'] as const) el(k).value = d[k];
    toast(`Время ${d.from}-${d.to} — из прошлого рейса`);
  };

  form.querySelectorAll<HTMLInputElement>('[data-nf]').forEach((inp) => {
    const key = inp.dataset.nf as keyof FlightDraft;
    inp.addEventListener('focus', () => document.body.classList.add('typing'));
    inp.addEventListener('input', () => {
      inp.classList.remove('invalid');
      err.hidden = true;
      if (key === 'from' || key === 'to') {
        const v = iata(inp.value);
        if (v !== inp.value) inp.value = v;
        d[key] = v;
        // Три буквы — сразу к следующему полю.
        if (v.length === 3) {
          if (key === 'to') suggest();
          el(key === 'from' ? 'to' : 'block').focus();
        }
        syncTelegramChrome();
      } else if (key === 'date') d.date = inp.value;
      else if (key !== 'dh') {
        d[key] = inp.value;
        // «6:00» / «0600» набрано полностью — дальше.
        if (/^\d{1,2}:\d{2}$/.test(inp.value) || /^\d{4}$/.test(inp.value)) {
          inp.value = autoColon(inp.value);
          d[key] = inp.value;
          const next = key === 'block' ? 'night' : key === 'night' ? 'duty' : null;
          if (next) el(next).focus();
        }
      }
    });
    inp.addEventListener('blur', () => {
      document.body.classList.remove('typing');
      if (key === 'block' || key === 'night' || key === 'duty') {
        inp.value = autoColon(inp.value);
        d[key] = inp.value;
      }
      if (key === 'to') suggest();
    });
  });
  el('dh').addEventListener('change', () => (d.dh = el('dh').checked));
  form.querySelectorAll<HTMLInputElement>('input[data-picker]').forEach((inp) =>
    inp.closest('.nf-field')!.addEventListener('click', () => {
      const key = inp.dataset.nf as 'from' | 'to';
      openAirportPicker(key === 'from' ? 'Откуда' : 'Куда', d[key], key === 'from' ? d.to : d.from, (code) => {
        d[key] = code;
        inp.value = code;
        const city = inp.parentElement?.querySelector('.iata-city');
        if (city) city.textContent = cityOf(code) || code;
        // Время этого маршрута из прошлых рейсов; если такого не было — оставляем введённое.
        if (d.from.length === 3 && d.to.length === 3 && routeMemory().has(`${d.from}-${d.to}`)) {
          d.block = '';
          suggest();
        }
        syncTelegramChrome();
      });
    }),
  );

  // День одним нажатием.
  form.querySelectorAll<HTMLButtonElement>('[data-day]').forEach((b) =>
    b.addEventListener('click', () => {
      d.date = b.dataset.day!;
      el('date').value = d.date;
      form.querySelectorAll('[data-day]').forEach((x) => x.classList.toggle('active', x === b));
      haptic.tick();
    }),
  );
  // Недавний маршрут: подставляем аэропорты и время прошлого такого же рейса.
  form.querySelectorAll<HTMLButtonElement>('[data-qr]').forEach((b) =>
    b.addEventListener('click', () => {
      const known = routeMemory().get(b.dataset.qr!);
      if (!known) return;
      [d.from, d.to] = known.route.split('-');
      d.block = known.block;
      d.night = known.night;
      d.duty = known.duty;
      d.dh = known.dh;
      for (const k of ['from', 'to', 'block', 'night', 'duty'] as const) el(k).value = d[k];
      el('dh').checked = d.dh;
      form.querySelectorAll('[data-qr]').forEach((x) => x.classList.toggle('active', x === b));
      err.hidden = true;
      haptic.tick();
      syncTelegramChrome();
    }),
  );
  $('[data-roster]', root)?.addEventListener('click', () => pickRoster(root));
  $('[data-pending-add]', root)?.addEventListener('click', () => {
    const items = pendingRoster.filter((f) => f.date.startsWith(state.month));
    pendingRoster = pendingRoster.filter((f) => !f.date.startsWith(state.month));
    addRosterFlights(root, items);
  });
  // Туда-обратно: оба рейса одним нажатием, время — из прошлых таких же рейсов.
  form.querySelectorAll<HTMLButtonElement>('[data-pair]').forEach((b) =>
    b.addEventListener('click', () => {
      const mem = routeMemory();
      const legs = b.dataset.pair!.split('|').map((r) => mem.get(r)).filter((f): f is FlightForm => !!f);
      if (legs.length !== 2) return;
      const date = el('date').value || d.date;
      draftHint = '';
      draft = { ...freshDraft(), date, from: normalizeRoute(legs[1].route).split('-')[1] };
      addFlightsUndoable(
        root,
        legs.map((f) => ({ date, route: f.route, block: f.block, night: f.night, duty: f.duty, dh: f.dh })),
        `Добавлены ${legs[0].route} и ${legs[1].route}`,
      );
    }),
  );
  // Время: кнопки ±5 минут и свайп по полю (каждые ~14 px — 5 минут).
  const setTime = (key: 'block' | 'night' | 'duty', minutes: number) => {
    const v = Math.max(0, Math.min(20 * 60, Math.round(minutes / 5) * 5));
    const s = v ? formatDuration(v) : '';
    if (s === d[key]) return;
    d[key] = s;
    el(key).value = s;
    el(key).classList.remove('invalid');
    haptic.tick();
  };
  const minutesOf = (key: 'block' | 'night' | 'duty') => {
    const m = parseDuration(autoColon(el(key).value));
    return Number.isFinite(m) ? m : 0;
  };
  form.querySelectorAll<HTMLButtonElement>('[data-step]').forEach((b) => {
    const key = b.dataset.for as 'block' | 'night' | 'duty';
    b.addEventListener('click', () => setTime(key, minutesOf(key) + Number(b.dataset.step)));
  });
  form.querySelectorAll<HTMLElement>('[data-swipe]').forEach((box) => {
    const key = box.dataset.swipe as 'block' | 'night' | 'duty';
    let x0 = 0;
    let start = 0;
    let dragging = false;
    let id: number | null = null;
    box.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('.nf-step')) return;
      id = e.pointerId;
      x0 = e.clientX;
      start = minutesOf(key);
      dragging = false;
    });
    box.addEventListener('pointermove', (e) => {
      if (id !== e.pointerId) return;
      const dx = e.clientX - x0;
      if (!dragging && Math.abs(dx) < 8) return;
      if (!dragging) {
        dragging = true;
        box.classList.add('swiping');
        box.setPointerCapture(e.pointerId);
        el(key).blur();
      }
      setTime(key, start + Math.round(dx / 14) * 5);
    });
    const end = (e: PointerEvent) => {
      if (id !== e.pointerId) return;
      id = null;
      if (dragging) {
        e.preventDefault();
        box.classList.remove('swiping');
      }
    };
    box.addEventListener('pointerup', end);
    box.addEventListener('pointercancel', end);
  });
  $('#nf-swap', root)?.addEventListener('click', () => {
    [d.from, d.to] = [d.to, d.from];
    el('from').value = d.from;
    el('to').value = d.to;
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    for (const k of ['block', 'night', 'duty'] as const) d[k] = autoColon(el(k).value);
    d.date = el('date').value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date)) return fail('Укажите дату вылета.', 'date');
    if (d.from.length !== 3) return fail('Аэропорт вылета — три буквы, например TAS.', 'from');
    if (d.to.length !== 3) return fail('Аэропорт прилёта — три буквы, например DXB.', 'to');
    if (d.from === d.to) return fail('Аэропорты вылета и прилёта совпадают.', 'to');
    const block = parseDuration(d.block);
    const night = parseDuration(d.night);
    const duty = parseDuration(d.duty);
    if (!(block > 0)) return fail('Укажите полётное время, например 6:00.', 'block');
    if (Number.isNaN(night)) return fail('Ночные — в формате 3:02.', 'night');
    if (night > block) return fail('Ночных часов больше, чем полётного времени.', 'night');
    if (Number.isNaN(duty)) return fail('Рабочее время — в формате 9:42.', 'duty');

    const route = `${d.from}-${d.to}`;
    // Следующий рейс обычно обратный: готовим его заранее.
    const back = routeMemory().get(`${d.to}-${d.from}`);
    const added: Omit<FlightForm, 'id'> = { date: d.date, route, block: d.block, night: d.night, duty: d.duty, dh: d.dh };
    draft = { date: d.date, from: d.to, to: d.from, block: back?.block ?? '', night: back?.night ?? '', duty: back?.duty ?? '', dh: false };
    draftHint = `Добавлен ${route}. Следующий — обратный ${d.to}-${d.from}${back ? ', время из прошлого рейса' : ''}: проверьте и нажмите «Добавить», или измените поля.`;
    draftFocus = 'nf-block';
    addFlights(root, [added]);
    toast(`Добавлен ${route}`);
  });

  // Список строками — для вставки ростера.
  $('#paste-add', root)?.addEventListener('click', () => {
    const text = $<HTMLTextAreaElement>('#paste-input', root)!.value;
    const lines = text.split(/\r?\n/).map((l) => parseQuickLine(l, state.month)).filter((x) => x !== null);
    if (!lines.length) return toast('Не понял строки — пример: 05.08 TAS-DXB 6:00 3:02 9:42');
    const mem = routeMemory();
    let lastDate = defaultFlightDate(period());
    const items = lines.map((l) => {
      const known = !l.block && validRoute(l.route) ? mem.get(l.route) : undefined;
      lastDate = l.date ?? lastDate;
      return {
        date: lastDate,
        route: l.route,
        block: l.block || known?.block || '',
        night: l.night || (l.block ? '' : known?.night || ''),
        duty: l.duty || (l.block ? '' : known?.duty || ''),
        dh: l.dh,
      };
    });
    draftHint = '';
    addFlights(root, items);
    toast(`Добавлено рейсов: ${items.length}`);
  });

  if (draftFocus) {
    $<HTMLInputElement>(`#${draftFocus}`, root)?.focus();
    draftFocus = null;
  }
}

function renderFlights(root: HTMLElement) {
  document.body.classList.remove('typing');
  if (!isPro()) {
    const n = state.periods.reduce((s, x) => s + x.flights.length, 0);
    root.innerHTML = `
      <section class="page flights-page">
        <div class="page-head">
          <h1>Рейсы</h1>
          
        </div>
        ${proGate(
          'Журнал рейсов — в CrewPay Pro',
          n
            ? `Ваши ${n} ${plural(n, 'рейс сохранён', 'рейса сохранены', 'рейсов сохранены')} — журнал откроется после оформления Pro.`
            : 'Например, TAS-DXB: 6:00 полётного, 3:02 ночных, 9:42 рабочего — CrewPay сложит месяц до минуты, отметит праздники и Dead Head.',
        )}
      </section>`;
    return;
  }
  const p = period();
  const t = summarizeFlights(reg, state.month, p.flights);
  const order = [...p.flights].sort((a, b) => a.date.localeCompare(b.date));
  const multi = state.periods.length > 1;
  const mem = routeMemory();
  const result = calculateMonth(reg, state.settings, toMonthInput(state));
  const netOk = !result.errors.length && state.norm.trim() !== '';

  root.innerHTML = `
    <section class="page flights-page">
      <h1 class="sr-only">Рейсы</h1>
      ${skyMonth('data-fmonth')}

      <div class="card">
        ${
          multi
            ? `<div class="periods">${state.periods
                .map((_, i) => `<button class="chip${i === state.active ? ' active' : ''}" data-fperiod="${i}">Период ${i + 1}</button>`)
                .join('')}</div>`
            : ''
        }
        <div class="ft-grid" id="ft-totals">${flightTotalsHtml()}</div>
        <div id="ft-gauge">${gauge()}</div>
      </div>

      ${newFlightForm()}

      <div class="card">
        <div class="card-head">${icon('plane')}<h2>Журнал${multi ? ` · период ${state.active + 1}` : ''}</h2><span class="muted small head-note">${t.count} ${plural(t.count, 'рейс', 'рейса', 'рейсов')}</span></div>
        ${
          order.length
            ? `<ul class="flight-list" id="flight-list">${order.map((f) => flightRow(f, t.issues.filter((i) => i.id === f.id))).join('')}</ul>`
            : `<div class="empty-flights">${icon('plane', 'icon empty-icon')}<p>Рейсов пока нет. Добавьте первый строкой выше или кнопкой ниже.</p></div>`
        }
        <datalist id="known-routes">${[...mem.keys()].map((r) => `<option value="${esc(r)}"></option>`).join('')}</datalist>
        <div class="form-actions">
          <button class="btn" data-act="add">${icon('plus')}Рейс</button>
          ${p.flights.length ? `<button class="btn ghost danger" data-act="clear">${icon('trash')}Очистить месяц</button>` : ''}
        </div>
      </div>

      <button class="card to-calc" data-go="calc">
        <span>${icon('wallet')}<span>${netOk ? 'К выплате' : 'Перейти к расчёту'}</span></span>
        <b>${netOk ? `${money(result.net)} сум` : ''}</b>${icon('chevron', 'icon rot-90')}
      </button>
    </section>`;

  bindFlights(root);
  syncTelegramChrome();
}

function refreshFlightSummary(root: HTMLElement) {
  const p = period();
  const t = summarizeFlights(reg, state.month, p.flights);
  const totals = $('#ft-totals', root);
  if (totals) totals.innerHTML = flightTotalsHtml();
  const g = $('#ft-gauge', root);
  if (g) g.innerHTML = gauge();
  const sky = $('.sky-month', root);
  if (sky) {
    const tmp = document.createElement('div');
    tmp.innerHTML = skyMonth('data-fmonth');
    const fresh = tmp.firstElementChild as HTMLElement;
    sky.className = fresh.className;
    sky.setAttribute('style', fresh.getAttribute('style') ?? '');
    $('.sky-sum', sky)!.outerHTML = $('.sky-sum', fresh)!.outerHTML;
    $('.sky-dates', sky)!.outerHTML = $('.sky-dates', fresh)!.outerHTML;
    sky.querySelectorAll('.sky-legend, .horizon').forEach((x) => x.remove());
    fresh.querySelectorAll('.sky-legend, .horizon').forEach((x) => sky.appendChild(x));
  }
  // Подсветка ошибок по строкам без перерисовки полей.
  root.querySelectorAll<HTMLElement>('.flight').forEach((li) => {
    const issues = t.issues.filter((i) => i.id === li.dataset.id);
    li.querySelectorAll<HTMLInputElement>('[data-f]').forEach((el) =>
      el.classList.toggle('invalid', issues.some((i) => i.field === el.dataset.f && i.severity === 'error')),
    );
    const box = li.querySelector('.fl-issues');
    if (box) box.innerHTML = issues.map((i) => `<span class="${i.severity}">${esc(i.message)}</span>`).join('');
  });
  const result = calculateMonth(reg, state.settings, toMonthInput(state));
  const b = $('.to-calc b', root);
  if (b) b.textContent = !result.errors.length && state.norm.trim() !== '' ? `${money(result.net)} сум` : '';
}

function commitFlights(root: HTMLElement, rerender: boolean) {
  const p = period();
  if (p.flights.length) syncFlightsToPeriod(p);
  persist();
  cloudSaveSoon();
  if (telegramApp()) return void (rerender && renderQuick(root));
  if (rerender) renderFlights(root);
  else refreshFlightSummary(root);
}

function addFlights(root: HTMLElement, items: Omit<FlightForm, 'id'>[], focusField?: string): FlightForm[] {
  const p = period();
  const added = items.map((x) => ({ ...x, id: newId() }));
  p.flights.push(...added);
  commitFlights(root, true);
  haptic.ok();
  if (focusField && added.length === 1)
    $<HTMLInputElement>(`.flight[data-id="${added[0].id}"] [data-f="${focusField}"]`, root)?.focus();
  return added;
}

// ---------- импорт ростера Meridian Crew (скриншоты) ----------

/** Распознанные рейсы других месяцев: предлагаются, когда пользователь откроет их месяц. */
let pendingRoster: RosterFlight[] = [];

function pendingBanner(): string {
  const n = pendingRoster.filter((f) => f.date.startsWith(state.month)).length;
  return n
    ? `<div class="roster-pending">${icon('calendar')}<span>Из ростера: ${n} ${plural(n, 'рейс', 'рейса', 'рейсов')} за ${esc(monthLabel(state.month).toLowerCase())}</span><button type="button" class="btn small primary" data-pending-add>Добавить</button></div>`
    : '';
}

const rosterKey = (date: string, route: string) => `${date}|${normalizeRoute(route)}`;

function addRosterFlights(root: HTMLElement, items: RosterFlight[]) {
  if (!items.length) return;
  const have = new Set(allFlights().map((f) => rosterKey(f.date, f.route)));
  const fresh = items.filter((f) => !have.has(rosterKey(f.date, `${f.from}-${f.to}`)));
  if (!fresh.length) return toast('Эти рейсы уже в журнале');
  draft = null;
  draftHint = '';
  addFlightsUndoable(
    root,
    fresh.map((f) => ({ date: f.date, route: `${f.from}-${f.to}`, block: formatDuration(f.blockMin), night: f.nightMin ? formatDuration(f.nightMin) : '', duty: '', dh: false, dep: f.dep, depTz: f.depTz })),
    `Из ростера: ${fresh.length} ${plural(fresh.length, 'рейс', 'рейса', 'рейсов')}`,
  );
}

function pickRoster(root: HTMLElement) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.multiple = true;
  input.addEventListener('change', () => {
    const files = [...(input.files ?? [])].slice(0, 12);
    if (files.length) void importRoster(root, files);
  });
  input.click();
}

async function importRoster(root: HTMLElement, files: File[]) {
  const overlay = document.createElement('div');
  overlay.className = 'sheet-overlay';
  overlay.innerHTML = `
    <div class="sheet roster-sheet" role="dialog" aria-modal="true" aria-label="Ростер">
      <div class="sheet-grip" aria-hidden="true"></div>
      <div class="sheet-head"><h2>Ростер Meridian</h2><button type="button" class="icon-btn" data-close aria-label="Закрыть">${icon('x')}</button></div>
      <div class="sheet-body"><p class="muted">Готовлю распознавание…</p><div class="ol-bar"><span class="ol-fill" style="width:2%"></span></div></div>
    </div>`;
  const body = overlay.querySelector<HTMLElement>('.sheet-body')!;
  let closed = false;
  const close = () => {
    closed = true;
    overlay.classList.add('closing');
    setTimeout(() => overlay.remove(), 180);
  };
  overlay.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    if (t === overlay || t.closest('[data-close]')) close();
  });
  document.body.appendChild(overlay);

  const today = localIso(new Date());
  let flights: RosterFlight[];
  try {
    const { ocrPage } = await import('./ocr');
    const pages = [];
    for (const [i, f] of files.entries()) {
      const set = (p: number) => {
        const done = (i + p) / files.length;
        body.innerHTML = `<p class="muted">Распознаю ${files.length > 1 ? `${i + 1} из ${files.length}` : 'скриншот'}… Картинка не покидает телефон.</p><div class="ol-bar"><span class="ol-fill" style="width:${Math.max(2, done * 100).toFixed(0)}%"></span></div>`;
      };
      set(0);
      pages.push(await ocrPage(f, set));
      if (closed) return;
    }
    flights = parseRoster(pages, today);
  } catch (e) {
    console.error(e);
    body.innerHTML = '<p class="nf-error">Не удалось распознать — проверьте интернет (первый раз загружается ~7 МБ) и попробуйте ещё раз.</p>';
    return;
  }
  if (!flights.length) {
    body.innerHTML = `<p>Рейсов не нашёл.</p><p class="muted small">Нужны скриншоты экрана <b>Schedule</b> в Meridian Crew, где видны даты слева и строки вида «TAS 14:05 … ALA». Можно выбрать сразу несколько.</p>`;
    return;
  }
  // Рейсы, добавленные раньше без времени вылета, получают его из ростера — для календаря.
  const byKey = new Map(flights.map((f) => [rosterKey(f.date, `${f.from}-${f.to}`), f]));
  let timed = 0;
  for (const p of state.periods)
    for (const f of p.flights) {
      const r = f.dep ? undefined : byKey.get(rosterKey(f.date, f.route));
      if (!r) continue;
      f.dep = r.dep;
      f.depTz = r.depTz;
      timed++;
    }
  if (timed) {
    saveState(state);
    cloudSaveSoon();
  }
  const have = new Set(allFlights().map((f) => rosterKey(f.date, f.route)));
  const dm = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;
  const rows = flights.map((f, i) => {
    const dup = have.has(rosterKey(f.date, `${f.from}-${f.to}`));
    const future = f.date > today;
    return `
      <label class="roster-row${dup ? ' dup' : ''}">
        <input type="checkbox" data-i="${i}" ${dup ? 'disabled' : future ? '' : 'checked'} />
        <span class="rr-date">${dm(f.date)}</span>
        <span class="rr-route"><b>${f.from}-${f.to}</b><small>${f.dep}–${f.arr} местн.</small></span>
        <span class="rr-time">${formatDuration(f.blockMin)}${f.nightMin ? `<small>ночь ${formatDuration(f.nightMin)}</small>` : ''}</span>
        <span class="rr-tag">${dup ? 'уже есть' : future ? 'план' : ''}</span>
      </label>`;
  });
  body.innerHTML = `
    <div class="roster-list">${rows.join('')}</div>
    <button type="button" class="btn primary roster-add" data-roster-add></button>`;
  const addBtn = body.querySelector<HTMLButtonElement>('[data-roster-add]')!;
  const checked = () => [...body.querySelectorAll<HTMLInputElement>('input[data-i]:checked')].map((x) => flights[Number(x.dataset.i)]);
  const sync = () => {
    const n = checked().length;
    addBtn.disabled = !n;
    addBtn.textContent = n ? `Добавить ${n} ${plural(n, 'рейс', 'рейса', 'рейсов')}` : 'Отметьте рейсы';
  };
  body.addEventListener('change', sync);
  sync();
  addBtn.addEventListener('click', () => {
    const picked = checked();
    const here = picked.filter((f) => f.date.startsWith(state.month));
    const other = picked.filter((f) => !f.date.startsWith(state.month));
    const otherKeys = new Set(other.map((f) => rosterKey(f.date, `${f.from}-${f.to}`)));
    pendingRoster = [...pendingRoster.filter((f) => !otherKeys.has(rosterKey(f.date, `${f.from}-${f.to}`))), ...other];
    close();
    if (here.length) addRosterFlights(root, here);
    else rerenderFlightsView(root);
    if (other.length) {
      const months = [...new Set(other.map((f) => monthLabel(f.date.slice(0, 7)).toLowerCase()))].join(', ');
      setTimeout(() => toast(`Ещё ${other.length} — за ${months}: откройте этот месяц, они будут ждать`), here.length ? 2600 : 0);
    }
  });
}

function rerenderFlightsView(root: HTMLElement) {
  if (telegramApp()) renderQuick(root);
  else renderFlights(root);
}

/** Добавить рейсы с кнопкой «Отменить» в уведомлении. */
function addFlightsUndoable(root: HTMLElement, items: Omit<FlightForm, 'id'>[], msg: string) {
  const added = addFlights(root, items);
  const ids = new Set(added.map((f) => f.id));
  undoToast(
    msg,
    () => {
      for (const p of state.periods) p.flights = p.flights.filter((f) => !ids.has(f.id));
      commitFlights(root, true);
    },
    'check',
  );
}

/** Домашний аэропорт — откуда чаще всего вылетаем. */
function homeBase(): string {
  return homeBaseOf(allFlights());
}

/** Пары «туда-обратно», которые уже летали в обе стороны; первым — вылет из базы. */
function routePairs(limit = 6): [FlightForm, FlightForm][] {
  const mem = routeMemory();
  const home = homeBase();
  const seen = new Set<string>();
  const out: [FlightForm, FlightForm][] = [];
  for (const [r, f] of [...mem.entries()].reverse()) {
    const legs = r.split('-');
    if (legs.length !== 2) continue;
    const back = mem.get(`${legs[1]}-${legs[0]}`);
    const key = [...legs].sort().join('|');
    if (!back || seen.has(key)) continue;
    seen.add(key);
    out.push(legs[1] === home ? [back, f] : [f, back]);
    if (out.length >= limit) break;
  }
  return out;
}

/** Какой рейс, скорее всего, будет следующим: обратно на базу или частый маршрут из базы. */
function nextSuggestion(): { flight: FlightForm; why: string } | null {
  const s = nextLikely(allFlights(), localIso(new Date()));
  if (!s) return null;
  const dm = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;
  const city = cityOf(s.at) || s.at;
  return { flight: s.flight, why: s.reason === 'return' ? `последний рейс ${dm(s.lastDate)} — в ${city}` : `частый рейс из ${city}` };
}

/** Счётчик месяца: налёт до гарантии и порогов, ночные, сумма и прогноз. */
function outlookCard(): string {
  const input = toMonthInput(state);
  // Норма не заполнена (новый месяц) — берём шестидневку из производственного календаря, как бот.
  if (!(input.norm > 0)) {
    const norm = workingDays(reg, state.month, true) ?? 0;
    input.norm = norm;
    if (input.periods.length === 1 && state.periods[0].worked.trim() === '') input.periods[0].worked = norm;
  }
  const o = monthOutlook(reg, state.settings, input);
  if (!o.hours && !o.result) return '';
  const hm = (h: number) => formatDuration(Math.round(h * 60));
  const top = Math.max(o.hours, ...o.marks.map((m) => m.target)) * 1.06 || 1;
  const lastH = input.periods.at(-1)?.hours ?? o.hours;
  const pct = (h: number) => `${Math.min(100, (h / top) * 100).toFixed(1)}%`;
  const status = o.next
    ? `${o.next.kind === 'guarantee' ? 'до гарантии' : `до ${o.next.label}`} <b>${hm(o.next.left)}</b>`
    : o.marks.length
      ? `<b>все пороги пройдены</b>`
      : '';
  return `
    <div class="card outlook">
      <div class="ol-top">
        <div><span class="ol-label">Налёт</span><b class="ol-hours">${hm(o.hours)}</b></div>
        ${status ? `<div class="ol-next">${status}</div>` : ''}
      </div>
      ${
        o.marks.length
          ? `<div class="ol-bar" role="img" aria-label="Налёт ${hm(lastH)} из ${o.marks.map((m) => `${m.label} ${hm(m.target)}`).join(', ')}">
        <span class="ol-fill" style="width:${pct(lastH)}"></span>
        ${o.marks.map((m) => `<span class="ol-mark${lastH >= m.target ? ' done' : ''}" style="left:${pct(m.target)}"><i></i><small>${esc(m.kind === 'guarantee' ? `гар. ${hm(m.target)}` : m.label)}</small></span>`).join('')}
      </div>`
          : ''
      }
      <div class="ol-row">
        <span>${icon('moon')}ночь ${hm(o.nightHours)}${o.night ? (o.night.left > 0 ? ` из ${hm(o.night.target)}` : ' · сверх гарантии') : ''}</span>
        ${o.result ? `<span class="ol-net"><small>к выплате ≈</small> ${moneyRounded(o.result.net)}</span>` : ''}
      </div>
      ${
        o.result
          ? `<div class="ol-pay">${payouts(reg, state.month, o.result)
              .map((p) => `<span>${icon('calendar')}${p.kind === 'salary' ? 'оклад' : 'сдельная'} до ${p.date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }).replace('.', '')} · <b>≈ ${moneyRounded(p.net)}</b></span>`)
              .join('')}</div>`
          : ''
      }
      ${
        o.forecast.length
          ? `<div class="ol-forecast"><span class="ol-flabel">Если налетать ещё</span>${o.forecast.map((f) => `<span>+${num(f.hours, 1).replace(/,0$/, '')} ч → <b>+${moneyRounded(f.net)}</b></span>`).join('')}</div>`
          : !o.result
            ? `<p class="muted small ol-hint">Сумма появится, когда на сайте указаны должность, тип ВС и ставка.</p>`
            : ''
      }
    </div>`;
}

// ---------- мини-приложение Telegram: только быстрый ввод рейса ----------

/** Все рейсы пользователя (история и текущий месяц) по дате. */
function allFlights(): FlightForm[] {
  const seen = new Set<string>();
  return [...history.flatMap((h) => h.state.periods.flatMap((p) => p.flights ?? [])), ...state.periods.flatMap((p) => p.flights)]
    .filter((f) => !seen.has(f.id) && seen.add(f.id))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/** Куда прилетели последним рейсом — оттуда обычно и следующий вылет. */
function lastArrival(): string | null {
  const r = [...allFlights()].reverse().map((f) => normalizeRoute(f.route)).find(validRoute);
  return r ? r.split('-').at(-1)! : null;
}

function saveMyAirports(list: string[], sync = true) {
  myAirports = [...new Set(list)].filter((c) => /^[A-Z]{3}$/.test(c)).slice(0, 60);
  try {
    localStorage.setItem('crewpay.airports', JSON.stringify(myAirports));
  } catch {
    /* хранилище недоступно */
  }
  if (sync && account) syncProfileSoon();
}

/** Выбор аэропорта: мои (по частоте), Узбекистан, международные Centrum Air; свой код — «＋ Добавить». */
function openAirportPicker(title: string, current: string, other: string, onPick: (code: string) => void) {
  const freq = new Map<string, number>();
  for (const f of allFlights())
    for (const c of normalizeRoute(f.route).split('-')) if (/^[A-Z]{3}$/.test(c)) freq.set(c, (freq.get(c) ?? 0) + 1);
  const mine = [...new Set([...[...freq.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c), ...myAirports])];
  const uz = CENTRUM_AIRPORTS.filter((a) => a.region === 'uz').map((a) => a.code);
  const intl = CENTRUM_AIRPORTS.filter((a) => a.region === 'intl').map((a) => a.code);

  const overlay = document.createElement('div');
  overlay.className = 'sheet-overlay';
  overlay.innerHTML = `
    <div class="sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="sheet-grip" aria-hidden="true"></div>
      <div class="sheet-head"><h2>${esc(title)}</h2><button type="button" class="icon-btn" data-close aria-label="Закрыть">${icon('x')}</button></div>
      <input class="sheet-search" type="search" placeholder="Код или город: KUF, Дели" autocomplete="off" autocapitalize="characters" spellcheck="false" />
      <div class="sheet-body"></div>
    </div>`;
  const body = overlay.querySelector<HTMLElement>('.sheet-body')!;
  const search = overlay.querySelector<HTMLInputElement>('.sheet-search')!;
  const chip = (c: string) =>
    `<button type="button" class="ap${c === current ? ' active' : ''}" data-code="${c}" ${c === other ? 'disabled' : ''}><b>${c}</b><span>${esc(cityOf(c) || 'своё направление')}</span></button>`;
  const section = (name: string, codes: string[], q: string) => {
    const list = codes.filter((c) => matchAirport(c, q));
    return list.length ? `<h3>${name}</h3><div class="ap-grid">${list.map(chip).join('')}</div>` : '';
  };
  const render = () => {
    const q = search.value;
    const code = /^[a-zа-яё]{3}$/i.test(q.trim()) ? iata(q.trim()) : '';
    const known = new Set([...mine, ...uz, ...intl]);
    body.innerHTML =
      (code && code.length === 3 && !known.has(code)
        ? `<button type="button" class="ap ap-add" data-add="${code}"><b>＋ ${code}</b><span>${esc(cityOf(code) || 'добавить своё направление')}</span></button>`
        : '') +
      section('Мои', mine, q) +
      section('Узбекистан', uz.filter((c) => !mine.includes(c)), q) +
      section('Международные · Centrum Air', intl.filter((c) => !mine.includes(c)), q) ||
      '<p class="muted small">Ничего не нашлось — введите код аэропорта из трёх букв, например KUF.</p>';
  };
  const close = () => {
    overlay.classList.add('closing');
    document.removeEventListener('keydown', onKey);
    setTimeout(() => overlay.remove(), 180);
  };
  const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
  overlay.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    if (t === overlay || t.closest('[data-close]')) return close();
    const b = t.closest<HTMLButtonElement>('[data-code], [data-add]');
    if (!b || b.disabled) return;
    const code = b.dataset.code ?? b.dataset.add!;
    if (!isCentrum(code) && !myAirports.includes(code)) saveMyAirports([...myAirports, code]);
    haptic.tick();
    close();
    onPick(code);
  });
  search.addEventListener('input', render);
  document.addEventListener('keydown', onKey);
  render();
  document.body.appendChild(overlay);
}

/** «Сегодня, вероятно…» — следующий рейс одним нажатием (только в текущем месяце и если сегодня его ещё нет). */
function suggestionCard(): string {
  const today = localIso(new Date());
  if (!today.startsWith(state.month)) return '';
  const s = nextSuggestion();
  if (!s) return '';
  const route = normalizeRoute(s.flight.route);
  if (state.periods.some((p) => p.flights.some((f) => f.date === today && normalizeRoute(f.route) === route))) return '';
  const f = s.flight;
  return `
    <button type="button" class="card next-flight" data-suggest>
      <span class="sg-text">
        <span class="muted small">Сегодня, вероятно · ${esc(s.why)}</span>
        <b>${f.dh ? 'DH ' : ''}${esc(route)}</b><span class="muted small"> ${esc(f.block)}${f.night && parseDuration(f.night) > 0 ? ` · ночь ${esc(f.night)}` : ''}</span>
      </span>
      <span class="sg-add">${icon('plus')}Добавить</span>
    </button>`;
}

/** Раздел OTP — у бригадиров и инструкторов СБП; у кого отчёты уже есть — тоже. */
function showOtp(): boolean {
  const p = period();
  return (p.category === 'cabin' && p.positionId !== 'fa') || otpCount() > 0;
}
function otpCtx(): OtpCtx {
  return {
    esc,
    toast,
    canSync: () => !!account && access === 'active' && serverUp && isPro(),
    accountId: () => account?.id ?? null,
    crewName: () => profile?.name ?? '',
    isPro,
    openPro: () => {
      const tg = telegramApp();
      if (!tg) return go('pro');
      const url = `${location.origin}/`;
      if (tg.openLink) tg.openLink(url);
      else window.open(url, '_blank');
    },
    lastFlight: () => {
      const f = [...period().flights].filter((x) => x.route).sort((a, b) => b.date.localeCompare(a.date))[0];
      return f ? { date: f.date, route: f.route } : null;
    },
    offlineChip,
    inTelegram: !!telegramApp(),
    confirm: (m, ok) => ask(m, ok, true),
  };
}

function renderQuick(root: HTMLElement) {
  document.body.classList.remove('typing');
  if (!isPro()) {
    root.innerHTML = `<section class="page quick">${proGate('Журнал рейсов и расчёт — в CrewPay Pro', 'Рейс за пару нажатий, налёт и сумма к выплате за месяц — сразу в Telegram.')}</section>`;
    syncTelegramChrome();
    return;
  }
  const p = period();
  const t = summarizeFlights(reg, state.month, p.flights);
  const recent = [...p.flights].filter((f) => f.route || f.block).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 8);
  const dm = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;
  root.innerHTML = `
    <section class="page quick">
      <h1 class="sr-only">${esc(monthLabel(state.month))}: ${t.count} ${plural(t.count, 'рейс', 'рейса', 'рейсов')}</h1>
      ${skyMonth('data-qmonth')}
      ${offlineChip()}
      ${outlookCard()}
      ${suggestionCard()}
      ${newFlightForm()}
      ${
        recent.length
          ? `<div class="card">
        <div class="card-head">${icon('plane')}<h2>Последние рейсы</h2></div>
        <ul class="quick-list" id="flight-list">${recent
          .map(
            (f) => `<li class="flight quick-flight${f.dh ? ' is-dh' : ''}" data-id="${esc(f.id)}">
              <span class="qf-date">${dm(f.date)}</span>
              <b class="qf-route">${f.dh ? 'DH ' : ''}${esc(f.route || '—')}</b>
              <span class="qf-time">${esc(f.block || '—')}${f.night && parseDuration(f.night) > 0 ? `<small>ночь ${esc(f.night)}</small>` : ''}</span>
              ${miniHorizon(f)}
            </li>`,
          )
          .join('')}</ul>
      </div>`
          : ''
      }
      <button class="card to-calc" data-open-site>
        <span>${icon('arrowUpRight')}<span>Журнал, расчёт и отчёты — на сайте</span></span>${icon('chevron', 'icon rot-90')}
      </button>
    </section>`;
  bindNewFlight(root);
  bindSwipeDelete(root, $('#flight-list', root));
  $('[data-suggest]', root)?.addEventListener('click', () => {
    const s = nextSuggestion();
    if (!s) return;
    const f = s.flight;
    draftHint = '';
    draft = null;
    addFlightsUndoable(root, [{ date: localIso(new Date()), route: f.route, block: f.block, night: f.night, duty: f.duty, dh: f.dh }], `Добавлен ${f.route} на сегодня`);
  });
  root.querySelectorAll<HTMLButtonElement>('[data-qmonth]').forEach((b) =>
    b.addEventListener('click', () => {
      haptic.tick();
      void switchFlightsMonth(Number(b.dataset.qmonth)).then(() => renderQuick(root));
    }),
  );
  $('[data-open-site]', root)?.addEventListener('click', () => {
    const url = `${location.origin}/`;
    const tg = telegramApp();
    if (tg?.openLink) tg.openLink(url);
    else window.open(url, '_blank');
  });
  syncTelegramChrome();
}

/** Свайп влево по рейсу — удалить (с возможностью вернуть). */
function bindSwipeDelete(root: HTMLElement, list: Element | null) {
  list?.querySelectorAll<HTMLElement>('li.flight').forEach((li) => {
    let x0 = 0;
    let y0 = 0;
    let dx = 0;
    let id: number | null = null;
    let swiping = false;
    li.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('input, button, select, textarea')) return;
      id = e.pointerId;
      x0 = e.clientX;
      y0 = e.clientY;
      dx = 0;
      swiping = false;
    });
    li.addEventListener('pointermove', (e) => {
      if (id !== e.pointerId) return;
      dx = Math.min(0, e.clientX - x0);
      if (!swiping) {
        if (Math.abs(e.clientY - y0) > 12) return void (id = null); // это прокрутка
        if (dx > -10) return;
        swiping = true;
        li.setPointerCapture(e.pointerId);
        li.classList.add('swiping');
      }
      li.style.transform = `translateX(${dx}px)`;
      li.classList.toggle('will-delete', dx < -li.offsetWidth * 0.35);
    });
    const end = (e: PointerEvent) => {
      if (id !== e.pointerId) return;
      id = null;
      if (!swiping) return;
      li.classList.remove('swiping');
      if (dx < -li.offsetWidth * 0.35) {
        const p = period();
        const f = p.flights.find((x) => x.id === li.dataset.id);
        if (!f) return;
        haptic.warn();
        li.classList.add('removing');
        setTimeout(() => {
          p.flights = p.flights.filter((x) => x.id !== f.id);
          if (!p.flights.length) syncFlightsToPeriod(p);
          commitFlights(root, true);
          undoToast(`Удалён ${f.route || 'рейс'}`, () => {
            p.flights.push(f);
            commitFlights(root, true);
          });
        }, 180);
      } else {
        li.style.transform = '';
        li.classList.remove('will-delete');
      }
    };
    li.addEventListener('pointerup', end);
    li.addEventListener('pointercancel', end);
  });
}

function bindFlights(root: HTMLElement) {
  root.querySelectorAll<HTMLButtonElement>('[data-go=calc]').forEach((b) => b.addEventListener('click', () => go('calc')));
  root.querySelectorAll<HTMLButtonElement>('[data-fmonth]').forEach((b) =>
    b.addEventListener('click', () => {
      void switchFlightsMonth(Number(b.dataset.fmonth)).then(() => renderFlights(root));
    }),
  );
  root.querySelectorAll<HTMLButtonElement>('[data-fperiod]').forEach((b) =>
    b.addEventListener('click', () => {
      state.active = Number(b.dataset.fperiod);
      persist();
      renderFlights(root);
    }),
  );

  bindNewFlight(root);

  const list = $('#flight-list', root);
  const findFlight = (el: Element) => {
    const id = el.closest<HTMLElement>('.flight')?.dataset.id;
    return period().flights.find((f) => f.id === id);
  };

  list?.addEventListener('input', (e) => {
    const el = e.target as HTMLInputElement;
    const f = findFlight(el);
    const field = el.dataset.f as 'date' | 'route' | 'block' | 'night' | 'duty' | undefined;
    if (!f || !field || !['date', 'route', 'block', 'night', 'duty'].includes(field)) return;
    f[field] = el.value;
    // Дату или маршрут исправили вручную — время вылета из ростера к рейсу больше не относится.
    if (field === 'date' || field === 'route') {
      delete f.dep;
      delete f.depTz;
    }
    commitFlights(root, false);
  });
  list?.addEventListener('focusin', () => document.body.classList.add('typing'));
  list?.addEventListener(
    'blur',
    (e) => {
      document.body.classList.remove('typing');
      const el = e.target as HTMLInputElement;
      const f = findFlight(el);
      if (!f) return;
      const field = el.dataset.f;
      if (field === 'block' || field === 'night' || field === 'duty') {
        const v = autoColon(el.value);
        if (v !== el.value) {
          el.value = v;
          f[field] = v;
          commitFlights(root, false);
        }
      } else if (field === 'route') {
        const r = normalizeRoute(el.value);
        el.value = r;
        f.route = r;
        // Знакомый маршрут — время из прошлого рейса.
        const known = routeMemory().get(r);
        if (known && known.id !== f.id && !f.block && !f.night && !f.duty) {
          Object.assign(f, { block: known.block, night: known.night, duty: known.duty });
          // Обновляем поля строки на месте — фокус пользователя не теряется.
          const li = el.closest('.flight');
          for (const k of ['block', 'night', 'duty'] as const) {
            const inp = li?.querySelector<HTMLInputElement>(`[data-f="${k}"]`);
            if (inp && document.activeElement !== inp) inp.value = f[k];
          }
          toast(`Время ${r} подставлено из прошлого рейса`);
        }
        commitFlights(root, false);
      } else if (field === 'date') {
        // Отметка «праздник» по новой дате — без перерисовки списка (порядок обновится при следующем открытии).
        const li = el.closest<HTMLElement>('.flight');
        const holiday = !f.dh && isPublicHoliday(reg, f.date);
        li?.classList.toggle('is-holiday', holiday);
        const foot = li?.querySelector('.fl-foot');
        const tag = foot?.querySelector('.tag.holiday');
        if (holiday && !tag) foot?.insertAdjacentHTML('afterbegin', `<span class="tag holiday">${icon('star')}праздник — двойная оплата</span>`);
        if (!holiday) tag?.remove();
        commitFlights(root, false);
      }
    },
    true,
  );

  bindSwipeDelete(root, list);

  list?.addEventListener('click', async (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-act]');
    if (!btn) return;
    const f = findFlight(btn);
    if (!f) return;
    const p = period();
    if (btn.dataset.act === 'dh') {
      f.dh = !f.dh;
      commitFlights(root, true);
    } else if (btn.dataset.act === 'delete') {
      if ((f.route || f.block) && !(await ask(`Удалить рейс ${f.route || ''}?`, 'Удалить', true))) return;
      p.flights = p.flights.filter((x) => x.id !== f.id);
      if (!p.flights.length) syncFlightsToPeriod(p);
      commitFlights(root, true);
    } else if (btn.dataset.act === 'reverse') {
      const r = reverseRoute(f.route);
      const known = validRoute(r) ? routeMemory().get(r) : undefined;
      addFlights(
        root,
        [{ date: f.date, route: r, block: known?.block ?? '', night: known?.night ?? '', duty: known?.duty ?? '', dh: f.dh }],
        known ? undefined : 'block',
      );
    }
  });

  root.querySelectorAll<HTMLButtonElement>('.form-actions [data-act=add]').forEach((b) =>
    b.addEventListener('click', () =>
      addFlights(root, [{ date: defaultFlightDate(period()), route: '', block: '', night: '', duty: '', dh: false }], 'route'),
    ),
  );
  $('.form-actions [data-act=clear]', root)?.addEventListener('click', async () => {
    if (!(await ask(`Удалить все рейсы ${monthFor(state.month)}?`, 'Удалить', true))) return;
    const p = period();
    p.flights = [];
    syncFlightsToPeriod(p);
    commitFlights(root, true);
  });
}

// ---------- history ----------

async function loadSlips(root: HTMLElement) {
  const box = $('#slips', root);
  if (!box) return;
  try {
    const { payslips } = await api.payslips();
    if (!box.isConnected) return;
    box.innerHTML = `
      <div class="card-head">${icon('receipt')}<h2>Расчётные листки</h2><span class="muted small head-note">${payslips.length}</span></div>
      ${
        payslips.length
          ? `<ul class="slips">${payslips
              .map(
                (p) => `
            <li>
              <div class="slip-main">
                <b>${esc(p.month ? monthLabel(p.month) : 'Без месяца')}</b>
                <span class="muted small">${esc(p.filename)} · загружен ${esc(new Date(p.createdAt).toLocaleDateString('ru-RU'))}${p.parsed.net !== null ? ` · к выплате ${money(p.parsed.net)}` : ''}</span>
              </div>
              <div class="slip-actions">
                <a class="btn small" href="${api.payslipUrl(p.id)}" target="_blank" rel="noopener">${icon('arrowUpRight')}PDF</a>
                <button class="btn small ghost danger" data-slip-del="${p.id}" aria-label="Удалить листок">${icon('trash')}</button>
              </div>
            </li>`,
              )
              .join('')}</ul>`
          : '<p class="muted small">Загрузите листок на экране «Расчёт» — он появится здесь.</p>'
      }`;
    box.querySelectorAll<HTMLButtonElement>('[data-slip-del]').forEach((b) =>
      b.addEventListener('click', async () => {
        if (!(await ask('Удалить расчётный листок? Расчёт месяца останется.', 'Удалить', true))) return;
        try {
          await api.deletePayslip(b.dataset.slipDel!);
          if (state.payslip?.id === b.dataset.slipDel) {
            state.payslip = null;
            persist();
          }
          history.forEach((h) => {
            if (h.payslipId === b.dataset.slipDel) h.payslipId = null;
          });
          saveHistory(history);
          renderHistory(root);
        } catch (e) {
          toast(e instanceof ApiError ? e.message : 'Не удалось удалить');
        }
      }),
    );
  } catch {
    box.innerHTML = `<p class="muted small">Не удалось загрузить список листков.</p>`;
  }
}

function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

/** Налёт и ночные месяца из истории (сумма периодов). */
function entryHours(h: HistoryEntry): { hours: number; night: number } {
  return h.state.periods.reduce(
    (a, p) => ({ hours: a.hours + (parseHours(p.hours) || 0), night: a.night + (parseHours(p.nightHours) || 0) }),
    { hours: 0, night: 0 },
  );
}

let historyMetric: 'net' | 'hours' = 'net';
let historyYear: number | null = null;

function yearStats(year: number) {
  const list = history.filter((h) => Number(h.month.slice(0, 4)) === year);
  const net = list.reduce((s, h) => s + h.net, 0);
  const hours = list.reduce((s, h) => s + entryHours(h).hours, 0);
  const night = list.reduce((s, h) => s + entryHours(h).night, 0);
  const best = [...list].sort((a, b) => b.net - a.net)[0];
  const most = [...list].sort((a, b) => entryHours(b).hours - entryHours(a).hours)[0];
  return { list, net, hours, night, best, most };
}

/** Итог года: небо, горизонт — доля ночных часов за год. */
function yearSkyHtml(): string {
  if (!history.length) return '';
  const years = [...new Set(history.map((h) => Number(h.month.slice(0, 4))))].sort((a, b) => a - b);
  if (historyYear == null || !years.includes(historyYear)) historyYear = years[years.length - 1];
  const y = historyYear;
  const cur = yearStats(y);
  const prev = yearStats(y - 1);
  const n = cur.list.length;
  const share = cur.hours > 0 ? Math.min(1, cur.night / cur.hours) : 0;
  const hm = (h: number) => formatDuration(Math.round(h * 60));
  // Сравнение — по среднему за месяц, чтобы неполный год не выглядел провалом.
  const cmp = (a: number, b: number, label: string) => {
    if (!prev.list.length || !(b > 0)) return '';
    const pct = Math.round(((a / n - b / prev.list.length) / (b / prev.list.length)) * 100);
    if (!Number.isFinite(pct)) return '';
    return `<span class="tag-sky ${pct >= 0 ? 'up' : 'down'}">${label} <b>${pct >= 0 ? '+' : '−'}${Math.abs(pct)}&nbsp;%</b></span>`;
  };
  const idx = years.indexOf(y);
  return `
    <div ${cur.hours > 0 ? `class="sky year-sky" style="--dawn-x:${(share * 100).toFixed(1)}%"` : 'class="sky year-sky no-dawn"'}>
      <div class="sky-nav">
        <button class="icon-btn" data-year="${years[idx - 1] ?? ''}" ${idx > 0 ? '' : 'disabled'} aria-label="Предыдущий год">${icon('chevron', 'icon rot90')}</button>
        <b>${y} год</b>
        <button class="icon-btn" data-year="${years[idx + 1] ?? ''}" ${idx < years.length - 1 ? '' : 'disabled'} aria-label="Следующий год">${icon('chevron', 'icon rot-90')}</button>
      </div>
      <div class="sky-lbl"><span>К выплате за ${y} · ${n} ${plural(n, 'месяц', 'месяца', 'месяцев')}</span></div>
      <div class="sky-sum"><span>${moneyRounded(cur.net)}</span><small>сум</small></div>
      <div class="sky-dates">в среднем <b>${moneyRounded(cur.net / n)}</b> в месяц${cur.hours > 0 ? ` · <b>${moneyRounded(cur.net / cur.hours)}</b> за лётный час` : ''}</div>
      <dl class="year-facts">
        <div><dt>Налёт</dt><dd>${fmtHours(cur.hours)} ч</dd></div>
        <div><dt>Лучший месяц</dt><dd>${esc(monthLabel(cur.best.month, true))} · ${moneyRounded(cur.best.net)}</dd></div>
        ${cur.most && cur.most.month !== cur.best.month ? `<div><dt>Больше всего налёта</dt><dd>${esc(monthLabel(cur.most.month, true))} · ${fmtHours(entryHours(cur.most).hours)} ч</dd></div>` : ''}
      </dl>
      ${
        prev.list.length
          ? `<div class="year-cmp"><span class="muted-sky">к ${y - 1} в среднем за месяц:</span>${cmp(cur.net, prev.net, 'доход')}${cmp(cur.hours, prev.hours, 'налёт')}</div>`
          : ''
      }
      ${
        cur.hours > 0
          ? `<div class="sky-legend"><span class="tag-sky">ночь <b>${hm(cur.night)}</b> из ${hm(cur.hours)} — ${Math.round(share * 100)}&nbsp;%</span><span class="tag-sky day">день <b>${hm(cur.hours - cur.night)}</b></span></div>`
          : ''
      }
      <div class="horizon" aria-hidden="true"></div>
    </div>`;
}


function renderHistory(root: HTMLElement) {
  const last12 = [...history].sort((a, b) => a.month.localeCompare(b.month)).slice(-12);
  const value = (h: HistoryEntry) => (historyMetric === 'net' ? h.net : entryHours(h).hours);
  const fmt = (h: HistoryEntry) => (historyMetric === 'net' ? `${money(h.net)} сум` : `${fmtHours(entryHours(h).hours)} ч`);
  const max = Math.max(...last12.map(value), 1);
  const avg = history.length ? history.reduce((s, h) => s + h.net, 0) / history.length : 0;

  // Календарный год: сумма, налёт, ночные, лучший месяц и сравнение с прошлым годом — на небе.
  const best = [...last12].sort((a, b) => b.net - a.net)[0];
  const summary = yearSkyHtml();
  const chart =
    last12.length > 1
      ? `
    <figure class="card chart-card">
      <figcaption class="card-head">${icon('trendUp')}<h2>${historyMetric === 'net' ? 'К выплате' : 'Налёт'} по месяцам</h2>
        <div class="segmented seg-small" role="tablist">
          <button type="button" role="tab" class="seg${historyMetric === 'net' ? ' active' : ''}" data-metric="net" aria-selected="${historyMetric === 'net'}">Сумма</button>
          <button type="button" role="tab" class="seg${historyMetric === 'hours' ? ' active' : ''}" data-metric="hours" aria-selected="${historyMetric === 'hours'}">Налёт</button>
        </div>
      </figcaption>
      <div class="bars">
        ${last12
          .map(
            (h) => `
          <button class="bar-col" data-open-month="${h.month}" aria-label="${esc(monthLabel(h.month))}: ${fmt(h)}">
            <span class="bar-tip">${esc(monthLabel(h.month))}<b>${fmt(h)}</b></span>
            <span class="bar-area"><span class="bar${h === best && historyMetric === 'net' ? ' best' : ''}" style="height:${Math.max(3, (value(h) / max) * 100).toFixed(1)}%"></span></span>
            <span class="bar-label">${esc(monthLabel(h.month, true))}</span>
          </button>`,
          )
          .join('')}
      </div>
    </figure>`
      : '';

  root.innerHTML = `
    <section class="page">
      <div class="page-head">
        <h1>История</h1>
        ${history.length ? `<p class="muted">${history.length} ${plural(history.length, 'месяц', 'месяца', 'месяцев')} · в среднем ${money(avg)} сум к выплате</p>` : ''}
      </div>
      ${summary}
      ${chart}
      ${
        history.length
          ? `<ul class="history">
          ${history
            .map((h, i) => {
              const prev = history.find((x) => x.month === shiftMonth(h.month, -1));
              const delta = prev ? h.net - prev.net : null;
              return `
            <li class="card history-item">
              <div class="h-main">
                <div class="h-month">${esc(monthLabel(h.month))}</div>
                <div class="muted small">${esc(h.label)}</div>
                ${
                  h.payslipId && account
                    ? `<a class="chip slip-chip" href="${api.payslipUrl(h.payslipId)}" target="_blank" rel="noopener">${icon('receipt')}Расчётный листок</a>`
                    : ''
                }
              </div>
              <div class="h-sum">
                <div class="h-net">${money(h.net)} <span class="cur">сум</span></div>
                <div class="muted small">начислено ${money(h.total)}</div>
                ${
                  delta !== null && Math.abs(delta) >= 1
                    ? `<div class="delta ${delta > 0 ? 'up' : 'down'}">${icon(delta > 0 ? 'trendUp' : 'trendDown')}${delta > 0 ? '+' : '−'}${money(Math.abs(delta))}</div>`
                    : ''
                }
              </div>
              <div class="h-actions">
                <button class="btn small" data-open="${i}">${icon('calc')}Открыть</button>
                <button class="btn small ghost danger" data-del="${i}">${icon('trash')}Удалить</button>
              </div>
            </li>`;
            })
            .join('')}
        </ul>`
          : `<div class="empty card">${icon('history', 'icon empty-icon')}<p>Пока пусто. Посчитайте месяц или загрузите расчётный листок — и нажмите «Сохранить».</p><button class="btn primary" data-go="calc">${icon('calc')}К расчёту</button></div>`
      }
      ${account ? `<div class="card" id="slips"><div class="card-head">${icon('receipt')}<h2>Расчётные листки</h2></div><div class="skeleton"><i></i><i></i><i></i></div></div>` : ''}
    </section>`;
  if (account) loadSlips(root);
  root.querySelectorAll<HTMLButtonElement>('[data-year]').forEach((b) =>
    b.addEventListener('click', () => {
      if (!b.dataset.year) return;
      historyYear = Number(b.dataset.year);
      haptic.tick();
      renderHistory(root);
    }),
  );
  root.querySelectorAll<HTMLButtonElement>('[data-metric]').forEach((b) =>
    b.addEventListener('click', () => {
      historyMetric = b.dataset.metric as 'net' | 'hours';
      renderHistory(root);
    }),
  );

  const openEntry = (h: HistoryEntry) => {
    state = {
      ...state,
      month: h.month,
      norm: h.state.norm,
      periods: structuredClone(h.state.periods),
      extras: structuredClone(h.state.extras ?? []),
      settings: { ...h.state.settings },
      active: 0,
    };
    persist();
    go('calc');
  };
  root.querySelectorAll<HTMLButtonElement>('[data-open]').forEach((b) =>
    b.addEventListener('click', () => openEntry(history[Number(b.dataset.open)])),
  );
  root.querySelectorAll<HTMLButtonElement>('[data-open-month]').forEach((b) =>
    b.addEventListener('click', () => {
      const h = history.find((x) => x.month === b.dataset.openMonth);
      if (h) openEntry(h);
    }),
  );
  root.querySelectorAll<HTMLButtonElement>('[data-del]').forEach((b) =>
    b.addEventListener('click', async () => {
      const h = history[Number(b.dataset.del)];
      if (!(await ask(`Удалить расчёт ${monthFor(h.month)}?`, 'Удалить', true))) return;
      if (account) {
        try {
          await api.deleteMonth(h.month);
        } catch (e) {
          return toast(e instanceof ApiError ? e.message : 'Не удалось удалить');
        }
      }
      history.splice(Number(b.dataset.del), 1);
      saveHistory(history);
      renderHistory(root);
    }),
  );
  $('[data-go=calc]', root)?.addEventListener('click', () => go('calc'));
}

// ---------- profile ----------

// ---------- подписка ----------

const PRO_FEATURES: [string, string, string][] = [
  ['calc', 'Калькулятор налёта и зарплаты', 'оклад, сдельная часть, ночные и праздничные — сколько придёт на руки'],
  ['plane', 'Журнал рейсов', 'каждый рейс отдельно — налёт, ночные, праздничные часы и Dead Head считаются сами до минуты'],
  ['receipt', 'Расчётные листки', 'загрузите PDF — месяц, часы и суммы заполнятся сами, каждая строка будет сверена'],
  ['download', 'PDF-отчёт', 'оформленный расчёт — сохранить или отправить'],
  ['calendar', 'Календарь и отчёт OTP', 'рейсы в календаре телефона, бланк OTP без бумаги'],
];
const FREE_FEATURES = ['История сохранённых месяцев', 'Профиль и бот в Telegram'];

const proTag = () => `<span class="pro-tag">${icon('crown')}Pro</span>`;

const fmtDay = (iso: string) => new Date(iso).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
const daysLeft = (iso: string) => Math.max(0, Math.ceil((new Date(iso).getTime() - Date.now()) / 864e5));

function planLabel(): string {
  if (!account) return 'Войдите';
  if (plan?.admin) return 'Pro · администратор';
  if (plan?.pro && plan.until) {
    const d = daysLeft(plan.until);
    return plan.source === 'trial' ? `Пробный · ${d} ${plural(d, 'день', 'дня', 'дней')}` : `Pro до ${fmtDay(plan.until)}`;
  }
  return 'Бесплатный';
}

function proGate(title: string, text: string): string {
  const days = planInfo?.trialDays ?? 0;
  const cta = !account
    ? `<button class="btn primary" data-pro-register>${icon('sparkle')}${
        days ? `Попробовать ${days} ${plural(days, 'день', 'дня', 'дней')} бесплатно` : 'Зарегистрироваться'
      }</button>
       <button class="btn ghost" data-pro-login>${icon('user')}Войти</button>`
    : `<button class="btn primary" data-pro>${icon('crown')}Оформить Pro</button>`;
  return `
    <div class="card pro-gate">
      <span class="pro-tag big">${icon('crown')}CrewPay Pro</span>
      <h2>${esc(title)}</h2>
      <p class="muted">${esc(text)}</p>
      <ul class="pro-features">
        ${PRO_FEATURES.map(([ic, t, d]) => `<li>${icon(ic)}<span><b>${t}</b> — ${d}</span></li>`).join('')}
      </ul>
      <div class="row-actions">${cta}</div>
    </div>`;
}

/** Сервер ответил «нужен Pro» (подписка закончилась, пока страница была открыта). */
function proExpired(e: unknown): boolean {
  if (!(e instanceof ApiError && e.status === 402)) return false;
  if (plan) plan = { ...plan, pro: false };
  toast('Подписка закончилась — продлите Pro');
  go('pro');
  return true;
}

// Проверка «не робот»: начинается, как только открыта форма регистрации.
let powJob: { promise: Promise<PowSolution>; ctrl: AbortController; issuedAt: number; state: 'work' | 'done' | 'error' } | null = null;

function powStatusHtml(): string {
  const st = powJob?.state ?? 'work';
  if (st === 'done') return `${icon('shield')}<span>Проверка «не робот» пройдена</span>`;
  if (st === 'error') return `${icon('alert')}<span>Проверка не удалась — обновите страницу</span>`;
  return `${icon('refresh', 'icon spin')}<span>Проверяем, что вы не робот…</span>`;
}

function updatePowStatus() {
  const el = $('#pow-status');
  if (el) {
    el.innerHTML = powStatusHtml();
    el.dataset.state = powJob?.state ?? 'work';
  }
}

function startPow() {
  if (powJob && powJob.state !== 'error') return powJob;
  const ctrl = new AbortController();
  const job = { ctrl, issuedAt: Date.now(), state: 'work' as 'work' | 'done' | 'error', promise: null as unknown as Promise<PowSolution> };
  job.promise = api.challenge().then((c: PowChallenge) => {
    job.issuedAt = Date.now();
    return solvePow(c, ctrl.signal);
  });
  job.promise.then(
    () => {
      job.state = 'done';
      if (powJob === job) updatePowStatus();
    },
    () => {
      job.state = 'error';
      if (powJob === job) updatePowStatus();
    },
  );
  powJob = job;
  updatePowStatus();
  return job;
}

function resetPow() {
  powJob?.ctrl.abort();
  powJob = null;
}

/** Сервер не принимает форму быстрее 3 секунд после выдачи задачи — человек так не успевает, менеджер паролей может. */
const MIN_FORM_MS = 3300;

/** Код приглашения из ссылки crewpay.uz/?ref=… — запоминаем до регистрации. */
const REF_KEY = 'crewpay.ref';
function storedRef(): string | null {
  try {
    return localStorage.getItem(REF_KEY);
  } catch {
    return null;
  }
}
function captureRef() {
  const url = new URL(location.href);
  const ref = url.searchParams.get('ref');
  if (!ref) return;
  if (/^[A-Za-z0-9]{4,16}$/.test(ref))
    try {
      localStorage.setItem(REF_KEY, ref);
    } catch {
      /* хранилище недоступно */
    }
  url.searchParams.delete('ref');
  window.history.replaceState(null, '', url.pathname + url.search + url.hash);
}
captureRef();

let referral: Referral | null = null;

function inviteCardBody(): string {
  if (!referral) return '<p class="muted small">Загружаю ссылку…</p>';
  const r = referral;
  return `
    <p class="muted small">Коллега регистрируется по вашей ссылке — после одобрения доступа вам обоим <b>+${r.bonusDays} дней Pro</b>.${
      r.invited ? ` Пришло по ссылке: ${r.invited}, бонус начислен: ${r.rewarded}.` : ''
    }</p>
    <div class="invite-link"><code>${esc(r.url.replace(/^https?:\/\//, ''))}</code></div>
    <div class="row-actions">
      <button class="btn primary" data-action="invite-share">${icon('arrowUpRight')}Поделиться</button>
      <button class="btn ghost" data-action="invite-copy">${icon('copy')}Скопировать</button>
    </div>`;
}

function bindInvite(root: HTMLElement) {
  const card = $('#invite-card', root);
  if (!card) return;
  const fill = () => {
    $('.invite-body', card)!.innerHTML = inviteCardBody();
    const text = 'CrewPay — налёт и зарплата экипажа по Положению, сверка с расчётным листком. Регистрируйся по ссылке — нам обоим по 2 недели Pro.';
    $('[data-action=invite-copy]', card)?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(referral!.url);
        toast('Ссылка скопирована');
      } catch {
        toast(referral!.url);
      }
    });
    $('[data-action=invite-share]', card)?.addEventListener('click', async () => {
      const url = referral!.url;
      if (navigator.share) {
        try {
          await navigator.share({ title: 'CrewPay', text, url });
        } catch {
          /* отменено */
        }
        return;
      }
      const share = `https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(text)}`;
      const tg = telegramApp();
      if (tg?.openLink) tg.openLink(share);
      else window.open(share, '_blank', 'noopener');
    });
  };
  if (referral) return fill();
  api
    .referral()
    .then((r) => {
      referral = r;
      if (card.isConnected) fill();
    })
    .catch(() => card.remove());
}

// ---------- календарь рейсов ----------

let calendar: CalendarLinks | null = null;

function calendarCardBody(): string {
  if (!calendar) return '<p class="muted small">Загружаю ссылку…</p>';
  return `
    <p class="muted small">Рейсы из журнала сами появятся в календаре телефона и будут обновляться. У рейсов из ростера — время вылета и напоминание за 3 часа, остальные — на весь день.</p>
    <div class="row-actions">
      <a class="btn primary" href="${esc(calendar.webcal)}">${icon('calendar')}iPhone / Mac</a>
      <a class="btn" href="${esc(calendar.google)}" target="_blank" rel="noopener">${icon('arrowUpRight')}Google Календарь</a>
    </div>
    <div class="row-actions">
      <button class="btn ghost" data-action="cal-copy">${icon('copy')}Скопировать ссылку</button>
      <button class="btn ghost" data-action="cal-reset">${icon('refresh')}Новая ссылка</button>
    </div>
    <p class="field-hint">Ссылка личная — не пересылайте её. Если отправили по ошибке, нажмите «Новая ссылка»: старая перестанет работать.</p>`;
}

function bindCalendar(root: HTMLElement) {
  const card = $('#calendar-card', root);
  if (!card) return;
  const fill = () => {
    $('.calendar-body', card)!.innerHTML = calendarCardBody();
    $('[data-action=cal-copy]', card)?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(calendar!.url);
        toast('Ссылка скопирована');
      } catch {
        toast(calendar!.url);
      }
    });
    $('[data-action=cal-reset]', card)?.addEventListener('click', async () => {
      if (!(await ask('Старая ссылка перестанет работать — календарь, подписанный по ней, надо будет подключить заново.', 'Сменить ссылку', true))) return;
      try {
        calendar = await api.calendarReset();
        fill();
        toast('Новая ссылка готова');
      } catch {
        toast('Не удалось — нет связи с сервером');
      }
    });
  };
  if (calendar) return fill();
  api
    .calendar()
    .then((r) => {
      calendar = r;
      if (card.isConnected) fill();
    })
    .catch(() => card.remove());
}

async function registerWithPow(body: { email: string; password: string; name: string; website: string; accept: boolean }, retry = true): Promise<void> {
  const job = startPow();
  const captcha = await job.promise;
  const wait = job.issuedAt + MIN_FORM_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  powJob = null; // решение одноразовое
  try {
    await api.register({ ...body, captcha, ref: storedRef() ?? undefined });
    try {
      localStorage.removeItem(REF_KEY);
    } catch {
      /* хранилище недоступно */
    }
  } catch (e) {
    // Задача устарела (вкладка была открыта долго) — одна попытка с новой.
    if (retry && e instanceof ApiError && e.code === 'captcha' && !body.website) return registerWithPow(body, false);
    throw e;
  }
}

let adminQuery = '';

/** Возврат со страницы оплаты: ?paid=<номер заказа>. Ждём подтверждения от платёжной системы. */
let payWait: { id: number; order: PayOrder | null; timedOut: boolean } | null = null;

const PROVIDER_LABEL: Record<PayProvider, string> = { payme: 'Payme', click: 'Click' };

async function watchPayment(id: number) {
  payWait = { id, order: null, timedOut: false };
  const started = Date.now();
  while (payWait?.id === id) {
    try {
      const r = await api.order(id);
      payWait.order = r.order;
      if (r.order.status === 'paid') {
        await loadAccount();
        toast('Оплата прошла — Pro активен');
        if (view === 'pro') renderPro($('#view')!);
        return;
      }
      if (r.order.status === 'cancelled') break;
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.status === 401)) {
        payWait = null;
        break;
      }
    }
    if (Date.now() - started > 5 * 60_000) {
      payWait.timedOut = true;
      break;
    }
    if (view === 'pro') renderPro($('#view')!);
    await new Promise((r) => setTimeout(r, 2500));
  }
  if (view === 'pro') renderPro($('#view')!);
}

function payWaitHtml(): string {
  if (!payWait) return '';
  const o = payWait.order;
  if (o?.status === 'paid')
    return `<div class="card pay-status ok">${icon('check')}<div><b>Оплата получена</b><span class="muted small">Заказ №${o.id} · Pro на ${o.months} ${plural(o.months, 'месяц', 'месяца', 'месяцев')} · ${PROVIDER_LABEL[o.provider]}</span></div></div>`;
  if (o?.status === 'cancelled')
    return `<div class="card pay-status bad">${icon('alert')}<div><b>Оплата не прошла</b><span class="muted small">Заказ №${o.id} отменён — деньги не списаны. Можно попробовать ещё раз.</span></div></div>`;
  if (payWait.timedOut)
    return `<div class="card pay-status">${icon('clock')}<div><b>Ждём подтверждения</b><span class="muted small">Заказ №${payWait.id}. Если деньги списались, Pro включится автоматически — обновите страницу через пару минут.</span></div></div>`;
  return `<div class="card pay-status">${icon('refresh', 'icon spin')}<div><b>Проверяем оплату…</b><span class="muted small">Заказ №${payWait.id} — обычно это несколько секунд.</span></div></div>`;
}

function renderPro(root: HTMLElement) {
  if (serverUp && !planInfo)
    api
      .planInfo()
      .then((i) => {
        planInfo = i;
        if (view === 'pro') renderPro($('#view')!);
      })
      .catch(() => {});
  const info = planInfo ?? { price: 0, trialDays: 0, terms: [1, 3, 6, 12], contactUrl: '' };
  const price = (m: number) => (info.price ? `${num(info.price * m)} сум` : '');

  let status: string;
  if (!serverUp) status = `<p class="muted">Подписка оформляется на сайте, когда есть интернет.</p>`;
  else if (!account)
    status = `<p class="muted">Войдите или зарегистрируйтесь${
      info.trialDays ? ` — первые ${info.trialDays} ${plural(info.trialDays, 'день', 'дня', 'дней')} Pro бесплатно` : ''
    }.</p>
      <div class="row-actions">
        <button class="btn primary" data-pro-register>${icon('sparkle')}Регистрация</button>
        <button class="btn ghost" data-pro-login>${icon('user')}Войти</button>
      </div>`;
  else if (plan?.admin) status = `<p class="plan-now ok">${icon('shield')}Администратор · Pro без ограничений</p>`;
  else if (plan?.pro && plan.until)
    status = `<p class="plan-now ok">${icon('check')}${
      plan.source === 'trial'
        ? `Пробный период · осталось ${daysLeft(plan.until)} ${plural(daysLeft(plan.until), 'день', 'дня', 'дней')}`
        : 'Pro активен'
    } <span class="muted">до ${fmtDay(plan.until)}</span></p>`;
  else
    status = `<p class="plan-now">${icon('info')}Бесплатный план${
      plan?.until ? ` <span class="muted">Pro закончился ${fmtDay(plan.until)}</span>` : ''
    }</p>`;

  const terms = info.terms.length ? info.terms : [1, 3, 6, 12];
  const providers = info.providers ?? [];
  const requestCard =
    account && !plan?.admin && providers.length && !proRequest
      ? `
      <form class="card" id="pay-form">
        <div class="card-head">${icon('crown')}<h2>${plan?.pro ? 'Продлить Pro' : 'Оформить Pro'}</h2></div>
        <div class="terms" role="radiogroup" aria-label="Срок">
          ${terms
            .map(
              (m, i) => `
            <label class="term">
              <input type="radio" name="months" value="${m}" ${i === 0 ? 'checked' : ''} />
              <span class="term-box"><b>${m} ${plural(m, 'месяц', 'месяца', 'месяцев')}</b><span>${price(m)}</span></span>
            </label>`,
            )
            .join('')}
        </div>
        <div class="pay-buttons">
          ${providers
            .map((pv) => `<button class="btn pay-btn pay-${pv}" type="submit" data-provider="${pv}">${icon('wallet')}Оплатить через ${PROVIDER_LABEL[pv]}</button>`)
            .join('')}
        </div>
        <p class="field-hint">Откроется страница ${providers.map((pv) => PROVIDER_LABEL[pv]).join(' или ')}. После оплаты Pro включится сам${
          plan?.pro ? ' и продлится от текущей даты окончания' : ''
        }.</p>
      </form>`
      : account && !plan?.admin
      ? proRequest
        ? `
      <div class="card">
        <div class="card-head">${icon('clock')}<h2>Заявка отправлена</h2></div>
        <p>Pro на ${proRequest.months} ${plural(proRequest.months, 'месяц', 'месяца', 'месяцев')}${
          info.price ? ` · <b>${price(proRequest.months)}</b>` : ''
        } · ${fmtDay(proRequest.createdAt)}</p>
        <p class="muted small">Мы свяжемся с вами для оплаты${
          info.contactUrl ? ' или напишите сами' : ''
        }. После оплаты Pro включится в аккаунте — обновите страницу.</p>
        <div class="row-actions">
          ${info.contactUrl ? `<a class="btn primary" href="${esc(info.contactUrl)}" target="_blank" rel="noopener">${icon('arrowUpRight')}Написать об оплате</a>` : ''}
          <button class="btn ghost danger" data-action="cancel-request">${icon('x')}Отменить заявку</button>
        </div>
      </div>`
        : `
      <form class="card" id="pro-form">
        <div class="card-head">${icon('crown')}<h2>${plan?.pro ? 'Продлить Pro' : 'Оформить Pro'}</h2></div>
        <div class="terms" role="radiogroup" aria-label="Срок">
          ${terms
            .map(
              (m, i) => `
            <label class="term">
              <input type="radio" name="months" value="${m}" ${i === 0 ? 'checked' : ''} />
              <span class="term-box"><b>${m} ${plural(m, 'месяц', 'месяца', 'месяцев')}</b>${info.price ? `<span>${price(m)}</span>` : ''}</span>
            </label>`,
            )
            .join('')}
        </div>
        <div class="field">
          <label class="field-label" for="pro-note">${icon('info')}<span>Как с вами связаться</span></label>
          <input id="pro-note" name="note" type="text" maxlength="300" placeholder="Telegram или телефон" autocomplete="tel" />
          <span class="field-hint">Пришлём реквизиты для оплаты. После оплаты Pro включится в аккаунте.</span>
        </div>
        <div class="form-actions"><button class="btn primary" type="submit">${icon('crown')}Отправить заявку</button></div>
      </form>`
      : '';

  const adminCard = plan?.admin
    ? `
      <div class="card" id="admin-card">
        <div class="card-head">${icon('shield')}<h2>Пользователи и доступ</h2></div>
        <form class="admin-grant" id="grant-form">
          <input name="email" type="email" required placeholder="email пользователя" aria-label="Email" />
          <select name="months" aria-label="Срок">
            ${[1, 3, 6, 12].map((m) => `<option value="${m}">+${m} мес.</option>`).join('')}
            <option value="0">Отключить Pro</option>
          </select>
          <button class="btn primary" type="submit">Применить</button>
        </form>
        <div id="admin-body"><div class="skeleton"><i></i><i></i><i></i></div></div>
      </div>`
    : '';

  root.innerHTML = `
    <section class="page pro-page">
      <div class="page-head">
        <h1>Подписка</h1>
        ${status}
      </div>
      ${payWaitHtml()}
      <div class="plans">
        <div class="card plan-card">
          <h2>Бесплатно</h2>
          <ul class="plan-list">${FREE_FEATURES.map((f) => `<li>${icon('check')}${f}</li>`).join('')}</ul>
        </div>
        <div class="card plan-card pro">
          <h2>${icon('crown')}Pro${info.price ? ` <span class="plan-price">${num(info.price)} сум<span>/мес</span></span>` : ''}</h2>
          <ul class="plan-list">
            <li>${icon('check')}Всё бесплатное</li>
            ${PRO_FEATURES.map(([ic, t, d]) => `<li>${icon(ic)}<span><b>${t}</b> — ${d}</span></li>`).join('')}
          </ul>
        </div>
      </div>
      ${requestCard}
      ${adminCard}
    </section>`;

  $<HTMLFormElement>('#pay-form', root)?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target as HTMLFormElement;
    const btn = (e.submitter as HTMLButtonElement | null) ?? $<HTMLButtonElement>('[data-provider]', form)!;
    const provider = btn.dataset.provider as PayProvider;
    const months = Number(new FormData(form).get('months'));
    form.querySelectorAll('button').forEach((b) => (b.disabled = true));
    const label = btn.innerHTML;
    btn.innerHTML = `${icon('refresh', 'icon spin')}Открываю ${PROVIDER_LABEL[provider]}…`;
    try {
      const { url } = await api.checkout(provider, months);
      window.location.href = url;
    } catch (ex) {
      form.querySelectorAll('button').forEach((b) => (b.disabled = false));
      btn.innerHTML = label;
      toast(ex instanceof ApiError ? ex.message : 'Сервер недоступен');
    }
  });
  $<HTMLFormElement>('#pro-form', root)?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target as HTMLFormElement);
    const btn = $<HTMLButtonElement>('#pro-form [type=submit]', root)!;
    btn.disabled = true;
    try {
      proRequest = (await api.requestPro(Number(fd.get('months')), String(fd.get('note') ?? '').trim())).request;
      toast('Заявка отправлена');
      renderPro(root);
    } catch (ex) {
      btn.disabled = false;
      toast(ex instanceof ApiError ? ex.message : 'Сервер недоступен');
    }
  });
  $('[data-action=cancel-request]', root)?.addEventListener('click', async () => {
    if (!(await ask('Отменить заявку на Pro?', 'Отменить заявку', true))) return;
    try {
      await api.cancelProRequest();
      proRequest = null;
      renderPro(root);
    } catch (ex) {
      toast(ex instanceof ApiError ? ex.message : 'Сервер недоступен');
    }
  });
  if (plan?.admin) bindAdmin(root);
}

function bindAdmin(root: HTMLElement) {
  const body = $('#admin-body', root)!;
  const grant = async (email: string, months: number) => {
    try {
      const r = await api.adminGrant(email, months);
      toast(months ? `${r.email}: Pro до ${fmtDay(r.plan.until!)}` : `${r.email}: Pro отключён`);
      if (account && r.email === account.email) await loadAccount();
      load();
    } catch (ex) {
      toast(ex instanceof ApiError ? ex.message : 'Сервер недоступен');
    }
  };
  const setAccess = async (email: string, status: 'active' | 'blocked') => {
    if (status === 'blocked' && !(await ask(`Закрыть доступ для ${email}? Пользователь выйдет на всех устройствах.`, 'Закрыть доступ', true))) return;
    try {
      const r = await api.adminAccess(email, status);
      toast(
        r.access === 'active'
          ? `${r.email}: доступ открыт${r.plan.pro && r.plan.source === 'trial' ? ', пробный Pro включён' : ''}`
          : `${r.email}: доступ закрыт`,
      );
      load();
    } catch (ex) {
      toast(ex instanceof ApiError ? ex.message : 'Сервер недоступен');
    }
  };
  const load = async () => {
    try {
      const { requests, pending, users, stats } = await api.adminSubscriptions(adminQuery);
      body.innerHTML = `
        ${
          stats
            ? `<div class="admin-stats">${(
                [
                  ['Пользователей', stats.total, `+${stats.week} за неделю`],
                  ['С доступом', stats.active, `${stats.telegram} в Telegram`],
                  ['Pro сейчас', stats.pro, `${stats.paid} оплачено`],
                  ['Считали за 30 дней', stats.monthsActive, 'сохраняли месяц'],
                ] as [string, number, string][]
              )
                .map(([l, v, sub]) => `<div><span class="muted small">${l}</span><b>${v}</b><small class="muted">${sub}</small></div>`)
                .join('')}</div>`
            : ''
        }
        <h3 class="admin-h">Ждут доступа${pending.length ? ` · ${pending.length}` : ''}</h3>
        ${
          pending.length
            ? `<ul class="admin-list">${pending
                .map(
                  (u) => `
              <li class="pending">
                <div><b>${esc(u.email)}</b>${u.name ? ` · ${esc(u.name)}` : ''}<br />
                  <span class="muted small">заявка от ${fmtDay(u.createdAt)}</span></div>
                <div class="admin-actions">
                  <button class="btn small primary" data-access="${esc(u.email)}" data-status="active">Открыть доступ</button>
                  <button class="btn small ghost" data-access="${esc(u.email)}" data-status="blocked">Отклонить</button>
                </div>
              </li>`,
                )
                .join('')}</ul>`
            : '<p class="muted small">Новых регистраций нет.</p>'
        }
        <h3 class="admin-h">Заявки на Pro${requests.length ? ` · ${requests.length}` : ''}</h3>
        ${
          requests.length
            ? `<ul class="admin-list">${requests
                .map(
                  (r) => `
              <li>
                <div><b>${esc(r.email)}</b>${r.name ? ` · ${esc(r.name)}` : ''}<br />
                  <span class="muted small">${r.months} мес. · ${fmtDay(r.createdAt)}${r.note ? ` · ${esc(r.note)}` : ''}</span></div>
                <div class="admin-actions">
                  <button class="btn small primary" data-grant="${esc(r.email)}" data-months="${r.months}">Выдать ${r.months} мес.</button>
                  <button class="btn small ghost" data-reject="${r.id}">Отклонить</button>
                </div>
              </li>`,
                )
                .join('')}</ul>`
            : '<p class="muted small">Новых заявок нет.</p>'
        }
        <h3 class="admin-h">Пользователи</h3>
        <input class="admin-search" id="admin-q" type="search" placeholder="Поиск по email или имени" value="${esc(adminQuery)}" />
        <ul class="admin-list">${users
          .map(
            (u) => `
          <li>
            <div><b>${esc(u.email)}</b>${u.name ? ` · ${esc(u.name)}` : ''}<br />
              <span class="muted small">${
                u.plan.admin
                  ? 'администратор'
                  : u.access === 'pending'
                    ? 'ждёт доступа'
                    : u.access === 'blocked'
                      ? 'доступ закрыт'
                      : u.plan.pro && u.plan.until
                        ? `${u.plan.source === 'trial' ? 'пробный Pro' : 'Pro'} до ${fmtDay(u.plan.until)}`
                        : 'доступ открыт · без Pro'
              } · с ${fmtDay(u.createdAt)}</span></div>
            ${
              u.plan.admin
                ? ''
                : `<div class="admin-actions">
                    <button class="btn small ghost" data-reset="${esc(u.email)}" title="Сбросить пароль">${icon('key')}<span class="hide-sm">Пароль</span></button>${
                    u.access === 'active'
                      ? `<button class="btn small ghost danger" data-access="${esc(u.email)}" data-status="blocked">Закрыть доступ</button>`
                      : `<button class="btn small" data-access="${esc(u.email)}" data-status="active">Открыть доступ</button>`
                  }</div>`
            }
          </li>`,
          )
          .join('')}</ul>`;
      body.querySelectorAll<HTMLButtonElement>('[data-grant]').forEach((b) =>
        b.addEventListener('click', () => grant(b.dataset.grant!, Number(b.dataset.months))),
      );
      body.querySelectorAll<HTMLButtonElement>('[data-reset]').forEach((b) =>
        b.addEventListener('click', async () => {
          const email = b.dataset.reset!;
          if (!(await ask(`Сбросить пароль для ${email}? Старый перестанет работать, пользователь выйдет на всех устройствах.`, 'Сбросить', true))) return;
          try {
            const r = await api.adminResetPassword(email);
            showTempPassword(r.email, r.password);
          } catch (ex) {
            toast(ex instanceof ApiError ? ex.message : 'Сервер недоступен');
          }
        }),
      );
      body.querySelectorAll<HTMLButtonElement>('[data-access]').forEach((b) =>
        b.addEventListener('click', () => setAccess(b.dataset.access!, b.dataset.status as 'active' | 'blocked')),
      );
      body.querySelectorAll<HTMLButtonElement>('[data-reject]').forEach((b) =>
        b.addEventListener('click', async () => {
          await api.adminReject(b.dataset.reject!).catch(() => toast('Сервер недоступен'));
          load();
        }),
      );
      let t = 0;
      $<HTMLInputElement>('#admin-q', body)!.addEventListener('input', (e) => {
        adminQuery = (e.target as HTMLInputElement).value;
        clearTimeout(t);
        t = window.setTimeout(async () => {
          await load();
          const q = $<HTMLInputElement>('#admin-q', body);
          q?.focus();
          q?.setSelectionRange(q.value.length, q.value.length);
        }, 350);
      });
    } catch (ex) {
      body.innerHTML = `<p class="form-error">${esc(ex instanceof ApiError ? ex.message : 'Сервер недоступен')}</p>`;
    }
  };
  $<HTMLFormElement>('#grant-form', root)!.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target as HTMLFormElement);
    const months = Number(fd.get('months'));
    const email = String(fd.get('email') ?? '').trim();
    if (!months && !(await ask(`Отключить Pro у ${email}?`, 'Отключить', true))) return;
    await grant(email, months);
  });
  load();
}

// ---------- доступ ----------

/** Всё, кроме страницы условий, закрыто до решения администратора. */
function renderGate(root: HTMLElement) {
  if (access === 'guest' && demoOn) return renderDemo(root);
  let body: string;
  if (access === 'pending')
    body = `
      <div class="card gate-card">
        <div class="gate-icon">${icon('clock')}</div>
        <h2>Заявка отправлена</h2>
        <p class="muted">Вы зарегистрированы как <b>${esc(account?.email ?? '')}</b>. Администратор проверит заявку и откроет доступ — обычно в течение дня.</p>
        <div class="row-actions">
          <button class="btn primary" data-gate="refresh">${icon('refresh')}Проверить доступ</button>
          <button class="btn ghost" data-gate="logout">${icon('logout')}Выйти</button>
        </div>
      </div>`;
  else if (access === 'blocked')
    body = `
      <div class="card gate-card">
        <div class="gate-icon danger">${icon('lock')}</div>
        <h2>Доступ закрыт</h2>
        <p class="muted">Администратор закрыл доступ для <b>${esc(account?.email ?? '')}</b>. Если это ошибка — напишите по контактам на странице условий.</p>
        <div class="row-actions">
          <button class="btn" data-view="legal">${icon('info')}Контакты</button>
          <button class="btn ghost" data-gate="logout">${icon('logout')}Выйти</button>
        </div>
      </div>`;
  else if (access === 'offline')
    body = `
      <div class="card gate-card">
        <div class="gate-icon">${icon('alert')}</div>
        <h2>Нет связи с сервером</h2>
        <p class="muted">Проверьте интернет и попробуйте ещё раз. Без связи приложение работает, только если доступ уже был открыт на этом устройстве.</p>
        <div class="row-actions"><button class="btn primary" data-gate="reload">${icon('refresh')}Повторить</button></div>
      </div>`;
  else body = authCardHtml();

  const guest = access === 'guest';
  root.innerHTML = `
    <section class="page gate${guest ? ' landing' : ''}">
      ${
        guest
          ? `<div class="gate-hero sky land-sky" style="--dawn-x:34%">
        <h1>Сколько придёт за&nbsp;месяц&nbsp;— до&nbsp;сума</h1>
        <p>Калькулятор налёта и зарплаты для пилотов и бортпроводников: рейсы, ночные и праздничные часы, сверка расчётного листка.</p>
        <button type="button" class="btn btn-sky" data-demo>${icon('eye')}Посмотреть на примере</button>
        <div class="sky-legend" aria-hidden="true"><span class="tag-sky">ночь <b>28:10</b> из 82:30 — 34&nbsp;%</span><span class="tag-sky day">день <b>54:20</b></span></div>
        <div class="horizon" aria-hidden="true"></div>
      </div>`
          : `<div class="gate-hero">
        ${logoMark(56)}
        <h1>Расчёт налёта и&nbsp;оплаты для экипажа</h1>
        <p class="muted">Сервис для личных справочных расчётов.</p>
      </div>`
      }
      ${body}
      ${guest ? landingHtml() : ''}
      <p class="gate-legal small muted">Расчёты носят справочный характер и не являются официальным документом.
        <button class="link" data-view="legal">Условия и контакты</button></p>
    </section>`;

  if (access === 'guest') bindAuth(root);
  $('[data-demo]', root)?.addEventListener('click', () => {
    demoOn = true;
    haptic.tap();
    renderView();
    window.scrollTo({ top: 0 });
  });
  $('[data-land-register]', root)?.addEventListener('click', () => {
    authMode = 'register';
    renderView();
    window.scrollTo({ top: 0, behavior: reducedMotion() ? 'auto' : 'smooth' });
    $<HTMLInputElement>('#a-email')?.focus({ preventScroll: true });
  });
  $('[data-gate=refresh]', root)?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    await loadAccount();
    if (access === 'active') toast('Доступ открыт');
    else toast('Пока ждём решения администратора');
    renderShell();
  });
  $('[data-gate=reload]', root)?.addEventListener('click', () => location.reload());
  $('[data-gate=logout]', root)?.addEventListener('click', async () => {
    try {
      await api.logout();
    } catch {
      /* всё равно выходим */
    }
    account = null;
    referral = null;
    calendar = null;
    plan = null;
    proRequest = null;
    access = 'guest';
    authMode = 'login';
    rememberPlan();
    forgetAccess();
    renderShell();
  });
}

// ---------- страница для гостей ----------

const LANDING_FEATURES: [string, string, string][] = [
  ['plane', 'Рейсы за пару нажатий', 'Маршрут и время — ночные, праздничные часы и Dead Head посчитаются сами. Или загрузите скриншоты ростера Meridian.'],
  ['wallet', 'Сумма на руки', 'Оклад, сдельная часть и налоги по должности и типу ВС — сколько придёт и когда.'],
  ['receipt', 'Сверка листка', 'Загрузите PDF расчётного листка — CrewPay сверит каждую строку и покажет расхождения.'],
  ['send', 'Всё в Telegram', 'Бот и мини-приложение: рейс прямо из Telegram, итог месяца, работает даже без сети.'],
  ['calendar', 'Календарь и отчёты', 'Рейсы в календаре телефона, PDF-отчёт за месяц, бланк OTP для бригадиров.'],
  ['history', 'История и годовой итог', 'Все месяцы в одном месте: налёт, суммы, лучший месяц года.'],
];

// ---------- демо для гостя: выдуманный месяц, без ставок и без сервера ----------

let demoOn = false;

const DEMO_FLIGHTS: [number, string, string, string, boolean][] = [
  [2, 'TAS-DXB', '3:40', '1:10', false],
  [2, 'DXB-TAS', '3:15', '2:05', false],
  [5, 'TAS-IST', '5:20', '0:00', false],
  [6, 'IST-TAS', '4:55', '3:30', false],
  [10, 'TAS-SVO', '4:10', '0:40', true],
  [11, 'SVO-TAS', '3:55', '3:10', false],
  [15, 'TAS-ICN', '6:20', '2:50', false],
  [16, 'ICN-TAS', '7:05', '4:20', false],
  [21, 'TAS-ALA', '1:35', '0:00', false],
  [21, 'ALA-TAS', '1:30', '1:05', false],
];

function renderDemo(root: HTMLElement) {
  const now = new Date();
  const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const fl = DEMO_FLIGHTS.map(([d, route, block, night, dh], i) => ({
    id: `demo${i}`,
    date: `${ym}-${String(d).padStart(2, '0')}`,
    route,
    block,
    night,
    duty: '',
    dh,
  }));
  const flown = fl.filter((f) => !f.dh);
  const total = flown.reduce((a, f) => a + parseDuration(f.block), 0);
  const night = flown.reduce((a, f) => a + parseDuration(f.night), 0);
  const dhMin = fl.filter((f) => f.dh).reduce((a, f) => a + parseDuration(f.block), 0);
  const share = total ? night / total : 0;
  const dm = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;
  root.innerHTML = `
    <section class="page demo-page">
      <h1 class="sr-only">Пример CrewPay</h1>
      <div class="sky sky-month" style="--dawn-x:${(share * 100).toFixed(1)}%">
        <div class="sky-nav">
          <button class="icon-btn" data-demo-exit aria-label="Назад">${icon('chevron', 'icon rot90')}</button>
          <b>${esc(monthLabel(ym))}</b>
          <span class="demo-tag">пример</span>
        </div>
        <div class="sky-lbl"><span>К выплате ${esc(monthFor(ym))}</span></div>
        <div class="sky-sum">${skySum(18_640_250)}</div>
        <div class="sky-dates">выдуманный командир ВС · <b>${fl.length} рейсов</b></div>
        <div class="sky-legend">
          <span class="tag-sky">ночь <b>${formatDuration(night)}</b> из ${formatDuration(total)} — ${Math.round(share * 100)}&nbsp;%</span>
          <span class="tag-sky day">день <b>${formatDuration(total - night)}</b></span>
        </div>
        <div class="horizon" aria-hidden="true"></div>
      </div>

      <div class="card">
        <div class="ft-grid">
          <div class="ft-tile main"><span class="ft-label">${icon('plane')}Налёт</span><b>${formatDuration(total)}</b></div>
          <div class="ft-tile"><span class="ft-label">${icon('moon')}Ночные</span><b>${formatDuration(night)}</b></div>
          <div class="ft-tile"><span class="ft-label">${icon('plane')}DH</span><b>${formatDuration(dhMin)}</b></div>
        </div>
      </div>

      <div class="card">
        <div class="card-head">${icon('plane')}<h2>Журнал</h2><span class="muted small head-note">${fl.length} рейсов</span></div>
        <ul class="quick-list">${fl
          .map(
            (f) => `<li class="flight quick-flight${f.dh ? ' is-dh' : ''}">
              <span class="qf-date">${dm(f.date)}</span>
              <b class="qf-route">${f.dh ? 'DH ' : ''}${esc(f.route)}</b>
              <span class="qf-time">${esc(f.block)}${parseDuration(f.night) > 0 ? `<small>ночь ${esc(f.night)}</small>` : ''}</span>
              ${miniHorizon(f)}
            </li>`,
          )
          .join('')}</ul>
      </div>

      <div class="card demo-cta">
        <h2>Так будет выглядеть ваш месяц</h2>
        <p class="muted">Рейсы — после полёта, в боте или скриншотом ростера. Налёт, ночные, сумма к выплате и сроки выплат посчитаются сами, по вашей должности и ставке.</p>
        <button class="btn primary" data-demo-register>${icon('sparkle')}${planInfo?.trialDays ? `Попробовать ${planInfo.trialDays} ${plural(planInfo.trialDays, 'день', 'дня', 'дней')} бесплатно` : 'Зарегистрироваться'}</button>
        <p class="muted small">Все имена, рейсы и суммы на этой странице выдуманы.</p>
      </div>
    </section>`;
  const exit = (register: boolean) => {
    demoOn = false;
    if (register) authMode = 'register';
    renderView();
    window.scrollTo({ top: 0, behavior: reducedMotion() ? 'auto' : 'smooth' });
  };
  $('[data-demo-exit]', root)?.addEventListener('click', () => exit(false));
  $('[data-demo-register]', root)?.addEventListener('click', () => exit(true));
}

function landingHtml(): string {
  const days = planInfo?.trialDays ?? 0;
  const bot = planInfo?.bot;
  const faq: [string, string][] = [
    ['Это официальный расчёт?', 'Нет. CrewPay — независимый помощник для личной проверки. Официальны только документы работодателя.'],
    ['Кто видит мои данные?', 'Только вы. Данные не передаются работодателю и третьим лицам, пароль хранится в виде хеша.'],
    [
      'Сколько стоит?',
      `${days ? `Первые ${days} ${plural(days, 'день', 'дня', 'дней')} — бесплатно, со всеми функциями. ` : ''}${
        planInfo?.price ? `Дальше — ${num(planInfo.price)} сум в месяц.` : 'Стоимость — на странице подписки.'
      }`,
    ],
    ['Подойдёт моей должности?', 'Пилоты (КВС, второй пилот, инструкторы) и бортпроводники (бригадир, инструктор, бортпроводник) — все типы ВС.'],
  ];
  return `
    <div class="landing-grid">
      ${LANDING_FEATURES.map(([ic, t, d]) => `<div class="card land-feat"><span class="land-ic">${icon(ic)}</span><h2>${t}</h2><p class="muted">${d}</p></div>`).join('')}
    </div>
    <div class="card land-steps">
      <h2>Как это работает</h2>
      <ol>
        <li><b>Регистрация</b><span class="muted">email и пароль — минута.</span></li>
        <li><b>Рейсы</b><span class="muted">вводите после полёта, в боте или скриншотом ростера.</span></li>
        <li><b>Результат</b><span class="muted">сумма к выплате, даты выплат и сверка с листком.</span></li>
      </ol>
      ${
        days
          ? `<button class="btn primary" data-land-register>${icon('sparkle')}Попробовать ${days} ${plural(days, 'день', 'дня', 'дней')} бесплатно</button>`
          : `<button class="btn primary" data-land-register>${icon('sparkle')}Зарегистрироваться</button>`
      }
    </div>
    ${
      bot
        ? `<a class="card to-calc land-bot" href="https://t.me/${esc(bot)}" target="_blank" rel="noopener"><span>${icon('send')}<span>Бот в Telegram — @${esc(bot)}</span></span>${icon('chevron', 'icon rot-90')}</a>`
        : ''
    }
    <div class="card land-faq">
      <h2>Вопросы</h2>
      ${faq.map(([q, a]) => `<details><summary>${q}</summary><p class="muted">${esc(a)}</p></details>`).join('')}
    </div>`;
}

// ---------- условия и контакты ----------

const LEGAL_DATE = '5 октября 2026 г.';

function renderLegal(root: HTMLElement) {
  const l = planInfo?.legal ?? {};
  const price = planInfo?.price ? `${num(planInfo.price)} сум в месяц` : 'указана на странице «Подписка»';
  const tg = (l.telegram ?? '').replace(/^@/, '');
  const contacts = [
    l.email ? `<li>${icon('info')}<span>Email: <a href="mailto:${esc(l.email)}">${esc(l.email)}</a></span></li>` : '',
    tg ? `<li>${icon('arrowUpRight')}<span>Telegram: <a href="https://t.me/${esc(tg)}" target="_blank" rel="noopener">@${esc(tg)}</a></span></li>` : '',
    l.phone ? `<li>${icon('user')}<span>Телефон: <a href="tel:${esc(l.phone.replace(/[^\d+]/g, ''))}">${esc(l.phone)}</a></span></li>` : '',
    `<li>${icon('arrowUpRight')}<span>Сайт разработчика: <a href="${CREDIT_URL}" target="_blank" rel="noopener">boldstudio.uz</a></span></li>`,
  ].join('');
  const sec = (n: number, title: string, body: string) => `<section class="legal-sec"><h2><span>${n}</span>${title}</h2>${body}</section>`;

  root.innerHTML = `
    <article class="page legal">
      <div class="page-head">
        <h1>Условия использования и контакты</h1>
        <p class="muted">Публичная оферта и политика обработки данных сервиса CrewPay (crewpay.uz). Редакция от ${LEGAL_DATE}</p>
      </div>

      <div class="card legal-key">
        ${icon('shield')}
        <p><b>Главное.</b> CrewPay — независимый вспомогательный калькулятор для личных справочных расчётов. Он не является официальным
        ресурсом какой-либо авиакомпании или работодателя, не связан с ними и не действует от их имени. Все расчёты ориентировочные
        и <b>не являются официальным документом</b>: размер оплаты определяет только работодатель.</p>
      </div>

      <div class="card legal-body">
        ${sec(1, 'Термины', `
          <p><b>Сервис</b> — сайт crewpay.uz и его функции. <b>Администратор</b> — лицо, которое управляет Сервисом (сведения — в разделе «Контакты и реквизиты»).
          <b>Пользователь</b> — лицо, зарегистрировавшееся в Сервисе. <b>Pro</b> — платный набор функций.</p>`)}
        ${sec(2, 'Справочный характер расчётов', `
          <p>Сервис помогает пользователю самостоятельно оценить налёт часов и ориентировочную оплату труда по данным, которые пользователь вводит сам.
          Результаты носят исключительно информационный характер и не являются расчётным листком, бухгалтерским, кадровым, налоговым
          или иным официальным документом, а также не могут служить основанием для требований к работодателю или третьим лицам.</p>
          <p>Справочные значения (ставки, коэффициенты, нормы) могут быть неполными, устаревшими или отличаться от действующих у конкретного
          работодателя. Пользователь самостоятельно проверяет их и результаты расчётов. Официальными являются только документы работодателя.</p>`)}
        ${sec(3, 'Регистрация и доступ', `
          <p>Регистрация не гарантирует доступ. Администратор по своему усмотрению открывает, ограничивает или закрывает доступ к Сервису
          и отдельным функциям, в том числе без объяснения причин. Сервис предназначен для личного использования; аккаунт нельзя передавать
          другим лицам. Пользователь не распространяет сведения, полученные в Сервисе, и сам отвечает за соблюдение своих обязательств
          перед работодателем, включая обязательства о конфиденциальности.</p>`)}
        ${sec(4, 'Документы пользователя', `
          <p>Пользователь загружает только собственные документы (например, свой расчётный листок) и подтверждает, что вправе это делать.
          Сервис использует загруженные файлы только для расчётов и сверки по просьбе самого пользователя и не передаёт их третьим лицам.
          Пользователь может удалить загруженный листок в любой момент.</p>`)}
        ${sec(5, 'Ограничение ответственности', `
          <p>Сервис предоставляется «как есть». Администратор не гарантирует точность, полноту и актуальность расчётов, бесперебойную работу
          Сервиса и сохранность данных и не несёт ответственности за решения, принятые пользователем на основе расчётов, за расхождения
          с начислениями работодателя, за прямые или косвенные убытки и упущенную выгоду, а также за содержание документов и сведений,
          которые вводит или загружает пользователь.</p>
          <p>Если ответственность Администратора не может быть исключена по закону, она ограничена суммой, уплаченной пользователем
          за текущий оплаченный период Pro.</p>`)}
        ${sec(6, 'Персональные данные', `
          <p>Сервис обрабатывает: email, имя, пароль (только в виде необратимого хеша), введённые данные расчётов и загруженные пользователем
          документы, которые могут содержать ФИО, табельный номер и суммы начислений. Цель обработки — работа Сервиса для самого пользователя.</p>
          <p>Данные не продаются и не передаются третьим лицам, кроме случаев, предусмотренных законом. При оплате платёжной системе
          (Payme, Click) передаются только номер заказа и сумма; данные карты вводятся на стороне платёжной системы и Сервису недоступны.</p>
          <p>Данные хранятся, пока существует аккаунт. Удалить аккаунт и все данные можно по запросу на контакты ниже.
          Регистрируясь, пользователь даёт согласие на обработку своих персональных данных на этих условиях в соответствии
          с Законом Республики Узбекистан «О персональных данных».</p>`)}
        ${sec(7, 'Подписка Pro (публичная оферта)', `
          <p>Настоящий раздел — публичная оферта. Оплата Pro означает полное принятие этих условий. Стоимость — ${price};
          доступны сроки 1, 3, 6 и 12 месяцев. Pro включается автоматически после подтверждения оплаты платёжной системой
          и действует до даты, указанной на странице «Подписка»; при продлении срок добавляется к текущему.</p>
          <p>Возврат: если функции Pro были недоступны по вине Сервиса, либо в течение 3 дней с оплаты при неиспользовании Pro — по обращению
          на контакты ниже. Если Администратор закрыл доступ без нарушения пользователем этих условий, возвращается стоимость неиспользованных
          полных месяцев.</p>`)}
        ${sec(8, 'Изменение условий', `
          <p>Администратор может изменять эти условия, публикуя новую редакцию на этой странице. Продолжение использования Сервиса
          после публикации означает согласие с новой редакцией.</p>`)}
        ${sec(9, 'Применимое право', `
          <p>К отношениям сторон применяется законодательство Республики Узбекистан. Споры решаются переговорами, а при недостижении
          согласия — в суде по месту нахождения Администратора.</p>`)}
        ${sec(10, 'Товарные знаки', `
          <p>Названия компаний, документов и платёжных систем упоминаются только для описания и принадлежат их правообладателям.
          Их упоминание не означает связи с ними или их одобрения.</p>`)}
      </div>

      <div class="card" id="contacts">
        <div class="card-head">${icon('info')}<h2>Контакты и реквизиты</h2></div>
        ${
          l.operator
            ? `<p><b>${esc(l.operator)}</b>${l.inn ? ` · ИНН ${esc(l.inn)}` : ''}</p>`
            : '<p class="muted small">Реквизиты исполнителя будут опубликованы до начала приёма платежей.</p>'
        }
        <ul class="legal-contacts">${contacts}</ul>
      </div>

      <button class="card to-calc" data-view="${access === 'active' ? 'calc' : 'profile'}">
        <span>${icon(access === 'active' ? 'calc' : 'user')}<span>${access === 'active' ? 'К расчёту' : 'Вход и регистрация'}</span></span>${icon('chevron', 'icon rot-90')}
      </button>
    </article>`;
}

let authMode: 'login' | 'register' = 'login';

function bindAuth(root: HTMLElement) {
  if (serverUp && !account && authMode === 'register') startPow();
  root.querySelectorAll<HTMLButtonElement>('[data-auth]').forEach((b) =>
    b.addEventListener('click', () => {
      authMode = b.dataset.auth as 'login' | 'register';
      if (authMode === 'login') resetPow();
      renderView();
      $<HTMLInputElement>('#a-email', root)?.focus();
    }),
  );
  $<HTMLFormElement>('#auth-form', root)?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target as HTMLFormElement);
    const email = String(fd.get('email') ?? '').trim();
    const password = String(fd.get('password') ?? '');
    const err = $('#auth-error', root)!;
    const btn = $<HTMLButtonElement>('#auth-form [type=submit]', root)!;
    const fail = (msg: string) => {
      err.textContent = msg;
      err.hidden = false;
    };
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('Проверьте email.');
    if (password.length < 8) return fail('Пароль — минимум 8 символов.');
    if (authMode === 'register' && !fd.get('accept')) return fail('Отметьте согласие с условиями использования.');
    btn.disabled = true;
    try {
      if (authMode === 'register') {
        btn.textContent = 'Проверка…';
        await registerWithPow({ email, password, name: String(fd.get('name') ?? '').trim(), website: String(fd.get('website') ?? ''), accept: true });
      } else await api.login(email, password);
      const tgApp = telegramApp();
      if (tgApp) await api.telegramWebapp(tgApp.initData).catch(() => {});
      await loadAccount();
      if (access === 'active' && view === 'legal') view = tgApp ? 'flights' : 'calc';
      renderShell();
      toast(access === 'active' ? (authMode === 'register' ? 'Аккаунт создан' : 'Вы вошли') : authMode === 'register' ? 'Заявка отправлена' : 'Вы вошли');
    } catch (ex) {
      btn.disabled = false;
      btn.textContent = authMode === 'login' ? 'Войти' : 'Создать аккаунт';
      // Решение одноразовое — для следующей попытки готовим новое.
      if (authMode === 'register') startPow();
      if (ex instanceof ApiError && ex.status === 409 && authMode === 'register') {
        // Такой email уже есть — переключаем на вход и сохраняем введённый адрес.
        authMode = 'login';
        resetPow();
        renderView();
        $<HTMLInputElement>('#a-email', root)!.value = email;
        $('#auth-error', root)!.textContent = 'Этот email уже зарегистрирован — введите пароль, чтобы войти.';
        $('#auth-error', root)!.hidden = false;
        $<HTMLInputElement>('#a-password', root)?.focus();
        return;
      }
      fail(ex instanceof ApiError ? ex.message : ex instanceof Error ? ex.message : 'Сервер недоступен, попробуйте позже.');
    }
  });
}

/** Поле пароля с кнопкой «показать» и, для нового пароля, индикатором надёжности. */
function pwField(id: string, name: string, label: string, autocomplete: string, placeholder = '', meter = false): string {
  return `
    <div class="field">
      <label class="field-label" for="${id}">${icon('shield')}<span>${label}</span></label>
      <div class="pw-wrap">
        <input id="${id}" name="${name}" type="password" autocomplete="${autocomplete}" required minlength="8" placeholder="${esc(placeholder)}"
          spellcheck="false" autocapitalize="off" ${meter ? 'data-meter' : ''} />
        <button type="button" class="pw-toggle" data-pw-toggle="${id}" aria-label="Показать пароль" aria-pressed="false">${icon('eye')}</button>
      </div>
      ${meter ? `<div class="pw-meter" data-meter-for="${id}" data-score="0"><i></i><i></i><i></i><i></i><span></span></div>` : ''}
    </div>`;
}

function passwordStrength(pw: string): { score: number; label: string } {
  if (!pw) return { score: 0, label: '' };
  if (pw.length < 8) return { score: 1, label: 'Слишком короткий' };
  let score = 1;
  if (pw.length >= 12) score++;
  if (/[a-zа-я]/.test(pw) && /[A-ZА-Я]/.test(pw)) score++;
  if (/\d/.test(pw) && /[^\p{L}\d]/u.test(pw)) score++;
  else if (/\d/.test(pw) || /[^\p{L}\d]/u.test(pw)) score += 0.5;
  if (/^(.)\1+$/.test(pw) || /^(12345|qwerty|password|йцукен)/i.test(pw)) score = 1;
  const s = Math.min(4, Math.round(score));
  return { score: s, label: ['', 'Слабый', 'Средний', 'Хороший', 'Надёжный'][s] };
}

function bindPasswordChange(root: HTMLElement) {
  const form = $<HTMLFormElement>('#pw-form', root);
  const open = $<HTMLButtonElement>('[data-action=pw-open]', root);
  if (!form || !open) return;
  const toggle = (show: boolean) => {
    open.setAttribute('aria-expanded', String(show));
    if (show) {
      form.hidden = false;
      requestAnimationFrame(() => form.classList.add('open'));
      $<HTMLInputElement>('#pw-current', form)?.focus();
    } else {
      form.classList.remove('open');
      form.reset();
      form.querySelectorAll<HTMLElement>('.pw-meter').forEach((m) => (m.dataset.score = '0'));
      setTimeout(() => (form.hidden = !form.classList.contains('open') ? true : form.hidden), 220);
    }
  };
  open.addEventListener('click', () => toggle(form.hidden || !form.classList.contains('open')));
  $('[data-action=pw-cancel]', form)?.addEventListener('click', () => toggle(false));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const current = String(fd.get('current') ?? '');
    const next = String(fd.get('next') ?? '');
    const repeat = String(fd.get('repeat') ?? '');
    const err = $('#pw-error', form)!;
    const fail = (msg: string, field?: string) => {
      err.textContent = msg;
      err.hidden = false;
      form.classList.remove('shake');
      void form.offsetWidth;
      form.classList.add('shake');
      if (field) $<HTMLInputElement>(`#${field}`, form)?.focus();
    };
    if (!current) return fail('Введите текущий пароль.', 'pw-current');
    if (next.length < 8) return fail('Новый пароль — минимум 8 символов.', 'pw-next');
    if (next !== repeat) return fail('Пароли не совпадают.', 'pw-repeat');
    if (next === current) return fail('Новый пароль совпадает с текущим.', 'pw-next');
    const btn = $<HTMLButtonElement>('[type=submit]', form)!;
    btn.disabled = true;
    btn.classList.add('loading');
    try {
      await api.changePassword(current, next);
      err.hidden = true;
      toggle(false);
      toast('Пароль изменён');
    } catch (ex) {
      if (ex instanceof ApiError && ex.code === 'current') fail(ex.message, 'pw-current');
      else fail(ex instanceof ApiError ? ex.message : 'Сервер недоступен, попробуйте позже.');
    } finally {
      btn.disabled = false;
      btn.classList.remove('loading');
    }
  });
}

/** Временный пароль после сброса: показываем один раз, с кнопкой «Скопировать». */
function showTempPassword(email: string, password: string) {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="tmp-title">
      <div class="modal-icon">${icon('key')}</div>
      <p id="tmp-title"><b>Временный пароль для ${esc(email)}</b></p>
      <div class="temp-pw"><code>${esc(password)}</code><button class="btn small" data-copy>${icon('copy')}Скопировать</button></div>
      <p class="muted small">Передайте его пользователю лично — после входа он сменит пароль в профиле. Больше этот пароль не будет показан.</p>
      <div class="modal-actions"><button class="btn primary" data-close>Готово</button></div>
    </div>`;
  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
  overlay.addEventListener('click', async (e) => {
    const t = e.target as HTMLElement;
    if (t === overlay || t.closest('[data-close]')) return close();
    const copy = t.closest<HTMLButtonElement>('[data-copy]');
    if (copy) {
      try {
        await navigator.clipboard.writeText(password);
        copy.innerHTML = `${icon('check')}Скопировано`;
      } catch {
        toast('Не удалось скопировать — выделите вручную');
      }
    }
  });
  document.addEventListener('keydown', onKey);
  document.body.appendChild(overlay);
  overlay.querySelector<HTMLButtonElement>('[data-copy]')!.focus();
}

/** Форма входа и регистрации — на приветственной странице для гостей. */
function authCardHtml(): string {
  return `
      <form class="card auth" id="auth-form" novalidate>
        <div class="segmented" role="tablist">
          <button type="button" role="tab" aria-selected="${authMode === 'login'}" class="seg${authMode === 'login' ? ' active' : ''}" data-auth="login">${icon('user')}<span>Вход</span></button>
          <button type="button" role="tab" aria-selected="${authMode === 'register'}" class="seg${authMode === 'register' ? ' active' : ''}" data-auth="register">${icon('plus')}<span>Регистрация</span></button>
        </div>
        <p class="muted small">${
          authMode === 'login'
            ? 'Войдите, если администратор уже открыл вам доступ.'
            : 'После регистрации администратор проверит заявку и откроет доступ. Нужны только email и пароль.'
        }</p>
        ${
          authMode === 'register'
            ? `<div class="field"><label class="field-label" for="a-name">${icon('user')}<span>Имя</span></label><input id="a-name" name="name" type="text" autocomplete="name" placeholder="Как к вам обращаться" /></div>`
            : ''
        }
        <div class="field"><label class="field-label" for="a-email">${icon('info')}<span>Email</span></label><input id="a-email" name="email" type="email" autocomplete="email" required placeholder="name@mail.com" value="${esc(profile?.email ?? '')}" /></div>
        ${pwField('a-password', 'password', 'Пароль', authMode === 'login' ? 'current-password' : 'new-password', authMode === 'login' ? '' : 'Минимум 8 символов', authMode === 'register')}
        ${
          authMode === 'register'
            ? `<div class="hp" aria-hidden="true"><label>Сайт <input name="website" type="text" tabindex="-1" autocomplete="off" /></label></div>
               <p class="pow-status small" id="pow-status">${powStatusHtml()}</p>`
            : ''
        }
        ${
          authMode === 'register'
            ? `<label class="consent"><input type="checkbox" name="accept" id="a-accept" />
                 <span>Я принимаю <button type="button" class="link" data-view="legal">условия использования</button> и даю согласие на обработку моих персональных данных</span></label>`
            : ''
        }
        <p class="form-error" id="auth-error" role="alert" hidden></p>
        <button class="btn primary" type="submit">${authMode === 'login' ? 'Войти' : 'Создать аккаунт'}</button>
      </form>`;
}


function renderProfile(root: HTMLElement) {
  const p: Profile = profile ?? { name: '', email: '', employeeId: '', organization: '', department: '', createdAt: '' };
  const mySalaries = Object.entries(salaries)
    .map(([id, v]) => {
      const pos = findPosition(reg, 'pilot', id) ?? findPosition(reg, 'cabin', id);
      return pos ? `<li><span>${esc(pos.label)}</span><b>${esc(v)} сум</b></li>` : '';
    })
    .join('');
  const f = (name: keyof Profile, label: string, ic: string, type = 'text', ph = '') => `
    <div class="field">
      <label class="field-label" for="p-${name}">${icon(ic)}<span>${label}</span></label>
      <input id="p-${name}" type="${type}" name="${name}" value="${esc(p[name])}" placeholder="${esc(ph)}" autocomplete="off" />
    </div>`;

  const migrateCard =
    account && pendingLocal.length
      ? `
      <div class="card migrate">
        <div class="card-head">${icon('upload')}<h2>Перенести в аккаунт</h2></div>
        <p class="muted small">На этом устройстве есть ${pendingLocal.length} ${plural(pendingLocal.length, 'месяц', 'месяца', 'месяцев')}, которых нет в аккаунте: ${esc(pendingLocal.map((h) => monthLabel(h.month)).join(', '))}.</p>
        <button class="btn primary" data-action="migrate">${icon('upload')}Перенести</button>
      </div>`
      : '';

  root.innerHTML = `
    <section class="page">
      ${migrateCard}
      <div class="profile-head card">
        <div class="avatar big">${p.name ? `<span>${esc(initials(p.name))}</span>` : icon('user')}</div>
        <div class="profile-id">
          <h1>${p.name ? esc(displayName(p.name)) : 'Ваш аккаунт'}</h1>
          <p class="muted">${account ? esc(account.email) : p.email ? esc(p.email) : 'Заполните данные из расчётного листка'}</p>
          ${account ? `<p class="small account-ok">${icon('shield')}Аккаунт · данные сохраняются в облаке</p>` : ''}
          ${p.organization || p.employeeId ? `<p class="muted small">${esc([p.organization, p.employeeId && `таб. № ${p.employeeId}`].filter(Boolean).join(' · '))}</p>` : ''}
        </div>
        ${account ? `<button class="btn small ghost logout" data-action="logout">${icon('logout')}Выйти</button>` : ''}
      </div>

      <form class="card" id="profile-form" novalidate>
        <div class="card-head">${icon('user')}<h2>Данные</h2></div>
        <div class="grid2">
          ${f('name', 'ФИО как в листке', 'user', 'text', 'Фамилия Имя Отчество')}
          ${f('email', 'Email', 'info', 'email', 'name@mail.com')}
          ${f('employeeId', 'Табельный номер', 'receipt')}
          ${f('organization', 'Организация', 'briefcase')}
          ${f('department', 'Подразделение', 'crew')}
        </div>
        <div class="form-actions">
          <button class="btn primary" type="submit">${icon('save')}Сохранить</button>
        </div>
      </form>

      ${
        account
          ? `<div class="card security">
        <div class="card-head">${icon('key')}<h2>Безопасность</h2></div>
        <div class="security-row">
          <div><b>Пароль</b><span class="muted small">Вход по ${esc(account.email)}</span></div>
          <button class="btn small" data-action="pw-open" aria-expanded="false" aria-controls="pw-form">${icon('key')}Сменить пароль</button>
        </div>
        <form class="pw-form collapse" id="pw-form" novalidate hidden>
          ${pwField('pw-current', 'current', 'Текущий пароль', 'current-password')}
          ${pwField('pw-next', 'next', 'Новый пароль', 'new-password', 'Минимум 8 символов', true)}
          ${pwField('pw-repeat', 'repeat', 'Повторите новый пароль', 'new-password')}
          <p class="form-error" id="pw-error" role="alert" hidden></p>
          <p class="field-hint">После смены пароля вы останетесь в аккаунте здесь, а на других устройствах нужно будет войти заново.</p>
          <div class="form-actions">
            <button class="btn primary" type="submit">${icon('check')}Сохранить пароль</button>
            <button class="btn ghost" type="button" data-action="pw-cancel">Отмена</button>
          </div>
        </form>
      </div>`
          : ''
      }

      ${
        account && telegram?.bot
          ? `<div class="card tg-card">
        <div class="card-head">${icon('plane')}<h2>Telegram-бот</h2>${telegram.linked ? `<span class="pro-tag ok-tag">${icon('check')}подключён</span>` : ''}</div>
        <p class="muted small">${
          telegram.linked
            ? `Подключён${telegram.username ? ` @${esc(telegram.username)}` : ''}. Пишите рейсы прямо в чат — <code>05.12 TAS-DXB 6:00 3:02 9:42</code> — они появятся здесь, а бот ответит, сколько к выплате. Напоминание о рейсе вечером и итог месяца 1-го числа включаются в боте командой <code>/settings</code>; загруженный здесь листок бот тоже сверит и пришлёт расхождения.`
            : 'Добавляйте рейсы сообщением, смотрите итог месяца и получайте PDF прямо в Telegram — это тот же аккаунт.'
        }</p>
        <div class="row-actions">
          ${
            telegram.linked
              ? `<a class="btn primary" href="https://t.me/${esc(telegram.bot)}" target="_blank" rel="noopener">${icon('arrowUpRight')}Открыть @${esc(telegram.bot)}</a>
                 <button class="btn ghost" data-action="tg-unlink">Отключить</button>`
              : `<button class="btn primary" data-action="tg-link">${icon('plane')}Подключить Telegram</button>`
          }
        </div>
      </div>`
          : ''
      }
      ${
        account && serverUp && isPro()
          ? `<div class="card" id="calendar-card">
        <div class="card-head">${icon('calendar')}<h2>Календарь рейсов</h2></div>
        <div class="calendar-body">${calendarCardBody()}</div>
      </div>`
          : ''
      }
      ${
        account && serverUp
          ? `<div class="card invite-card" id="invite-card">
        <div class="card-head">${icon('sparkle')}<h2>Пригласить коллег</h2></div>
        <div class="invite-body">${inviteCardBody()}</div>
      </div>`
          : ''
      }

      <div class="card">
        <div class="card-head">${icon('wallet')}<h2>Мои оклады</h2></div>
        ${
          mySalaries
            ? `<ul class="kv">${mySalaries}</ul>`
            : '<p class="muted small">Введите оклад в расчёте — он запомнится для этой должности.</p>'
        }
      </div>

      ${
        plan?.admin
          ? `<button class="card to-calc plan-link" data-pro><span>${icon('shield')}<span>Пользователи и доступ</span></span><b class="plan-state">администратор</b>${icon('chevron', 'icon rot-90')}</button>`
          : ''
      }
      ${
        serverUp
          ? `<button class="card to-calc plan-link" data-pro><span>${icon('crown')}<span>Подписка</span></span><b class="plan-state">${esc(planLabel())}</b>${icon('chevron', 'icon rot-90')}</button>`
          : ''
      }
      <button class="card to-calc" data-goto="settings"><span>${icon('sliders')}<span>Настройки</span></span>${icon('chevron', 'icon rot-90')}</button>

      <div class="card">
        <div class="card-head">${icon('shield')}<h2>Хранение и перенос</h2></div>
        <p class="muted small">${
          account
            ? 'Расчёты, листки и оклады хранятся в аккаунте и доступны на любом устройстве после входа. Можно также сохранить копию файлом.'
            : 'Без входа данные хранятся только на этом устройстве. Чтобы открыть их на другом телефоне, сохраните копию и загрузите её там.'
        }</p>
        <div class="row-actions">
          ${CAN_DOWNLOAD ? `<button class="btn" data-action="export">${icon('download')}Сохранить копию</button>` : ''}
          <label class="btn file-btn">${icon('upload')}Загрузить копию<input type="file" accept="application/json,.json" id="import-file" hidden /></label>
        </div>
      </div>
    </section>`;

  $<HTMLFormElement>('#profile-form', root)!.addEventListener('submit', (e) => {
    e.preventDefault();
    const fd = new FormData(e.target as HTMLFormElement);
    const next: Profile = {
      name: String(fd.get('name') ?? '').trim(),
      email: String(fd.get('email') ?? '').trim(),
      employeeId: String(fd.get('employeeId') ?? '').trim(),
      organization: String(fd.get('organization') ?? '').trim(),
      department: String(fd.get('department') ?? '').trim(),
      createdAt: profile?.createdAt || new Date().toISOString(),
    };
    if (next.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next.email)) {
      toast('Проверьте email');
      $<HTMLInputElement>('#p-email', root)?.focus();
      return;
    }
    profile = { ...next, email: account?.email ?? next.email };
    saveProfile(profile);
    if (account) api.saveProfile(toServerProfile()).catch(() => toast('Не удалось сохранить в аккаунт'));
    renderShell();
    toast('Профиль сохранён');
  });

  $('[data-goto=settings]', root)?.addEventListener('click', () => go('settings'));
  bindPasswordChange(root);
  bindInvite(root);
  bindCalendar(root);
  $('[data-action=tg-link]', root)?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    // Окно открываем сразу (иначе браузер заблокирует всплывающее), адрес подставляем после ответа сервера.
    const win = window.open('', '_blank');
    try {
      const { url } = await api.linkTelegram();
      if (win) win.location.href = url;
      else location.href = url;
      toast('Нажмите «Start» в Telegram');
    } catch (ex) {
      win?.close();
      toast(ex instanceof ApiError ? ex.message : 'Сервер недоступен');
    } finally {
      btn.disabled = false;
    }
  });
  $('[data-action=tg-unlink]', root)?.addEventListener('click', async () => {
    if (!(await ask('Отключить Telegram-бот от аккаунта?', 'Отключить', true))) return;
    try {
      await api.unlinkTelegram();
      if (telegram) telegram = { ...telegram, linked: false, username: null };
      renderProfile(root);
      toast('Telegram отключён');
    } catch (ex) {
      toast(ex instanceof ApiError ? ex.message : 'Сервер недоступен');
    }
  });
  $('[data-action=logout]', root)?.addEventListener('click', async () => {
    if (!(await ask('Выйти из аккаунта? Данные аккаунта будут удалены с этого устройства (в облаке они сохранятся).', 'Выйти')))
      return;
    try {
      await api.logout();
    } catch {
      /* всё равно выходим локально */
    }
    account = null;
    referral = null;
    calendar = null;
    plan = null;
    proRequest = null;
    rememberPlan();
    pendingLocal = [];
    authMode = 'login';
    applyBackup(makeBackup(null, { ...defaultState(reg), theme: state.theme }, [], {}));
    access = 'guest';
    forgetAccess();
    go('calc');
    toast('Вы вышли');
  });
  $('[data-action=migrate]', root)?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    let moved = 0;
    for (const h of pendingLocal) {
      try {
        await api.saveMonth(h.month, h.state, null);
        moved++;
      } catch {
        /* месяц с ошибкой пропускаем */
      }
    }
    await loadAccount();
    renderShell();
    toast(`Перенесено: ${moved}`);
  });

  $('[data-action=export]', root)?.addEventListener('click', () => {
    const data = JSON.stringify(makeBackup(profile, state, history, salaries), null, 2);
    const url = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `crewpay-${(profile?.email || 'backup').replace(/[^\w.-]+/g, '_')}.json`;
    a.click();
    URL.revokeObjectURL(url);
  });

  $<HTMLInputElement>('#import-file', root)!.addEventListener('change', async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    try {
      const backup = parseBackup(reg, JSON.parse(await file.text()));
      if (!backup) throw new Error('format');
      if (!(await ask('Заменить данные на этом устройстве данными из файла?', 'Загрузить'))) return;
      applyBackup(backup);
      toast('Аккаунт загружен');
    } catch {
      toast('Это не файл CrewPay');
    }
  });
}

function applyBackup(b: Backup) {
  profile = b.profile;
  state = b.state;
  history = b.history;
  salaries = b.salaries;
  saveProfile(profile);
  saveState(state);
  saveHistory(history);
  saveSalaries(salaries);
  applyTheme();
  renderShell();
}

function renderSettings(root: HTMLElement) {
  const s = state.settings;
  const radio = (name: string, value: string, checked: boolean, title: string, desc: string, ic?: string) => `
    <label class="option${checked ? ' active' : ''}">
      <input type="radio" name="${name}" value="${value}" ${checked ? 'checked' : ''} />
      ${ic ? icon(ic) : ''}
      <span><b>${title}</b>${desc ? `<span class="muted small">${desc}</span>` : ''}</span>
    </label>`;
  root.innerHTML = `
    <section class="page">
      <div class="page-head"><h1>Настройки</h1></div>

      <div class="card">
        <div class="card-head">${icon('sun')}<h2>Оформление</h2></div>
        <div class="options-row">
          ${radio('theme', 'system', state.theme === 'system', 'Как в системе', '', 'monitor')}
          ${radio('theme', 'light', state.theme === 'light', 'Светлая', '', 'sun')}
          ${radio('theme', 'dark', state.theme === 'dark', 'Тёмная', '', 'moon')}
        </div>
      </div>

      <div class="card">
        <div class="card-head">${icon('plane')}<h2>Налёт свыше ${num(reg.constants.pilotThresholdHours)} ч · п. 2.14</h2></div>
        ${radio('over94Mode', 'replace', s.over94Mode === 'replace', 'Заменяет оплату сверх гарантии', `Часы выше ${num(reg.constants.pilotThresholdHours)} — только по 2,0 × коэф. 2-2`)}
        ${radio('over94Mode', 'additive', s.over94Mode === 'additive', 'Доплата поверх', `Часы выше ${num(reg.constants.pilotThresholdHours)} — по коэф. 2-2 и ещё 2,0 × коэф. 2-2`)}
      </div>

      <div class="card">
        <div class="card-head">${icon('clock')}<h2>Пропорция по отработанному времени</h2></div>
        ${radio('proportionBasis', 'days', s.proportionBasis === 'days', 'По дням', 'Отработано дней / норма дней — как в расчётном листке')}
        ${radio('proportionBasis', 'hours', s.proportionBasis === 'hours', 'По часам нормы', 'Отработано часов / норма часов')}
      </div>

      <div class="card callout">
        <div class="card-head">${icon('info')}<h2>Принято без переключателя</h2></div>
        <ul>
          <li>Праздничная доплата — по коэффициенту табл. 2-1 (п. 2.13.1).</li>
          <li>Гарантированное ночное время ${num(reg.constants.guaranteedNightHours)} ч оплачивается пропорционально отработанному времени; ночь сверх него — по фактическим часам (п. 2.9, 2.12).</li>
          <li>Технические пилоты, методисты, инспекторы и инструкторы CRM — только гарантия 20 ч, без гарантированной ночи (п. 2.9; для них ночь в Положении прямо не описана).</li>
          <li>Санитарная норма пилотов — 94,5 ч (п. 2.14).</li>
          <li>Dead Head пилотов — по коэффициенту табл. 2-2, бортпроводников — по табл. 3-1, ${num(reg.constants.deadheadMultiplier * 100)} % часа налёта.</li>
          <li>Перевод в течение месяца — периоды считаются отдельно и суммируются.</li>
        </ul>
      </div>

      <div class="card">
        <div class="card-head">${icon('refresh')}<h2>Данные</h2></div>
        <div class="row-actions">
          <button class="btn" data-action="reset-rates">${icon('coin')}Ставки по умолчанию</button>
          <button class="btn ghost danger" data-action="reset-all">${icon('trash')}Удалить всё с устройства</button>
        </div>
      </div>
    </section>`;

  root.querySelectorAll<HTMLInputElement>('input[type=radio]').forEach((r) =>
    r.addEventListener('change', () => {
      if (r.name === 'theme') {
        state.theme = r.value as Theme;
        applyTheme();
      } else (state.settings as unknown as Record<string, string>)[r.name] = r.value;
      persist();
      syncProfileSoon();
      renderSettings(root);
      toast('Сохранено');
    }),
  );
  $('[data-action=reset-rates]', root)!.addEventListener('click', () => {
    state.periods.forEach((p) => (p.rate = String(p.category === 'pilot' ? reg.pilot.defaultRate : reg.cabin.defaultRate)));
    persist();
    toast('Ставки сброшены');
  });
  $('[data-action=reset-all]', root)!.addEventListener('click', async () => {
    if (!(await ask('Удалить аккаунт, оклады, историю и настройки с этого устройства?', 'Удалить всё', true))) return;
    applyBackup(makeBackup(null, defaultState(reg), [], {}));
    toast('Данные удалены');
  });
}

// ---------- облако ----------

/** Месяцы на устройстве, которых нет в аккаунте (после входа предлагаем перенести). */
let pendingLocal: HistoryEntry[] = [];

function labelFor(periods: AppState['periods']): string {
  return periods
    .map((p) => {
      const pos = findPosition(reg, p.category, p.positionId);
      const ac = pos?.needsAircraft && p.aircraft >= 0 ? `, ${reg.aircraft[p.aircraft]}` : '';
      return `${pos?.label ?? ''}${ac}`;
    })
    .join(' → ');
}

function toServerProfile(): ServerProfile {
  return {
    name: profile?.name ?? account?.name ?? '',
    employeeId: profile?.employeeId ?? '',
    organization: profile?.organization ?? '',
    department: profile?.department ?? '',
    salaries,
    settings: { ...state.settings },
    theme: state.theme,
    airports: myAirports,
  };
}

let profileTimer = 0;
function syncProfileSoon() {
  if (!account) return;
  clearTimeout(profileTimer);
  profileTimer = window.setTimeout(() => api.saveProfile(toServerProfile()).catch(() => {}), 700);
}

function applyServerProfile(sp: ServerProfile) {
  if (!account) return;
  if (sp.airports?.length) saveMyAirports([...new Set([...myAirports, ...sp.airports])], false);
  profile = {
    name: sp.name || profile?.name || account.name || '',
    email: account.email,
    employeeId: sp.employeeId || profile?.employeeId || '',
    organization: sp.organization || profile?.organization || '',
    department: sp.department || profile?.department || '',
    createdAt: profile?.createdAt || new Date().toISOString(),
  };
  saveProfile(profile);
  if (sp.salaries) salaries = { ...salaries, ...sp.salaries };
  saveSalaries(salaries);
  if (sp.theme) state.theme = sp.theme;
  if (sp.settings) state.settings = { ...state.settings, ...(sp.settings as Partial<AppState['settings']>) };
  persist();
}

// ---------- синхронизация рейсов (сайт ↔ Telegram-бот) ----------

/** Рейсы, добавленные в боте, появляются здесь: объединяем журнал текущего месяца по id рейса. */
function mergeServerFlights(months: { month: string; state: unknown }[]): number {
  if (!reg || !state) return 0;
  const row = months.find((x) => x.month === state.month);
  const periods = (row?.state as { periods?: { flights?: FlightForm[] }[] } | undefined)?.periods;
  if (!periods) return 0;
  const local = new Set(state.periods.flatMap((p) => p.flights.map((f) => f.id)));
  let added = 0;
  periods.forEach((sp, i) => {
    const target = state.periods[Math.min(i, state.periods.length - 1)];
    for (const f of sp.flights ?? []) {
      if (local.has(f.id)) continue;
      target.flights.push({ ...f });
      local.add(f.id);
      added++;
    }
  });
  if (added) {
    state.periods.forEach((p) => p.flights.length && syncPeriodFlights(reg, state.month, p));
    persist();
  }
  return added;
}

let cloudTimer = 0;
/** Журнал рейсов сохраняется в аккаунт сам — бот видит то же, что сайт. */
// ---------- офлайн ----------
// Рейсы всегда сохраняются на устройстве; в аккаунт уходят, когда появится связь.
const UNSYNCED_KEY = 'crewpay.unsynced';
let unsynced = (() => {
  try {
    return localStorage.getItem(UNSYNCED_KEY) === '1';
  } catch {
    return false;
  }
})();
function markUnsynced(on: boolean) {
  if (unsynced === on) return;
  unsynced = on;
  try {
    if (on) localStorage.setItem(UNSYNCED_KEY, '1');
    else localStorage.removeItem(UNSYNCED_KEY);
  } catch {
    /* хранилище недоступно */
  }
  updateOfflineChip();
}
/** Плашку «нет сети» обновляем на месте — без перерисовки страницы (не сбивая ввод). */
function updateOfflineChip() {
  const page = document.querySelector('#view .page');
  if (!page) return;
  const html = offlineChip();
  const cur = page.querySelector('.offline-chip');
  if (cur) {
    if (html) cur.outerHTML = html;
    else cur.remove();
  } else if (html) page.querySelector('.quick-head, .otp-top, .page-head')?.insertAdjacentHTML('afterend', html);
}
function offlineChip(): string {
  if (navigator.onLine && !unsynced) return '';
  if (!telegramApp() && view !== 'otp') return '';
  return `<p class="offline-chip" role="status">${icon('refresh')}<span>${
    navigator.onLine ? 'Не всё сохранено в аккаунте — повторим автоматически' : 'Нет сети — всё сохранено на телефоне и уйдёт в аккаунт, когда появится связь'
  }</span></p>`;
}
let reconnecting = false;
async function onReconnect() {
  if (reconnecting || access === 'guest') return;
  reconnecting = true;
  try {
    if (!serverUp || !account) {
      serverUp = await api.available();
      if (!serverUp) return;
      await loadAccount();
    } else await refreshFromCloud();
    const otpPending = otpUnsynced();
    if (unsynced && account && access === 'active') {
      await cloudSaveNow();
      if (!unsynced) toast('Связь есть — рейсы сохранены в аккаунте');
    }
    const otpChanged = await otpSync(otpCtx());
    if (otpPending && !otpUnsynced() && !unsynced) toast('Связь есть — отчёты OTP сохранены в аккаунте');
    if (view === 'otp') {
      updateOfflineChip();
      if ((otpChanged || otpPending) && !document.querySelector('#view .otp-items')) renderView();
    } else renderView();
  } finally {
    reconnecting = false;
  }
}

function cloudSaveSoon() {
  // Открыли без сети: аккаунт ещё не подтянулся — отправим, когда связь появится.
  if (!account && access === 'active') return markUnsynced(true);
  if (!account || access !== 'active') return;
  clearTimeout(cloudTimer);
  cloudTimer = window.setTimeout(() => void cloudSaveNow(), 1500);
}

/** Сохранить рабочий месяц сразу (перед переключением на другой месяц). */
async function cloudSaveNow() {
  clearTimeout(cloudTimer);
  cloudTimer = 0;
  if (!account || access !== 'active') return;
  {
    const month = state.month;
    const snapshot = structuredClone({ norm: state.norm, periods: state.periods, extras: state.extras, settings: state.settings });
    try {
      const r = await api.saveMonth(month, snapshot, state.payslip?.id ?? null, true);
      markUnsynced(false);
      if (r.totals.errors) return;
      const entry: HistoryEntry = {
        month,
        savedAt: new Date().toISOString(),
        ...r.totals,
        label: labelFor(snapshot.periods),
        payslipId: state.payslip?.id ?? null,
        state: snapshot,
      };
      history = [entry, ...history.filter((h) => h.month !== month)].sort((a, b) => b.month.localeCompare(a.month));
      saveHistory(history);
    } catch (e) {
      // Нет сети — повторим при появлении связи. Незаполненный расчёт сервер не примет — сохранится, когда данные будут полными.
      if (!(e instanceof ApiError)) markUnsynced(true);
    }
  }
}

/**
 * Журнал рейсов: перейти на другой месяц — его рейсы из аккаунта (или истории), а не перенос текущих.
 * Нового месяца ещё нет — должность, оклад и настройки берём из текущего, рейсы пустые.
 */
async function switchFlightsMonth(delta: number) {
  const pending = cloudTimer !== 0;
  if (pending) await cloudSaveNow();
  const target = shiftMonth(state.month, delta);
  let saved: AppState['periods'] | null = null;
  let rest: Partial<Pick<AppState, 'norm' | 'extras' | 'settings'>> = {};
  if (account && access === 'active')
    try {
      const row = (await api.months()).months.find((m) => m.month === target);
      if (row) {
        const st = row.state as Partial<AppState>;
        saved = st.periods ?? null;
        rest = { norm: st.norm, extras: st.extras, settings: st.settings };
      }
    } catch {
      /* офлайн — история на устройстве */
    }
  if (!saved) {
    const h = history.find((x) => x.month === target);
    if (h) {
      saved = h.state.periods;
      rest = { norm: h.state.norm, extras: h.state.extras, settings: h.state.settings };
    }
  }
  const next = saved
    ? sanitize(reg, { ...state, ...rest, month: target, periods: structuredClone(saved), active: 0, payslip: null })
    : sanitize(reg, {
        ...state,
        month: target,
        norm: '',
        extras: [],
        active: 0,
        payslip: null,
        periods: [{ ...state.periods[state.periods.length - 1], hours: '', nightHours: '', holidayHours: '', nightHolidayHours: '', deadheadHours: '', worked: '', flights: [] }],
      });
  Object.assign(state, next);
  draft = null;
  draftHint = '';
  persist();
}

/** Вернулись на вкладку (например, из Telegram) — подтягиваем новые рейсы. */
async function refreshFromCloud() {
  if (!account || access !== 'active' || document.visibilityState !== 'visible') return;
  try {
    const { months } = await api.months();
    const n = mergeServerFlights(months);
    if (view === 'profile' && telegram && !telegram.linked) {
      const me = await api.me();
      if (me.telegram?.linked) {
        telegram = me.telegram;
        renderView();
        toast('Telegram подключён');
      }
    }
    if (n) {
      renderView();
      toast(`Из Telegram: ${n} ${plural(n, 'рейс', 'рейса', 'рейсов')}`);
    }
  } catch {
    /* офлайн */
  }
}

async function loadAccount() {
  try {
    const me = await api.me();
    if (account?.id !== me.user.id) {
      referral = null;
      calendar = null;
    }
    account = me.user;
    plan = me.plan;
    proRequest = me.request;
    access = me.access;
    telegram = me.telegram ?? null;
    rememberPlan();
    if (access !== 'active') {
      forgetAccess();
      return;
    }
    if (!reg) {
      const r = await fetchRegulation();
      if (!r) {
        access = 'offline';
        return;
      }
      initData(r);
    }
    rememberAccess();
    const before = history.slice();
    applyServerProfile(me.profile);
    const { months } = await api.months();
    mergeServerFlights(months);
    // Черновики (журнал рейсов без заполненного расчёта) в историю не попадают.
    history = months.filter((m) => !m.totals.errors).map((m) => {
      const st = m.state as HistoryEntry['state'];
      return {
        month: m.month,
        savedAt: m.updatedAt,
        total: m.totals.total,
        net: m.totals.net,
        piece: m.totals.piece,
        time: m.totals.time,
        extras: m.totals.extras,
        label: labelFor(st.periods),
        payslipId: m.payslipId,
        state: st,
      };
    });
    saveHistory(history);
    pendingLocal = before.filter((h) => !history.some((x) => x.month === h.month));
    // Отчёты OTP с других устройств: появятся в списке, а карточка — у тех, у кого их ещё не было.
    const hadTab = showOtp();
    void otpSync(otpCtx()).then((changed) => {
      if (!changed || document.activeElement?.matches('input, textarea, select')) return;
      if (showOtp() !== hadTab) renderShell();
      else if (view === 'otp') renderView();
    });
    // Новый аккаунт без данных профиля — отправляем то, что уже есть на устройстве.
    if (!me.profile.employeeId && (profile?.employeeId || Object.keys(salaries).length)) syncProfileSoon();
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 401)) console.warn(e);
    account = null;
    referral = null;
    calendar = null;
    plan = null;
    proRequest = null;
    if (e instanceof ApiError && e.status === 401) {
      access = 'guest';
      rememberPlan();
      forgetAccess();
    }
  }
}

// ---------- boot ----------

declare global {
  interface Window {
    __CREWPAY_SEED__?: unknown;
  }
}

async function boot() {
  const tg = await loadTelegram();
  setTelegram(tg);
  if (tg) {
    document.body.classList.add('tg');
    view = 'flights';
    tg.MainButton.onClick(() => {
      const f = document.getElementById('nf-form') as HTMLFormElement | null;
      if (f) f.requestSubmit();
      else go('flights');
    });
    tg.BackButton.onClick(() => {
      // В отчёте OTP «Назад» сначала ведёт к списку отчётов.
      const back = document.querySelector<HTMLButtonElement>('[data-otp-back]');
      if (view === 'otp' && back) back.click();
      else go('flights');
    });
  }
  history = loadHistory();
  profile = loadProfile();
  salaries = loadSalaries();
  if (!IS_EMBED && location.pathname.replace(/\/$/, '') === '/legal') view = 'legal';

  if (IS_EMBED) {
    // Предпросмотр без сервера: ставки встраиваются в файл (в обычную сборку эта ветка не попадает).
    if (import.meta.env.VITE_TARGET === 'embed') initData((await import('../data/regulation.json')).default as Regulation);
    access = 'active';
    // Предпросмотр может прийти с готовым аккаунтом — только если на устройстве ещё ничего нет.
    if (!hasSavedState() && window.__CREWPAY_SEED__) {
      const seed = parseBackup(reg, window.__CREWPAY_SEED__);
      if (seed) {
        profile = seed.profile;
        state = seed.state;
        history = seed.history;
        salaries = seed.salaries;
        saveProfile(profile);
        saveState(state);
        saveHistory(history);
        saveSalaries(salaries);
      }
    }
  } else {
    serverUp = await api.available();
    if (serverUp) {
      // В Telegram входим сами — по подписанным данным Telegram, без пароля.
      if (tg && !(await api.me().catch(() => null))) await api.telegramWebapp(tg.initData).catch(() => {});
      api.planInfo().then((i) => {
        planInfo = i;
        // Гость видит пробный срок, цену и бота на странице — перерисовать, если не начал вводить.
        if (view === 'legal' || (access === 'guest' && !document.activeElement?.matches('input'))) renderView();
      }).catch(() => {});
      await loadAccount();
      // Вернулись со страницы Payme / Click.
      const paid = Number(new URLSearchParams(location.search).get('paid'));
      if (Number.isSafeInteger(paid) && paid > 0) {
        window.history.replaceState(null, '', location.pathname);
        view = 'pro';
        if (account && access === 'active') watchPayment(paid);
      }
    } else {
      // Офлайн: работаем, только если доступ уже был открыт на этом устройстве.
      const r = cachedRegulation();
      let had = false;
      try {
        had = localStorage.getItem(ACCESS_KEY) === 'active';
      } catch {
        /* хранилище недоступно */
      }
      if (r && had) {
        initData(r);
        access = 'active';
      } else access = 'offline';
    }
  }

  // Показ пароля и индикатор надёжности — для всех полей пароля в приложении.
  app.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-pw-toggle]');
    if (!b) return;
    const input = document.getElementById(b.dataset.pwToggle!) as HTMLInputElement | null;
    if (!input) return;
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    b.setAttribute('aria-pressed', String(show));
    b.setAttribute('aria-label', show ? 'Скрыть пароль' : 'Показать пароль');
    b.innerHTML = icon(show ? 'eyeOff' : 'eye');
    input.focus({ preventScroll: true });
  });
  app.addEventListener('input', (e) => {
    const input = e.target as HTMLInputElement;
    if (!input.matches('[data-meter]')) return;
    const m = document.querySelector<HTMLElement>(`[data-meter-for="${input.id}"]`);
    if (!m) return;
    const { score, label } = passwordStrength(input.value);
    m.dataset.score = String(score);
    m.querySelector('span')!.textContent = label;
  });

  document.addEventListener('visibilitychange', () => void (unsynced ? onReconnect() : refreshFromCloud()));
  window.addEventListener('online', () => void onReconnect());
  window.addEventListener('offline', updateOfflineChip);
  if (unsynced && account && access === 'active') void cloudSaveNow();

  // Ссылки на разделы внутри страниц (например, «условия использования» в форме регистрации).
  app.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('#view [data-view]');
    if (!t) return;
    e.preventDefault();
    go(t.dataset.view as View);
  });

  // Кнопки «Pro» есть на разных страницах — один обработчик на всё приложение.
  app.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-pro], [data-pro-register], [data-pro-login]');
    if (!t) return;
    e.preventDefault();
    // В Telegram страницы подписки нет — открываем сайт (или /pro в боте).
    const tg = telegramApp();
    if (tg) {
      const url = `${location.origin}/`;
      if (tg.openLink) tg.openLink(url);
      else window.open(url, '_blank');
      return;
    }
    if (t.hasAttribute('data-pro')) return go('pro');
    authMode = t.hasAttribute('data-pro-register') ? 'register' : 'login';
    go('profile');
    $<HTMLInputElement>('#a-email')?.focus();
  });

  applyTheme();
  renderShell();
  // Каскад карточек при первом показе; дальше — только при переходах между разделами.
  document.body.classList.add('booted');
  setTimeout(() => document.body.classList.remove('booted'), 900);

  if ('serviceWorker' in navigator && import.meta.env.PROD && !IS_EMBED) {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {});
  }
}

// Ошибки на устройстве — в лог сервера, чтобы их можно было найти и исправить (не больше 5 за визит).
let reported = 0;
function reportError(message: string, stack?: string) {
  if (IS_EMBED || reported >= 5 || !message) return;
  reported++;
  void fetch('api/client-error', {
    method: 'POST',
    keepalive: true,
    headers: { 'content-type': 'application/json', 'x-crewpay': '1' },
    body: JSON.stringify({ message: message.slice(0, 500), stack: stack?.slice(0, 3000), page: `${location.pathname}${telegramApp() ? ' (tg)' : ''} · ${view}`, ua: navigator.userAgent.slice(0, 300) }),
  }).catch(() => {});
}
window.addEventListener('error', (e) => reportError(e.message, e.error instanceof Error ? e.error.stack : undefined));
window.addEventListener('unhandledrejection', (e) => {
  const r = e.reason;
  if (r instanceof ApiError || (r instanceof TypeError && /fetch|network|load failed/i.test(r.message))) return;
  reportError(r instanceof Error ? r.message : String(r), r instanceof Error ? r.stack : undefined);
});

boot();
