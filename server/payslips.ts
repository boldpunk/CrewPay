import { type Payslip, parsePayslip, payslipToInput } from '../src/calc/payslip';
import type { Regulation } from '../src/calc/types';
import type { DB } from './db';
import { extractItems } from './pdftext';
import { payslips } from './schema';

export const MAX_PDF = 5 * 1024 * 1024;

export class PayslipError extends Error {
  constructor(
    public status: 413 | 415 | 422,
    message: string,
  ) {
    super(message);
  }
}

/** Распознать расчётный листок и сохранить его (сайт и бот). */
export async function storePayslip(db: DB, reg: Regulation, userId: string, filename: string, bytes: Uint8Array) {
  if (bytes.length > MAX_PDF) throw new PayslipError(413, 'Файл больше 5 МБ');
  if (new TextDecoder().decode(bytes.slice(0, 5)) !== '%PDF-') throw new PayslipError(415, 'Это не PDF-файл');
  let parsed: Payslip;
  try {
    parsed = parsePayslip(await extractItems(bytes.slice()));
  } catch {
    throw new PayslipError(422, 'Не удалось прочитать PDF');
  }
  if (!parsed.month || !parsed.accruals.length)
    throw new PayslipError(422, 'Не похоже на расчётный листок: не найдены месяц и начисления');
  const imported = payslipToInput(reg, parsed);
  const [row] = await db
    .insert(payslips)
    .values({ userId, month: parsed.month, filename: filename.slice(0, 200) || 'payslip.pdf', file: Buffer.from(bytes), parsed })
    .returning({ id: payslips.id, createdAt: payslips.createdAt });
  return { id: row.id, createdAt: row.createdAt, parsed, imported };
}
