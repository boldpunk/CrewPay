// Карточка «Итог месяца» для бота: небо «Синего часа», сумма к выплате и горизонт ночных часов.
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';
import { formatDuration } from '../src/calc/flights';
import { money } from '../src/calc/format';

const FONT_DIR = fileURLToPath(new URL('./fonts/', import.meta.url));

export interface MonthCard {
  /** «Декабрь 2026» */
  month: string;
  /** Должность, если известна. */
  position?: string;
  net: number;
  flightMin: number;
  nightMin: number;
  deadheadMin: number;
  count: number;
}

const W = 1080;
const H = 1080;

const x = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** SVG карточки — отдельно, чтобы проверять без растеризации. */
export function monthCardSvg(c: MonthCard): string {
  const share = c.flightMin > 0 ? Math.min(1, c.nightMin / c.flightMin) : 0;
  const dx = Math.round(W * Math.max(0.04, Math.min(0.96, share)));
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const s = Math.max(0.04, Math.min(0.96, share));
  const [int, rawFrac] = money(c.net).replace(/\u00a0|\u202f/g, ' ').split(',');
  const frac = rawFrac ? rawFrac.padEnd(2, '0') : '';
  const hY = H - 18;
  // Длинные суммы мельче, чтобы влезли в строку.
  const sumSize = int.length > 11 ? 128 : 150;
  const stat = (label: string, value: string, col: number) => `
    <text x="${80 + col * 320}" y="690" class="lbl">${label}</text>
    <text x="${80 + col * 320}" y="752" class="val">${value}</text>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#0A1440"/><stop offset="0.78" stop-color="#12236B"/><stop offset="1" stop-color="#1B2F86"/>
    </linearGradient>
    <radialGradient id="dawn" cx="${dx}" cy="${hY}" r="420" gradientUnits="userSpaceOnUse" gradientTransform="translate(${dx} ${hY}) scale(1.5 0.75) translate(${-dx} ${-hY})">
      <stop offset="0" stop-color="#FFD696" stop-opacity="0.95"/>
      <stop offset="0.22" stop-color="#F7AA46" stop-opacity="0.85"/>
      <stop offset="0.5" stop-color="#E6783C" stop-opacity="0.42"/>
      <stop offset="0.8" stop-color="#965046" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="day" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#6088DE" stop-opacity="0"/>
      <stop offset="${pct(Math.max(0, s - 0.04))}" stop-color="#6088DE" stop-opacity="0"/>
      <stop offset="${pct(Math.min(1, s + 0.22))}" stop-color="#6088DE" stop-opacity="0.5"/>
      <stop offset="1" stop-color="#84A8EC" stop-opacity="0.65"/>
    </linearGradient>
    <linearGradient id="fade" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset="0.55" stop-color="#fff" stop-opacity="0.5"/><stop offset="0.86" stop-color="#fff" stop-opacity="1"/>
    </linearGradient>
    <mask id="up"><rect x="0" y="${H - 420}" width="${W}" height="420" fill="url(#fade)"/></mask>
    <linearGradient id="hz" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#060C2C"/>
      <stop offset="${pct(Math.max(0, s - 0.06))}" stop-color="#0E1A55"/>
      <stop offset="${pct(s)}" stop-color="#F2A33A"/>
      <stop offset="${pct(Math.min(1, s + 0.03))}" stop-color="#FFD9A0"/>
      <stop offset="${pct(Math.min(1, s + 0.12))}" stop-color="#CADBF3"/>
      <stop offset="1" stop-color="#CADBF3"/>
    </linearGradient>
    <linearGradient id="lg" gradientUnits="userSpaceOnUse" x1="30" y1="0" x2="56" y2="0">
      <stop offset="0" stop-color="#F4F7FF"/><stop offset=".55" stop-color="#F2A33A"/><stop offset="1" stop-color="#FFD9A0"/>
    </linearGradient>
    <style>
      text { font-family: Geologica; fill: #F4F7FF; }
      .muted { fill: #A9B7E0; }
      .lbl { font-size: 30px; fill: #A9B7E0; }
      .val { font-size: 46px; font-weight: 600; }
      .chip { font-size: 30px; fill: #A9B7E0; }
    </style>
  </defs>
  <rect width="${W}" height="${H}" fill="url(#sky)"/>
  <g mask="url(#up)">
    <rect x="0" y="${H - 420}" width="${W}" height="420" fill="url(#day)"/>
    <rect x="0" y="${H - 420}" width="${W}" height="420" fill="url(#dawn)"/>
  </g>

  <g transform="translate(80 72) scale(1.125)">
    <rect width="64" height="64" rx="16" fill="#060C2C"/>
    <path d="M44.5 21.5A16.5 16.5 0 1 0 32 47.5" fill="none" stroke="#F4F7FF" stroke-width="6.5" stroke-linecap="round"/>
    <path d="M32 47.5H54" stroke="url(#lg)" stroke-width="6.5" stroke-linecap="round"/>
  </g>
  <text x="172" y="128" font-size="46" font-weight="600">CrewPay</text>
  <text x="${W - 80}" y="128" font-size="34" text-anchor="end" class="muted">${x(c.month)}</text>

  <text x="80" y="330" font-size="36" class="muted">К выплате${c.position ? ` · ${x(c.position)}` : ''}</text>
  <text x="74" y="480" font-size="${sumSize}" font-weight="600" letter-spacing="-5">${x(int)}<tspan font-size="${Math.round(sumSize / 2)}" letter-spacing="-1">${frac ? `,${x(frac)}` : ''}</tspan><tspan font-size="40" font-weight="400" class="muted" dx="14" letter-spacing="0">сум</tspan></text>

  ${stat('Налёт', formatDuration(c.flightMin), 0)}
  ${stat('Ночные', formatDuration(c.nightMin), 1)}
  ${stat(c.deadheadMin ? 'DH' : 'Рейсов', c.deadheadMin ? formatDuration(c.deadheadMin) : String(c.count), 2)}

  ${
    c.flightMin > 0
      ? `<rect x="64" y="${H - 108}" width="${chipW(`ночь ${formatDuration(c.nightMin)} из ${formatDuration(c.flightMin)} — ${Math.round(share * 100)} %`)}" height="52" rx="26" fill="#060B28" fill-opacity="0.74"/>
  <text x="86" y="${H - 72}" class="chip">ночь <tspan fill="#F2A33A" font-weight="600">${formatDuration(c.nightMin)}</tspan> из ${formatDuration(c.flightMin)} — ${Math.round(share * 100)} %</text>
  <rect x="${W - 64 - chipW(`день ${formatDuration(c.flightMin - c.nightMin)}`)}" y="${H - 108}" width="${chipW(`день ${formatDuration(c.flightMin - c.nightMin)}`)}" height="52" rx="26" fill="#060B28" fill-opacity="0.74"/>
  <text x="${W - 86}" y="${H - 72}" class="chip" text-anchor="end">день <tspan fill="#F4F7FF" font-weight="600">${formatDuration(c.flightMin - c.nightMin)}</tspan></text>`
      : ''
  }
  <rect x="0" y="${H - 36}" width="${W}" height="36" fill="url(#hz)"/>
</svg>`;
}

/** Примерная ширина подписи на плашке (Geologica 30px, ~0.5em на знак). */
function chipW(s: string): number {
  return Math.round(s.length * 30 * 0.5 + 44);
}

export function renderMonthCard(c: MonthCard): Buffer {
  const r = new Resvg(monthCardSvg(c), {
    font: {
      loadSystemFonts: false,
      fontFiles: [FONT_DIR + 'Geologica-400.ttf', FONT_DIR + 'Geologica-600.ttf'],
      defaultFontFamily: 'Geologica',
    },
  });
  return r.render().asPng();
}
