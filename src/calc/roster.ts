// Ростер Meridian Crew (скриншоты расписания) → рейсы.
// OCR делается отдельно (src/ocr.ts, прямо на телефоне); здесь — разбор распознанного текста.

/** Строка текста со всего скриншота. */
export interface OcrLine {
  text: string;
  /** Вертикальная середина строки, px. */
  y: number;
}

/** Слово из левой колонки с датами («Sun», «13», «Dec»). */
export interface OcrWord {
  text: string;
  y: number;
  confidence: number;
}

export interface OcrPage {
  width: number;
  height: number;
  lines: OcrLine[];
  dates: OcrWord[];
}

export interface RosterFlight {
  /** Дата вылета по местному времени, YYYY-MM-DD. */
  date: string;
  from: string;
  to: string;
  /** Местное время вылета «14:05» и пояс аэропорта вылета, часы. */
  dep: string;
  depTz: number;
  arr: string;
  arrTz: number;
  /** Плановое полётное время, минуты. */
  blockMin: number;
  /** Ночные минуты (22:00–06:00 по Ташкенту). */
  nightMin: number;
}

const MONTHS: [RegExp, number][] = [
  [/^[jli]an/i, 1],
  [/^feb/i, 2],
  [/^mar/i, 3],
  [/^apr/i, 4],
  [/^ma[yv]/i, 5],
  [/^[jli]un/i, 6],
  [/^[jli]ul/i, 7],
  [/^aug/i, 8],
  [/^sep/i, 9],
  [/^oct/i, 10],
  [/^nov/i, 11],
  [/^dec/i, 12],
];

const FLIGHT =
  /\b([A-Z]{3})\s+(\d{1,2}):(\d{2})\s*[zZ2][^\d\s-]*\s*(-?\d[\d.]*)\s+(\d{1,2})\s*h(?:\s*(\d{1,2})\s*min)?\s+(\d{1,2}):(\d{2})\S*?\s*[zZ2][^\d\s-]*\s*(-?\d[\d.]*)\s+([A-Z]{3})\b/;

/** «5.00» → 5, «500» → 5, «530» → 5,5, «-3.00» → −3. */
export function parseTz(raw: string): number | null {
  const neg = raw.startsWith('-');
  const s = raw.replace(/^-/, '');
  let h: number;
  let m: number;
  if (s.includes('.')) [h, m] = s.split('.').map(Number) as [number, number];
  else if (/^\d{3,4}$/.test(s)) [h, m] = [Number(s.slice(0, -2)), Number(s.slice(-2))];
  else if (/^\d{1,2}$/.test(s)) [h, m] = [Number(s), 0];
  else return null;
  if (!Number.isFinite(h) || !Number.isFinite(m ?? 0) || h > 14 || (m ?? 0) >= 60) return null;
  return (neg ? -1 : 1) * (h + (m ?? 0) / 60);
}

/** Строка рейса «TAS 14:05 z5.00 1h 30 min 15:35z500 ALA» → поля; null — не рейс. */
export function parseFlightLine(text: string) {
  const m = FLIGHT.exec(text.replace(/[|]/g, ' '));
  if (!m) return null;
  const depTz = parseTz(m[4]);
  const arrTz = parseTz(m[9]);
  const blockMin = Number(m[5]) * 60 + Number(m[6] ?? 0);
  if (depTz == null || arrTz == null || !(blockMin > 0) || blockMin > 20 * 60) return null;
  const hhmm = (h: string, mm: string) => `${h.padStart(2, '0')}:${mm}`;
  if (Number(m[2]) > 23 || Number(m[3]) > 59 || Number(m[7]) > 23 || Number(m[8]) > 59) return null;
  return { from: m[1], to: m[10], dep: hhmm(m[2], m[3]), depTz, arr: hhmm(m[7], m[8]), arrTz, blockMin };
}

