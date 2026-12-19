// Отчёт OTP — технологический график движения рейса (заполняет бортпроводник-бригадир / инструктор).
// Пункты и нормативы — как в бумажном бланке; заполняется на телефоне по ходу рейса, в том числе без сети.

export type OtpKind = 'range' | 'time' | 'count' | 'pair' | 'ramp';
export interface OtpItem {
  no: string;
  label: string;
  kind: OtpKind;
  /** Раздел, который начинается с этого пункта. */
  section?: string;
}

export const OTP_ITEMS: OtpItem[] = [
  { no: '1', label: 'Начало/окончание брифинга', kind: 'range', section: 'Подготовка' },
  { no: '2', label: 'Прибытие автобуса CREW на гейт', kind: 'time' },
  { no: '3', label: 'Прибытие экипажа на ВС', kind: 'time' },
  { no: '4', label: 'Клининг. Начало/окончание', kind: 'range' },
  { no: '4A', label: 'Клининг. Кол-во персонала', kind: 'count' },
  { no: '5', label: 'Приём ВС по чек-листам. Начало/окончание', kind: 'range' },
  { no: '6', label: 'Приём бытового имущества. Начало/окончание', kind: 'range' },
  { no: '7', label: 'Приём кейтеринга. Начало/окончание', kind: 'range' },
  { no: '7A', label: 'Приём кейтеринга. Кол-во персонала', kind: 'count' },
  { no: '-', label: 'Кол-во загруженных порций питания', kind: 'count' },
  { no: '8', label: 'Досмотр на АБ. Начало/окончание', kind: 'range' },
  { no: '9', label: 'Прибытие доп. заказов (опционально)', kind: 'time' },
  { no: '10', label: 'Готовность к посадке пассажиров (салон)', kind: 'time', section: 'Посадка пассажиров' },
  { no: '11', label: 'Готовность к посадке пассажиров (финальная)', kind: 'time' },
  { no: '12', label: 'Посадка пассажиров особых категорий. Начало/окончание', kind: 'range' },
  { no: '13', label: 'Посадка основных пассажиров. Начало/окончание', kind: 'range' },
  { no: '14', label: 'Прибытие 1 автобуса/2 автобуса', kind: 'pair' },
  { no: '15', label: 'Прибытие 3 автобуса/4 автобуса', kind: 'pair' },
  { no: '16', label: 'Прибытие 5 автобуса/6 автобуса', kind: 'pair' },
  { no: '17', label: 'Трапы (трап/телетрап), кол-во', kind: 'ramp' },
  { no: '18', label: 'Перевозочные документы на борту', kind: 'time' },
  { no: '19', label: 'Закрытие дверей', kind: 'time' },
  { no: '20', label: 'Фактическое время взлёта', kind: 'time' },
  { no: '21', label: 'Высадка основных пассажиров. Начало/окончание', kind: 'range', section: 'Высадка пассажиров' },
  { no: '22', label: 'Прибытие 1 автобуса/2 автобуса', kind: 'pair' },
  { no: '23', label: 'Прибытие 3 автобуса/4 автобуса', kind: 'pair' },
  { no: '24', label: 'Прибытие 5 автобуса/6 автобуса', kind: 'pair' },
  { no: '25', label: 'Трапы (трап/телетрап), кол-во', kind: 'ramp' },
  { no: '26', label: 'Высадка пассажиров особых категорий. Начало/окончание', kind: 'range' },
];

export type OtpAircraft = 'A320' | 'A321' | 'A330' | '';

/** Нормативное время выполнения процедур, минуты (из бланка). */
export const OTP_NORMS: Record<'narrow' | 'wide', { cleaning: number; catering: number; boarding: number; label: string }> = {
  narrow: { cleaning: 10, catering: 7, boarding: 35, label: 'A320 / A321' },
  // A330: кейтеринг FWD 8 мин, AFT 10 мин — бланк даёт одно поле, сверяем с большим.
  wide: { cleaning: 15, catering: 10, boarding: 45, label: 'A330' },
};
export const normsFor = (ac: OtpAircraft) => OTP_NORMS[ac === 'A330' ? 'wide' : 'narrow'];

/**
 * Значение пункта: «n/a» — не применимо; время — «HH:MM»; диапазон и пара — «HH:MM/HH:MM»;
 * кол-во — число; трапы — «телетрап 1» / «трап 2».
 */
