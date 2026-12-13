// Календарь рейсов (iCalendar, RFC 5545): подписка из Google / Apple Календаря по ссылке.
// Рейс со временем вылета (из ростера) — событие со временем и напоминанием; без времени — на весь день.
import { type FlightForm, parseDuration } from './flights';

/** За сколько до вылета напомнить (явка обычно за 1,5–2 ч — напоминание с запасом на дорогу). */
export const ALARM_BEFORE_MIN = 180;

const pad = (n: number) => String(n).padStart(2, '0');
const utcStamp = (d: Date) =>
  `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00Z`;
const dateOnly = (iso: string) => iso.replace(/-/g, '');

/** Экранирование текста по RFC 5545. */
const text = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

/** Строки длиннее 75 байт переносятся (продолжение начинается с пробела). */
function fold(line: string): string {
  const out: string[] = [];
  let cur = '';
  let bytes = 0;
  for (const ch of line) {
    const b = new TextEncoder().encode(ch).length;
    if (bytes + b > (out.length ? 74 : 75)) {
      out.push(cur);
      cur = '';
      bytes = 0;
    }
    cur += ch;
    bytes += b;
  }
  out.push(cur);
  return out.join('\r\n ');
}

/** Момент вылета в UTC; null — время вылета неизвестно. */
export function departureUtc(f: Pick<FlightForm, 'date' | 'dep' | 'depTz'>): Date | null {
  if (!f.dep || f.depTz == null || !/^\d{4}-\d{2}-\d{2}$/.test(f.date)) return null;
  const [h, m] = f.dep.split(':').map(Number);
  const [y, mo, d] = f.date.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d, h, m) - f.depTz * 3600_000);
}

const nextDay = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + 1));
  return `${t.getUTCFullYear()}${pad(t.getUTCMonth() + 1)}${pad(t.getUTCDate())}`;
};

export function buildIcs(flights: FlightForm[], opts: { now?: Date; host?: string; name?: string } = {}): string {
  const now = opts.now ?? new Date();
  const host = opts.host ?? 'crewpay.uz';
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//CrewPay//Flights//RU',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${text(opts.name ?? 'CrewPay — рейсы')}`,
    'X-PUBLISHED-TTL:PT1H',
    'REFRESH-INTERVAL;VALUE=DURATION:PT1H',
  ];
  const seen = new Set<string>();
  for (const f of flights) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f.date) || !f.route || seen.has(f.id)) continue;
    seen.add(f.id);
    const block = parseDuration(f.block);
    const night = parseDuration(f.night);
    const title = `${f.dh ? 'DH ' : '✈ '}${f.route}`;
    const info = [
      f.block ? `${f.dh ? 'Перелёт' : 'Полётное'} ${f.block}` : '',
      night > 0 ? `ночные ${f.night}` : '',
      f.dep ? `вылет ${f.dep} местн.` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    lines.push('BEGIN:VEVENT', `UID:${text(f.id)}@${host}`, `DTSTAMP:${utcStamp(now)}`, `SUMMARY:${text(title)}`);
    const dep = departureUtc(f);
    if (dep) {
      const dur = Number.isFinite(block) && block > 0 ? block : 60;
      lines.push(`DTSTART:${utcStamp(dep)}`, `DTEND:${utcStamp(new Date(dep.getTime() + dur * 60_000))}`);
    } else lines.push(`DTSTART;VALUE=DATE:${dateOnly(f.date)}`, `DTEND;VALUE=DATE:${nextDay(f.date)}`, 'TRANSP:TRANSPARENT');
    if (info) lines.push(`DESCRIPTION:${text(`${info}\nCrewPay`)}`);
    if (dep)
      lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${text(`Вылет ${f.route} в ${f.dep}`)}`, `TRIGGER:-PT${ALARM_BEFORE_MIN}M`, 'END:VALARM');
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}