/** Ночные минуты полёта: пересечение с 22:00–06:00 по времени базы (Ташкент, UTC+5). */
export function nightMinutes(dep: string, depTz: number, blockMin: number, baseTz = 5, from = 22 * 60, to = 6 * 60): number {
  const [h, mi] = dep.split(':').map(Number);
  // Минуты от полуночи даты вылета по времени базы.
  const start = h * 60 + mi + Math.round((baseTz - depTz) * 60);
  const end = start + blockMin;
  let night = 0;
  // Ночи, которые может задеть полёт: от предыдущих суток до последующих.
  for (let d = Math.floor(start / 1440) - 1; d <= Math.floor(end / 1440) + 1; d++) {
    const a = d * 1440 + from;
    const b = (d + 1) * 1440 + to;
    night += Math.max(0, Math.min(end, b) - Math.max(start, a));
  }
  return night;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Год для дня/месяца из ростера: ближайший к сегодняшней дате. */
function nearestYear(month: number, day: number, today: string): number {
  const y = Number(today.slice(0, 4));
  const t = Date.parse(today);
  return [y - 1, y, y + 1].sort((a, b) => Math.abs(Date.parse(`${a}-${pad(month)}-${pad(day)}`) - t) - Math.abs(Date.parse(`${b}-${pad(month)}-${pad(day)}`) - t))[0];
}

/** Даты в левой колонке: числа и месяцы под ними → дата для каждой позиции по вертикали. */
function pageDates(page: OcrPage, today: string): { y: number; date: string }[] {
  const words = page.dates.filter((w) => w.confidence >= 50);
  const nums = words
    .filter((w) => /^\d{1,2}$/.test(w.text) && Number(w.text) >= 1 && Number(w.text) <= 31)
    .map((w) => ({ y: w.y, day: Number(w.text), month: 0 }))
    .sort((a, b) => a.y - b.y);
  if (!nums.length) return [];
  const near = page.width * 0.12;
  for (const w of words) {
    const month = MONTHS.find(([re]) => re.test(w.text))?.[1];
    if (!month) continue;
    // Месяц подписан под числом.
    const n = nums.filter((x) => w.y > x.y && w.y - x.y < near).sort((a, b) => w.y - a.y - (w.y - b.y))[0];
    if (n) n.month = month;
  }
  const anchor = nums.findIndex((n) => n.month);
  if (anchor < 0) return [];
  // Пустые дни без подписи месяца: идём от известного, на переходе 31 → 1 меняем месяц.
  for (let i = anchor + 1; i < nums.length; i++)
    if (!nums[i].month) nums[i].month = nums[i].day < nums[i - 1].day ? (nums[i - 1].month % 12) + 1 : nums[i - 1].month;
  for (let i = anchor - 1; i >= 0; i--)
    if (!nums[i].month) nums[i].month = nums[i].day > nums[i + 1].day ? ((nums[i + 1].month + 10) % 12) + 1 : nums[i + 1].month;
  let year = nearestYear(nums[anchor].month, nums[anchor].day, today);
  const out: { y: number; date: string }[] = [];
  // Год сквозной по странице: декабрь → январь — следующий год.
  for (let i = anchor; i < nums.length; i++) {
    if (i > anchor && nums[i].month < nums[i - 1].month) year++;
    out[i] = { y: nums[i].y, date: `${year}-${pad(nums[i].month)}-${pad(nums[i].day)}` };
  }
  year = Number(out[anchor].date.slice(0, 4));
  for (let i = anchor - 1; i >= 0; i--) {
    if (nums[i].month > nums[i + 1].month) year--;
    out[i] = { y: nums[i].y, date: `${year}-${pad(nums[i].month)}-${pad(nums[i].day)}` };
  }
  return out;
}

/** Все рейсы со скриншотов, без повторов (скриншоты могут перекрываться), по дате и времени. */
export function parseRoster(pages: OcrPage[], today: string): RosterFlight[] {
  const seen = new Map<string, RosterFlight>();
  for (const page of pages) {
    const dates = pageDates(page, today);
    if (!dates.length) continue;
    for (const line of page.lines) {
      const f = parseFlightLine(line.text);
      if (!f) continue;
      // День — подпись слева по центру блока своих рейсов. Строка маршрута — верх карточки рейса,
      // центр карточки ниже примерно на 8,5 % ширины экрана; к нему и ищем ближайшую подпись.
      const y = line.y + page.width * 0.085;
      const d = dates.reduce((a, b) => (Math.abs(b.y - y) < Math.abs(a.y - y) ? b : a));
      const flight: RosterFlight = { date: d.date, ...f, nightMin: nightMinutes(f.dep, f.depTz, f.blockMin) };
      seen.set(`${flight.date}|${flight.from}-${flight.to}|${flight.dep}`, flight);
    }
  }
  return [...seen.values()].sort((a, b) => (a.date + a.dep).localeCompare(b.date + b.dep));
}