export interface OtpReport {
  id: string;
  date: string; // YYYY-MM-DD
  flightNo: string;
  route: string;
  aircraft: OtpAircraft;
  values: Record<string, string>;
  /** Примечания, введённые вручную; пусто — берём автоматические. */
  notes: string;
  updatedAt: string;
}

export const NA = 'n/a';
const TIME = /^([01]?\d|2[0-3]):?([0-5]\d)$/;

/** «2140», «21:40», «9:05» → «21:40»; иначе null. */
export function normTime(s: string): string | null {
  const m = TIME.exec(s.trim());
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : null;
}
const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

/** Длительность «начало/окончание» в минутах (через полночь — тоже). null — не заполнено. */
export function rangeMinutes(v: string | undefined): number | null {
  if (!v) return null;
  const [a, b] = v.split('/').map((x) => normTime(x ?? ''));
  if (!a || !b) return null;
  return (minutes(b) - minutes(a) + 1440) % 1440;
}

export interface OtpDeviation {
  no: string;
  text: string;
}

/** Отклонения от нормативов бланка (уборка, кейтеринг, посадка). */
export function otpDeviations(r: Pick<OtpReport, 'aircraft' | 'values'>): OtpDeviation[] {
  const n = normsFor(r.aircraft);
  const out: OtpDeviation[] = [];
  const check = (no: string, what: string, norm: number) => {
    const d = rangeMinutes(r.values[no]);
    if (d != null && d > norm) out.push({ no, text: `${what} ${d} мин при нормативе ${norm} мин` });
  };
  check('4', 'Уборка салона', n.cleaning);
  check('7', 'Кейтеринг', n.catering);
  check('13', 'Посадка пассажиров', n.boarding);
  return out;
}

/** Готовая фраза для поля «Примечания» — по правилам бланка. */
export function otpAutoNotes(r: Pick<OtpReport, 'aircraft' | 'values'>): string {
  const d = otpDeviations(r);
  if (!d.length) return 'Отклонений по графику движения рейса нет.';
  const nums = d.map((x) => x.no);
  const list = nums.length === 1 ? `пункту ${nums[0]}` : `пунктам ${nums.slice(0, -1).join(', ')} и ${nums[nums.length - 1]}`;
  return `Отклонение от графика по ${list}. См. Отчёт о рейсе.`;
}

export const otpNotes = (r: OtpReport) => r.notes.trim() || otpAutoNotes(r);

/** Сколько пунктов заполнено (включая n/a). */
export function otpFilled(r: Pick<OtpReport, 'values'>): number {
  return OTP_ITEMS.filter((i) => (r.values[i.no] ?? '').trim()).length;
}

/** Текст отчёта — скопировать или отправить в чат. */
export function otpText(r: OtpReport, crewName = ''): string {
  const date = r.date ? `${r.date.slice(8, 10)}.${r.date.slice(5, 7)}.${r.date.slice(2, 4)}` : '';
  const head = [date, [r.flightNo, r.route].filter(Boolean).join(' / '), r.aircraft].filter(Boolean).join(' · ');
  const lines = ['Отчёт OTP — технологический график движения рейса', head, 'Время — UTC'];
  if (crewName) lines.push(`ФИО бп-бригадира: ${crewName}`);
  for (const i of OTP_ITEMS) {
    if (i.section && i.section !== 'Подготовка') lines.push('', i.section);
    const v = (r.values[i.no] ?? '').trim();
    lines.push(`${i.no}. ${i.label}: ${v || '—'}`);
  }
  lines.push('', `Примечания: ${otpNotes(r)}`);
  return lines.join('\n');
}

/** Очистка данных с устройства или из запроса: только известные пункты, короткие строки. */
export function sanitizeOtp(x: unknown): OtpReport | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
  const id = str(o.id, 64);
  if (!/^[\w-]{6,64}$/.test(id)) return null;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(str(o.date, 10)) ? str(o.date, 10) : '';
  const ac = str(o.aircraft, 4);
  const values: Record<string, string> = {};
  const src = o.values && typeof o.values === 'object' ? (o.values as Record<string, unknown>) : {};
  for (const i of OTP_ITEMS) {
    const v = str(src[i.no], 40).trim();
    if (v) values[i.no] = v;
  }
  return {
    id,
    date,
    flightNo: str(o.flightNo, 16).trim(),
    route: str(o.route, 32).trim(),
    aircraft: ac === 'A320' || ac === 'A321' || ac === 'A330' ? ac : '',
    values,
    notes: str(o.notes, 2000),
    updatedAt: str(o.updatedAt, 40) || new Date(0).toISOString(),
  };
}
