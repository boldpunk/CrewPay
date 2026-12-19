// Отчёт OTP в приложении: заполняется по ходу рейса, хранится на телефоне и уходит в аккаунт, когда есть связь.
import { api } from './api';
import {
  NA,
  OTP_ITEMS,
  type OtpAircraft,
  type OtpItem,
  type OtpReport,
  normTime,
  normsFor,
  otpAutoNotes,
  otpDeviations,
  otpFilled,
  otpNotes,
  otpText,
  rangeMinutes,
  sanitizeOtp,
} from './calc/otp';
import { icon } from './ui/icons';
import { haptic } from './tgapp';

export interface OtpCtx {
  esc(s: string): string;
  toast(msg: string): void;
  /** Можно ли сейчас отправлять в аккаунт (вошли, доступ открыт). */
  canSync(): boolean;
  /** Чей аккаунт открыт: отчёты другого аккаунта на этом телефоне ему не отправляем. */
  accountId(): string | null;
  crewName(): string;
  /** Последний рейс из журнала — подставить дату и направление в новый отчёт. */
  lastFlight(): { date: string; route: string } | null;
  offlineChip(): string;
  inTelegram: boolean;
  /** Подключён ли Telegram — тогда бланк можно прислать в чат бота. */
  telegramLinked(): boolean;
  isPro(): boolean;
  openPro(): void;
  confirm(msg: string, ok: string): Promise<boolean>;
}

// ---------- хранение ----------

const KEY = 'crewpay.otp';
interface Store {
  owner?: string;
  reports: OtpReport[];
  dirty: string[];
  deleted: string[];
}
function load(): Store {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Store> | null;
    if (raw && Array.isArray(raw.reports))
      return {
        owner: typeof raw.owner === 'string' ? raw.owner : undefined,
        reports: raw.reports.map(sanitizeOtp).filter((r): r is OtpReport => !!r),
        dirty: Array.isArray(raw.dirty) ? raw.dirty.filter((x) => typeof x === 'string') : [],
        deleted: Array.isArray(raw.deleted) ? raw.deleted.filter((x) => typeof x === 'string') : [],
      };
  } catch {
    /* повреждённые данные — начинаем с пустого */
  }
  return { reports: [], dirty: [], deleted: [] };
}
let store = load();
function persist() {
  try {
    localStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    /* хранилище недоступно */
  }
}

export const otpCount = () => store.reports.length;
export const otpUnsynced = () => store.dirty.length + store.deleted.length > 0;
// ---------- синхронизация ----------

let syncing: Promise<boolean> | null = null;
let syncTimer = 0;

