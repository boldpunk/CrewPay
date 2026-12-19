// PDF-бланк OTP для бота: тот же вид, что и печатный, — один или два рейса за сутки на листе A4.
import PDFDocument from 'pdfkit';
import { fileURLToPath } from 'node:url';
import { OTP_ITEMS, type OtpReport, otpNotes } from '../src/calc/otp';

const FONT_DIR = fileURLToPath(new URL('./fonts/', import.meta.url));
const C = { ink: '#0A1430', muted: '#52607A', line: '#B9C5DA', soft: '#EEF2F9', night: '#0A1440', dawn: '#F2A33A' };

const ddmm = (iso: string) => (iso ? `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(2, 4)}` : '');

export function otpFileName(r: OtpReport): string {
  const parts = [r.date, r.flightNo.replace(/\s+/g, ''), r.route].filter(Boolean).join('_');
  return `OTP_${parts.replace(/[^\w.-]+/g, '-') || 'report'}.pdf`;
}

/** reports — один или два отчёта (рейс и обратный), по порядку колонок. */
export function renderOtpPdf(reports: OtpReport[], crewName: string): Promise<Buffer> {
  const cols = reports.slice(0, 2);
  const doc = new PDFDocument({ size: 'A4', margin: 28, info: { Title: 'Отчёт OTP', Author: 'CrewPay' } });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  doc.registerFont('body', FONT_DIR + 'Geologica-400.woff');
  doc.registerFont('semi', FONT_DIR + 'Geologica-600.woff');

  const M = 28;
  const W = doc.page.width - M * 2;
  const noW = 26;
  const valW = cols.length > 1 ? 92 : 120;
  const labelW = W - noW - valW * cols.length;
  let y = M;

  doc.font('semi').fontSize(12).fillColor(C.ink).text('Отчёт OTP — технологический график движения рейса', M, y, { width: W });
  y = doc.y + 4;
  doc.font('body').fontSize(8.5).fillColor(C.muted).text(`ФИО бп-бригадира: ${crewName || '________________'}        подпись: ____________`, M, y, { width: W });
  y = doc.y + 8;

  const cell = (text: string, x: number, w: number, h: number, opts: { font?: string; size?: number; fill?: string; color?: string; align?: 'left' | 'center' } = {}) => {
    if (opts.fill) doc.rect(x, y, w, h).fill(opts.fill);
    doc.rect(x, y, w, h).lineWidth(0.5).strokeColor(C.line).stroke();
    doc.font(opts.font ?? 'body').fontSize(opts.size ?? 8).fillColor(opts.color ?? C.ink);
    const th = doc.heightOfString(text, { width: w - 8 });
    doc.text(text, x + 4, y + (h - th) / 2, { width: w - 8, align: opts.align ?? 'left' });
  };

  // шапка таблицы
  const headH = 34;
  cell('', M, noW, headH, { fill: C.soft });
  cell('Технологический график\nвремя UTC', M + noW, labelW, headH, { font: 'semi', fill: C.soft });
  cols.forEach((r, i) =>
    cell(`${ddmm(r.date)}\n${[r.flightNo, r.route].filter(Boolean).join(' / ')}${r.aircraft ? ` · ${r.aircraft}` : ''}`, M + noW + labelW + valW * i, valW, headH, {
      font: 'semi',
      fill: C.soft,
      align: 'center',
    }),
  );
  y += headH;

  for (const it of OTP_ITEMS) {
    if (it.section && it.section !== 'Подготовка') {
      cell(it.section, M, W, 15, { font: 'semi', size: 8, fill: C.night, color: '#F4F7FF' });
      y += 15;
    }
    doc.font('body').fontSize(8);
    const h = Math.max(16, doc.heightOfString(it.label, { width: labelW - 8 }) + 6);
    cell(it.no, M, noW, h, { align: 'center', color: C.muted });
    cell(it.label, M + noW, labelW, h);
    cols.forEach((r, i) => cell(r.values[it.no] ?? '', M + noW + labelW + valW * i, valW, h, { font: 'semi', size: 8.5, align: 'center' }));
    y += h;
  }

  y += 10;
  doc.font('semi').fontSize(9).fillColor(C.ink).text('Примечания', M, y);
  y = doc.y + 2;
  for (const r of cols) {
    const prefix = cols.length > 1 ? `${r.flightNo || ddmm(r.date)}: ` : '';
    doc.font('body').fontSize(8.5).fillColor(C.ink).text(prefix + otpNotes(r), M, y, { width: W });
    y = doc.y + 2;
  }
  doc.page.margins.bottom = 0; // подвал ниже поля — без этого pdfkit начнёт новую страницу
  doc.rect(M, doc.page.height - M - 3, 40, 3).fill(C.dawn);
  doc.font('body').fontSize(7).fillColor(C.muted).text('Сформировано в CrewPay · crewpay.uz', M + 48, doc.page.height - M - 6, { lineBreak: false });
  doc.end();
  return done;
}