/** Отправить изменения и подтянуть отчёты с других устройств. true — что-то пришло с сервера. */
export function otpSync(ctx: Pick<OtpCtx, 'canSync' | 'accountId'>): Promise<boolean> {
  const me = ctx.accountId();
  if (!ctx.canSync() || !me || !navigator.onLine) return Promise.resolve(false);
  syncing ??= (async () => {
    try {
      // На телефоне отчёты другого аккаунта (сменили вход) — не смешиваем.
      if (store.owner && store.owner !== me) {
        store = { reports: [], dirty: [], deleted: [] };
        editing = null;
      }
      store.owner = me;
      for (const id of [...store.deleted]) {
        await api.otpDelete(id);
        store.deleted = store.deleted.filter((x) => x !== id);
        persist();
      }
      for (const id of [...store.dirty]) {
        const r = store.reports.find((x) => x.id === id);
        if (r) await api.otpSave(r);
        // Пока отправляли, отчёт могли снова изменить — тогда он остаётся в очереди.
        const now = store.reports.find((x) => x.id === id);
        if (!now || now.updatedAt === r?.updatedAt) store.dirty = store.dirty.filter((x) => x !== id);
        persist();
      }
      const { reports } = await api.otpList();
      let changed = false;
      for (const s of reports) {
        if (store.dirty.includes(s.id) || store.deleted.includes(s.id)) continue;
        const i = store.reports.findIndex((x) => x.id === s.id);
        if (i < 0) store.reports.push(s);
        else if (store.reports[i].updatedAt < s.updatedAt) store.reports[i] = s;
        else continue;
        changed = true;
      }
      // Удалённые на другом устройстве: локальный, уже отправленный и отсутствующий на сервере.
      const ids = new Set(reports.map((x) => x.id));
      const before = store.reports.length;
      store.reports = store.reports.filter((r) => ids.has(r.id) || store.dirty.includes(r.id));
      if (store.reports.length !== before) changed = true;
      persist();
      return changed;
    } catch {
      return false;
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}

function syncSoon(ctx: OtpCtx) {
  clearTimeout(syncTimer);
  syncTimer = window.setTimeout(() => void otpSync(ctx), 1500);
}

function touch(r: OtpReport, ctx: OtpCtx) {
  r.updatedAt = new Date().toISOString();
  store.owner ??= ctx.accountId() ?? undefined;
  if (!store.dirty.includes(r.id)) store.dirty.push(r.id);
  persist();
  syncSoon(ctx);
}

// ---------- экран ----------

let editing: string | null = null;
let clock = 0;

const newId = () => `otp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
/** Время в отчёте OTP — по UTC, как в документации рейса. */
const nowHm = () => {
  const d = new Date();
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
};
const ddmm = (iso: string) => (iso ? `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(2, 4)}` : '—');
/** Сегодняшняя дата по UTC — чтобы дата отчёта не расходилась с временем в UTC около полуночи. */
const utcIso = (d: Date) => d.toISOString().slice(0, 10);
const AIRCRAFT: OtpAircraft[] = ['A320', 'A321', 'A330'];

/** Норматив пункта для подсказки рядом с длительностью. */
function normOf(no: string, ac: OtpAircraft): number | null {
  const n = normsFor(ac);
  return no === '4' ? n.cleaning : no === '7' ? n.catering : no === '13' ? n.boarding : null;
}

function durationBadge(r: OtpReport, no: string): string {
  const d = rangeMinutes(r.values[no]);
  if (d == null) return '';
  const norm = normOf(no, r.aircraft);
  const over = norm != null && d > norm;
  return `<span class="otp-dur${over ? ' over' : ''}">${d} мин${norm != null ? ` · норма ${norm}` : ''}</span>`;
}

/** Пункты, которые пользователь пропустил кнопкой «Дальше» (до конца сеанса). */
const skipped = new Map<string, Set<string>>();

/** Следующий незаполненный пункт по порядку бланка и какая его часть пуста. */
function nextStep(r: OtpReport): { it: OtpItem; part: number } | null {
  const skip = skipped.get(r.id);
  for (const it of OTP_ITEMS) {
    const v = r.values[it.no] ?? '';
    if (v === NA || skip?.has(it.no) || /опционально/i.test(it.label)) continue;
    if (it.kind === 'range' || it.kind === 'pair') {
      const [a = '', b = ''] = v.split('/');
      if (!a) return { it, part: 0 };
      if (!b) return { it, part: 1 };
    } else if (!v) return { it, part: 0 };
  }
  return null;
}

/** Подпись шага: «Клининг — окончание», «Прибытие 1 автобуса». */
function stepLabel(it: OtpItem, part: number): string {
  if (it.kind === 'range') return `${it.label.replace(/\.?\s*Начало\/окончание$/i, '')} — ${part ? 'окончание' : 'начало'}`;
  if (it.kind === 'pair') {
    const m = /^(.*?)(\d)\s*автобуса\/(\d)\s*автобуса$/i.exec(it.label);
    return m ? `${m[1]}${m[part ? 3 : 2]} автобуса` : `${it.label} — ${part ? '2-й' : '1-й'}`;
  }
  return it.label;
}

function nextBarHtml(r: OtpReport, esc: OtpCtx['esc']): string {
  const n = nextStep(r);
  if (!n) return `<div class="otp-next done" id="otp-next">${icon('check')}<span>Все пункты заполнены — можно отправлять</span></div>`;
  const timed = n.it.kind === 'time' || n.it.kind === 'range' || n.it.kind === 'pair';
  return `<div class="otp-next" id="otp-next" data-next-no="${esc(n.it.no)}" data-next-part="${n.part}">
    <div class="otp-next-lbl"><span class="otp-no">${esc(n.it.no)}</span><span>${esc(stepLabel(n.it, n.part))}</span></div>
    <div class="otp-next-acts">
      <button type="button" class="btn ghost small" data-next-skip>Дальше</button>
      <button type="button" class="btn primary" data-next-go>${timed ? `${icon('clock')}<span>Отметить <b class="otp-now">${nowHm()}</b> UTC</span>` : `${icon('edit')}<span>Ввести</span>`}</button>
    </div>
  </div>`;
}

function progressHtml(r: OtpReport): string {
  const f = otpFilled(r);
  return `<div class="otp-prog" role="progressbar" aria-valuemin="0" aria-valuemax="${OTP_ITEMS.length}" aria-valuenow="${f}" aria-label="Заполнено пунктов"><i style="width:${((f / OTP_ITEMS.length) * 100).toFixed(1)}%"></i></div><span class="muted small">${f}/${OTP_ITEMS.length}</span>`;
}

const reverseRoute = (route: string) =>
  route
    .split(/\s*[-–—]\s*/)
    .filter(Boolean)
    .reverse()
    .join('-');

function itemRow(r: OtpReport, it: OtpItem, esc: OtpCtx['esc']): string {
  const v = r.values[it.no] ?? '';
  const na = v === NA;
  const two = it.kind === 'range' || it.kind === 'pair';
  const [a, b] = two ? v.split('/') : [v];
  const timeInput = (part: number, val: string, ph: string) =>
    `<input type="text" inputmode="numeric" maxlength="5" class="otp-time" data-part="${part}" value="${na ? '' : esc(val ?? '')}" placeholder="${ph}" ${na ? 'disabled' : ''} aria-label="${esc(it.label)}: ${ph}" />`;
  let body = '';
  if (it.kind === 'time') body = `${timeInput(0, a, 'чч:мм')}<button type="button" class="btn small ghost" data-now ${na ? 'disabled' : ''}>Сейчас</button>`;
  else if (two) {
    const ph = it.kind === 'pair' ? ['1-й', '2-й'] : ['начало', 'конец'];
    body = `${timeInput(0, a, ph[0])}<span class="otp-sep">/</span>${timeInput(1, b, ph[1])}<button type="button" class="btn small ghost" data-now ${na ? 'disabled' : ''}>Сейчас</button>`;
  } else if (it.kind === 'count')
    body = `<input type="text" inputmode="numeric" maxlength="4" class="otp-count" value="${na ? '' : esc(v)}" placeholder="кол-во" ${na ? 'disabled' : ''} aria-label="${esc(it.label)}" />`;
  else {
    const m = /^(трап|телетрап)\s*(\d*)$/i.exec(v);
    const kind = m?.[1]?.toLowerCase() ?? '';
    body = ['трап', 'телетрап']
      .map((k) => `<button type="button" class="chip${kind === k ? ' active' : ''}" data-ramp="${k}" ${na ? 'disabled' : ''}>${k}</button>`)
      .join('') + `<input type="text" inputmode="numeric" maxlength="2" class="otp-count" data-ramp-n value="${na ? '' : esc(m?.[2] ?? '')}" placeholder="кол-во" ${na ? 'disabled' : ''} aria-label="${esc(it.label)}: количество" />`;
  }
  return `<li class="otp-item${na ? ' is-na' : ''}${v && !na ? ' is-done' : ''}" data-no="${esc(it.no)}">
    <div class="otp-label"><span class="otp-no">${esc(it.no)}</span><span>${esc(it.label)}</span>${two ? `<span class="otp-dur-slot">${durationBadge(r, it.no)}</span>` : ''}</div>
    <div class="otp-input">${body}<button type="button" class="chip otp-na${na ? ' active' : ''}" data-na aria-pressed="${na}">n/a</button></div>
  </li>`;
}

function listHtml(ctx: OtpCtx): string {
  const { esc } = ctx;
  const rows = [...store.reports].sort((a, b) => (b.date + b.updatedAt).localeCompare(a.date + a.updatedAt));
  return `
    <section class="page otp-page">
      <div class="page-head">
        <h1>Отчёт OTP</h1>
        <p class="muted">Технологический график движения рейса. Заполняйте по ходу рейса, даже без сети: всё хранится на телефоне и уходит в аккаунт, когда есть связь.</p>
      </div>
      ${ctx.offlineChip()}
      <button type="button" class="btn primary otp-new" data-otp-new>${icon('plus')}<span>Новый отчёт</span></button>
      ${
        rows.length
          ? `<div class="card"><ul class="otp-list">${rows
              .map((r) => {
                const dev = otpDeviations(r).length;
                return `<li><button type="button" class="otp-row" data-otp-open="${esc(r.id)}">
                  <span class="otp-row-date">${ddmm(r.date)}</span>
                  <b>${esc([r.flightNo, r.route].filter(Boolean).join(' · ') || 'Без номера')}</b>
                  <span class="muted small">${otpFilled(r)}/${OTP_ITEMS.length}${r.aircraft ? ` · ${r.aircraft}` : ''}</span>
                  ${dev ? `<span class="otp-dev-badge">${dev} откл.</span>` : ''}
                  ${store.dirty.includes(r.id) ? `<span class="otp-dot" title="Ещё не в аккаунте"></span>` : ''}
                </button></li>`;
              })
              .join('')}</ul></div>`
          : `<p class="muted otp-empty">Отчётов пока нет.</p>`
      }
    </section>`;
}

function editorHtml(r: OtpReport, ctx: OtpCtx): string {
  const { esc } = ctx;
  const n = normsFor(r.aircraft);
  let items = '';
  for (const it of OTP_ITEMS) {
    if (it.section) items += `${items ? '</ul></div>' : ''}<div class="card otp-section"><div class="card-head"><h2>${esc(it.section)}</h2></div><ul class="otp-items">`;
    items += itemRow(r, it, esc);
  }
  items += '</ul></div>';
  return `
    <section class="page otp-page">
      <div class="otp-top">
        <button type="button" class="btn small ghost" data-otp-back>${icon('chevron', 'icon rot90')}<span>Все отчёты</span></button>
        <div class="otp-progress" id="otp-progress">${progressHtml(r)}</div>
      </div>
      ${ctx.offlineChip()}
      <div class="card">
        <div class="card-head"><h2>Рейс</h2></div>
        <div class="otp-head-grid">
          <label class="field"><span class="field-label">Дата</span><input type="date" data-head="date" value="${esc(r.date)}" /></label>
          <label class="field"><span class="field-label">№ рейса</span><input type="text" data-head="flightNo" value="${esc(r.flightNo)}" placeholder="C6 304" autocapitalize="characters" maxlength="16" /></label>
          <label class="field otp-wide"><span class="field-label">Направление</span><input type="text" data-head="route" value="${esc(r.route)}" placeholder="IST-TAS" autocapitalize="characters" maxlength="32" /></label>
        </div>
        <div class="otp-ac">${AIRCRAFT.map((a) => `<button type="button" class="chip${r.aircraft === a ? ' active' : ''}" data-ac="${a}">${a}</button>`).join('')}</div>
        <p class="otp-utc">${icon('clock')}<span>Время в отчёте — <b>UTC</b>. Сейчас <b class="otp-now">${nowHm()}</b> UTC</span></p>
        <p class="muted small" id="otp-norms">Нормативы ${esc(n.label)}: уборка ${n.cleaning} мин, кейтеринг ${n.catering} мин, посадка ${n.boarding} мин.</p>
      </div>
      ${items}
      <div class="card">
        <div class="card-head"><h2>Примечания</h2></div>
        <div id="otp-devs">${devsHtml(r, esc)}</div>
        <textarea id="otp-notes" rows="3" maxlength="2000" placeholder="${esc(otpAutoNotes(r))}">${esc(r.notes)}</textarea>
        <p class="muted small">Пусто — в отчёт пойдёт фраза из подсказки. Подробности отклонений — в «Отчёте о рейсе» задания на полёт.</p>
      </div>
      ${nextBarHtml(r, esc)}
      <div class="otp-actions">
        <button type="button" class="btn primary" data-otp-copy>${icon('copy')}<span>Скопировать текст</span></button>
        ${'share' in navigator ? `<button type="button" class="btn" data-otp-share>${icon('arrowUpRight')}<span>Отправить</span></button>` : ''}
        ${ctx.telegramLinked() ? `<button type="button" class="btn" data-otp-bot>${icon('receipt')}<span>PDF в чат бота</span></button>` : ''}
        ${ctx.inTelegram ? '' : `<button type="button" class="btn" data-otp-print>${icon('printer')}<span>Печать</span></button>`}
        <button type="button" class="btn" data-otp-reverse>${icon('refresh')}<span>Обратный рейс</span></button>
        <button type="button" class="btn ghost danger-text" data-otp-delete>${icon('trash')}<span>Удалить</span></button>
      </div>
    </section>`;
}

function devsHtml(r: OtpReport, esc: OtpCtx['esc']): string {
  const d = otpDeviations(r);
  return d.length ? `<ul class="otp-devs">${d.map((x) => `<li>${icon('alert')}<span>п. ${esc(x.no)}: ${esc(x.text)}</span></li>`).join('')}</ul>` : '';
}

/** Печатный бланк: два рейса на листе, как в бумажном отчёте. */
/** Рейс и его пара за те же сутки (туда-обратно) — по порядку, как на бумажном бланке. */
function sheetCols(r: OtpReport): OtpReport[] {
  const pair = [...store.reports]
    .filter((x) => x.id !== r.id && x.date && r.date && Math.abs(Date.parse(x.date) - Date.parse(r.date)) <= 86400000)
    .sort((a, b) => a.date.localeCompare(b.date))[0];
  return pair ? [r, pair].sort((a, b) => (a.date + a.updatedAt).localeCompare(b.date + b.updatedAt)) : [r];
}

function printSheet(r: OtpReport, ctx: OtpCtx) {
  const { esc } = ctx;
  const cols = sheetCols(r);
  const head = (x: OtpReport) => `${ddmm(x.date)}<br>${esc([x.flightNo, x.route].filter(Boolean).join(' / '))}`;
  let rows = '';
  for (const it of OTP_ITEMS) {
    if (it.section && it.section !== 'Подготовка') rows += `<tr class="sec"><th colspan="${2 + cols.length}">${esc(it.section)}</th></tr>`;
    rows += `<tr><td>${esc(it.no)}</td><td>${esc(it.label)}</td>${cols.map((x) => `<td>${esc(x.values[it.no] ?? '')}</td>`).join('')}</tr>`;
  }
  const w = document.createElement('div');
  w.className = 'otp-print';
  w.innerHTML = `<h2>Отчёт OTP — технологический график движения рейса</h2>
    <p class="sign">${esc(ctx.crewName())} <span>ФИО бп-бригадира, подпись</span></p>
    <table><thead><tr><th></th><th>Технологический график<br><small>время UTC</small></th>${cols.map((x) => `<th>Дата / № рейса направление<br><b>${head(x)}</b></th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>
    <p><b>Примечания:</b> ${cols.map((x) => esc((cols.length > 1 ? `${x.flightNo || ddmm(x.date)}: ` : '') + otpNotes(x))).join('<br>')}</p>`;
  document.body.appendChild(w);
  document.body.classList.add('printing-otp');
  const done = () => {
    document.body.classList.remove('printing-otp');
    w.remove();
    window.removeEventListener('afterprint', done);
  };
  window.addEventListener('afterprint', done);
  window.print();
  setTimeout(done, 60000);
}

function upsellHtml(ctx: OtpCtx): string {
  const n = store.reports.length;
  return `
    <section class="page otp-page">
      <div class="page-head">
        <h1>Отчёт OTP</h1>
        <p class="muted">Технологический график движения рейса — готовый шаблон бумажного отчёта бригадира.</p>
      </div>
      <div class="card otp-upsell">
        <div class="card-head">${icon('crown')}<h2>Доступно в CrewPay Pro</h2></div>
        <ul class="otp-feats">
          <li>${icon('check')}<span>Все пункты бланка: время кнопкой «Сейчас», n/a, трапы, автобусы</span></li>
          <li>${icon('check')}<span>Сверка с нормативами A320/A321 и A330 и готовая фраза для «Примечаний»</span></li>
          <li>${icon('check')}<span>Работает без сети — в самолёте и на перроне</span></li>
          <li>${icon('check')}<span>Скопировать текстом или распечатать как бланк</span></li>
        </ul>
        ${n ? `<p class="muted small">На этом телефоне сохранено отчётов: ${n}. Они откроются снова с Pro.</p>` : ''}
        <button type="button" class="btn primary" data-otp-pro>${icon('crown')}<span>${ctx.inTelegram ? 'Оформить Pro на сайте' : 'Оформить Pro'}</span></button>
        ${ctx.inTelegram ? `<p class="muted small">Или командой /pro в боте.</p>` : ''}
      </div>
    </section>`;
}

export function renderOtp(root: HTMLElement, ctx: OtpCtx) {
  if (!ctx.isPro()) {
    root.innerHTML = upsellHtml(ctx);
    root.querySelector('[data-otp-pro]')?.addEventListener('click', () => ctx.openPro());
    return;
  }
  const r = editing ? store.reports.find((x) => x.id === editing) : undefined;
  if (!r) editing = null;
  root.innerHTML = r ? editorHtml(r, ctx) : listHtml(ctx);
  if (!r) {
    bindList(root, ctx);
    // Список: подтянуть отчёты с других устройств и показать, если пришло новое.
    void otpSync(ctx).then((changed) => {
      if (changed && !editing && root.querySelector('.otp-page')) renderOtp(root, ctx);
    });
    return;
  }
  bindEditor(root, r, ctx);
}

function bindList(root: HTMLElement, ctx: OtpCtx) {
  root.querySelector('[data-otp-new]')?.addEventListener('click', () => {
    const last = ctx.lastFlight();
    const today = utcIso(new Date());
    const prev = [...store.reports].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    const r: OtpReport = {
      id: newId(),
      date: last?.date === today ? last.date : today,
      flightNo: '',
      route: last?.date === today ? last.route : '',
      aircraft: prev?.aircraft ?? '',
      values: {},
      notes: '',
      updatedAt: new Date().toISOString(),
    };
    store.reports.push(r);
    touch(r, ctx);
    editing = r.id;
    haptic.tap();
    renderOtp(root, ctx);
    window.scrollTo({ top: 0 });
  });
  root.querySelectorAll<HTMLButtonElement>('[data-otp-open]').forEach((b) =>
    b.addEventListener('click', () => {
      editing = b.dataset.otpOpen!;
      renderOtp(root, ctx);
      window.scrollTo({ top: 0 });
    }),
  );
}

function bindEditor(root: HTMLElement, r: OtpReport, ctx: OtpCtx) {
  const { esc } = ctx;
  const refresh = () => {
    const p = root.querySelector('#otp-progress');
    if (p) p.innerHTML = progressHtml(r);
    const nb = root.querySelector('#otp-next');
    if (nb) nb.outerHTML = nextBarHtml(r, esc);
    const d = root.querySelector('#otp-devs');
    if (d) d.innerHTML = devsHtml(r, esc);
    const notes = root.querySelector<HTMLTextAreaElement>('#otp-notes');
    if (notes) notes.placeholder = otpAutoNotes(r);
    for (const no of ['4', '7', '13']) {
      const slot = root.querySelector(`.otp-item[data-no="${no}"] .otp-dur-slot`);
      if (slot) slot.innerHTML = durationBadge(r, no);
    }
  };
  const rerenderItem = (li: HTMLElement) => {
    const it = OTP_ITEMS.find((x) => x.no === li.dataset.no)!;
    const tmp = document.createElement('ul');
    tmp.innerHTML = itemRow(r, it, esc);
    li.replaceWith(tmp.firstElementChild!);
    refresh();
  };
  const set = (no: string, v: string) => {
    if (v) r.values[no] = v;
    else delete r.values[no];
    touch(r, ctx);
  };
  /** Значение пункта из полей ввода строки. */
  const readRow = (li: HTMLElement): string => {
    const it = OTP_ITEMS.find((x) => x.no === li.dataset.no)!;
    if (it.kind === 'ramp') {
      const kind = li.querySelector<HTMLElement>('[data-ramp].active')?.dataset.ramp ?? '';
      const n = li.querySelector<HTMLInputElement>('[data-ramp-n]')!.value.replace(/\D/g, '');
      return kind ? `${kind}${n ? ` ${n}` : ''}` : n;
    }
    if (it.kind === 'count') return li.querySelector<HTMLInputElement>('.otp-count')!.value.replace(/\D/g, '');
    const parts = [...li.querySelectorAll<HTMLInputElement>('.otp-time')].map((i) => i.value.trim());
    return parts.length === 2 ? (parts[0] || parts[1] ? `${parts[0]}/${parts[1]}` : '') : parts[0];
  };

  root.querySelector('[data-otp-back]')?.addEventListener('click', () => {
    editing = null;
    renderOtp(root, ctx);
    window.scrollTo({ top: 0 });
  });

  root.querySelectorAll<HTMLInputElement>('[data-head]').forEach((i) =>
    i.addEventListener('input', () => {
      const k = i.dataset.head as 'date' | 'flightNo' | 'route';
      r[k] = k === 'date' ? i.value : i.value.toUpperCase();
      touch(r, ctx);
    }),
  );
  root.querySelectorAll<HTMLButtonElement>('[data-ac]').forEach((b) =>
    b.addEventListener('click', () => {
      r.aircraft = r.aircraft === b.dataset.ac ? '' : (b.dataset.ac as OtpAircraft);
      touch(r, ctx);
      root.querySelectorAll<HTMLButtonElement>('[data-ac]').forEach((x) => x.classList.toggle('active', x.dataset.ac === r.aircraft));
      const n = normsFor(r.aircraft);
      const p = root.querySelector('#otp-norms');
      if (p) p.textContent = `Нормативы ${n.label}: уборка ${n.cleaning} мин, кейтеринг ${n.catering} мин, посадка ${n.boarding} мин.`;
      haptic.tick();
      refresh();
    }),
  );

  const items = root.querySelectorAll<HTMLElement>('.otp-items');
  items.forEach((ul) => {
    ul.addEventListener('input', (e) => {
      const li = (e.target as HTMLElement).closest<HTMLElement>('.otp-item');
      if (!li) return;
      set(li.dataset.no!, readRow(li));
      li.classList.toggle('is-done', !!r.values[li.dataset.no!]);
      refresh();
    });
    // «2140» → «21:40» при выходе из поля.
    ul.addEventListener('focusout', (e) => {
      const i = e.target as HTMLInputElement;
      if (!i.classList?.contains('otp-time') || !i.value) return;
      const t = normTime(i.value);
      if (t && t !== i.value) {
        i.value = t;
        const li = i.closest<HTMLElement>('.otp-item')!;
        set(li.dataset.no!, readRow(li));
        refresh();
      }
      i.classList.toggle('invalid', !t);
    });
    ul.addEventListener('click', (e) => {
      const t = e.target as HTMLElement;
      const li = t.closest<HTMLElement>('.otp-item');
      if (!li) return;
      const no = li.dataset.no!;
      if (t.closest('[data-na]')) {
        set(no, r.values[no] === NA ? '' : NA);
        haptic.tick();
        return rerenderItem(li);
      }
      if (t.closest('[data-now]')) {
        // Первое пустое поле строки — текущее время телефона.
        const empty = [...li.querySelectorAll<HTMLInputElement>('.otp-time')].find((i) => !i.value.trim());
        if (!empty) return ctx.toast('Время уже заполнено — исправьте вручную');
        empty.value = nowHm();
        empty.classList.remove('invalid');
        set(no, readRow(li));
        li.classList.add('is-done');
        haptic.tap();
        return refresh();
      }
      const ramp = t.closest<HTMLButtonElement>('[data-ramp]');
      if (ramp) {
        li.querySelectorAll('[data-ramp]').forEach((x) => x.classList.toggle('active', x === ramp && !ramp.classList.contains('active')));
        set(no, readRow(li));
        li.classList.toggle('is-done', !!r.values[no]);
        haptic.tick();
        refresh();
      }
    });
  });

  // Панель «Следующий пункт»: одна кнопка ставит текущее время в следующий пустой пункт.
  root.querySelector('.otp-page')?.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const bar = t.closest<HTMLElement>('#otp-next');
    if (!bar?.dataset.nextNo) return;
    const no = bar.dataset.nextNo;
    const part = Number(bar.dataset.nextPart);
    const li = root.querySelector<HTMLElement>(`.otp-item[data-no="${CSS.escape(no)}"]`);
    if (!li) return;
    if (t.closest('[data-next-skip]')) {
      if (!skipped.has(r.id)) skipped.set(r.id, new Set());
      skipped.get(r.id)!.add(no);
      haptic.tick();
      return refresh();
    }
    if (!t.closest('[data-next-go]')) return;
    const inputs = [...li.querySelectorAll<HTMLInputElement>('.otp-time')];
    if (!inputs.length) {
      li.scrollIntoView({ block: 'center', behavior: 'smooth' });
      li.querySelector<HTMLInputElement>('input:not([disabled])')?.focus({ preventScroll: true });
      return;
    }
    const input = inputs[part] ?? inputs[0];
    input.value = nowHm();
    input.classList.remove('invalid');
    set(no, readRow(li));
    li.classList.add('is-done');
    li.classList.remove('flash');
    void li.offsetWidth;
    li.classList.add('flash');
    haptic.ok();
    refresh();
  });
  clearInterval(clock);
  clock = window.setInterval(() => {
    const now = root.querySelectorAll('.otp-now');
    if (!now.length) return clearInterval(clock);
    for (const n of now) n.textContent = nowHm();
  }, 15_000);

  root.querySelector('[data-otp-reverse]')?.addEventListener('click', () => {
    const back: OtpReport = {
      id: newId(),
      date: r.date,
      flightNo: '',
      route: reverseRoute(r.route),
      aircraft: r.aircraft,
      values: {},
      notes: '',
      updatedAt: new Date().toISOString(),
    };
    store.reports.push(back);
    touch(back, ctx);
    editing = back.id;
    haptic.tap();
    renderOtp(root, ctx);
    window.scrollTo({ top: 0 });
    ctx.toast(back.route ? `Новый отчёт: ${back.route}` : 'Новый отчёт на ту же дату');
  });

  const notes = root.querySelector<HTMLTextAreaElement>('#otp-notes')!;
  notes.addEventListener('input', () => {
    r.notes = notes.value;
    touch(r, ctx);
  });

  const text = () => otpText(r, ctx.crewName());
  root.querySelector('[data-otp-copy]')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text());
      haptic.ok();
      ctx.toast('Отчёт скопирован');
    } catch {
      ctx.toast('Не удалось скопировать');
    }
  });
  root.querySelector('[data-otp-share]')?.addEventListener('click', () => {
    void navigator.share({ title: 'Отчёт OTP', text: text() }).catch(() => {});
  });
  root.querySelector('[data-otp-print]')?.addEventListener('click', () => printSheet(r, ctx));
  root.querySelector<HTMLButtonElement>('[data-otp-bot]')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    if (!navigator.onLine) return ctx.toast('Нет сети — отправим, когда появится связь. Пока можно скопировать текст.');
    btn.disabled = true;
    try {
      const cols = sheetCols(r);
      await api.otpSend(cols);
      haptic.ok();
      ctx.toast(cols.length > 1 ? 'Бланк на оба рейса — в чате бота' : 'Бланк — в чате бота');
    } catch (err) {
      ctx.toast(err instanceof Error ? err.message : 'Не удалось отправить');
    } finally {
      btn.disabled = false;
    }
  });
  root.querySelector('[data-otp-delete]')?.addEventListener('click', async () => {
    if (!(await ctx.confirm('Удалить этот отчёт OTP?', 'Удалить'))) return;
    store.reports = store.reports.filter((x) => x.id !== r.id);
    store.dirty = store.dirty.filter((x) => x !== r.id);
    store.deleted.push(r.id);
    persist();
    syncSoon(ctx);
    editing = null;
    renderOtp(root, ctx);
    ctx.toast('Отчёт удалён');
  });
}
