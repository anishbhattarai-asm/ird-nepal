// Purchase Book (खरिद खाता) and Debit Note Book. The SDK does not see purchases, so the host app
// passes its entries in. They are checked, dated in BS and AD, limited to the requested period,
// sorted by date (ties keep the order given) and totalled, then use the same formats as the
// sales-side books.
//
// The columns follow the fields a VAT purchase book usually has. They are not the IRD's upload
// template; that is still a stub (see ird-upload.ts).

import { z } from 'zod';
import {
  ValidationError,
  defaultCalendar,
  fiscalYearOf,
  formatBsDate,
  formatCivil,
  nepalCivilDate,
  parseBsDate,
  type BsCalendar,
  type BsDate,
  type CivilDate,
  type Paisa,
  type ValidationIssue,
} from '@cbms-local/cbms-core';
import { fiscalMonthLabel, type Column, type Report, type Row } from './books.js';

/** One supplier bill. Amounts are paisa. Give either `date` or `bsDate`. */
export interface PurchaseEntry {
  /** The supplier bill's date as an instant; its date in Nepal is used. */
  date?: Date;
  /** Or the BS date, `YYYY.MM.DD` (also `YYYY-MM-DD`). */
  bsDate?: string;
  /** The supplier's bill (invoice) number. */
  billNumber: string;
  supplierName: string;
  /** 9-digit PAN. Leave out for a supplier without one. */
  supplierPan?: string;
  /** Customs declaration (प्रज्ञापनपत्र) number, for imports. */
  customsDeclarationNumber?: string;
  /** What was bought, if you want it in the book. */
  description?: string;
  /** Purchases on which no VAT is charged. */
  exemptPurchase?: Paisa;
  /** Taxable domestic purchases, not capital goods. */
  taxablePurchase?: Paisa;
  /** VAT paid on taxablePurchase. */
  vat?: Paisa;
  /** Taxable imports, not capital goods. */
  taxableImport?: Paisa;
  /** VAT paid at customs on taxableImport. */
  importVat?: Paisa;
  /** Taxable capital goods, bought here or imported. */
  capitalTaxable?: Paisa;
  /** VAT paid on capitalTaxable. */
  capitalVat?: Paisa;
  /** If given, must equal the sum of the amounts above. */
  totalPurchase?: Paisa;
}

/** A debit note the shop issued to a supplier, usually for goods sent back. Amounts are paisa. */
export interface DebitNoteEntry {
  date?: Date;
  bsDate?: string;
  debitNoteNumber: string;
  /** The supplier bill the note adjusts. */
  refBillNumber: string;
  supplierName: string;
  supplierPan?: string;
  reason: string;
  exemptAmount?: Paisa;
  taxableAmount?: Paisa;
  vat?: Paisa;
  /** If given, must equal exemptAmount + taxableAmount + vat. */
  totalAmount?: Paisa;
}

export interface EntryBookOptions {
  /** e.g. "2083.084". Entries outside it are left out. */
  fiscalYear: string;
  /** BS month 1 to 12 inside the fiscal year. Leave out for the whole year. */
  month?: number;
  /** The shop's own PAN, shown under the title. */
  shopPan?: string;
  calendar?: BsCalendar;
}

const paisa = z.number().int('Must be a whole number of paisa').nonnegative('Must not be negative').optional();
const text = z.string().trim().min(1, 'Required');
const pan = z.string().trim().regex(/^\d{9}$/, 'PAN must be exactly 9 digits').optional();
const when = {
  date: z.date('Must be a valid Date').optional(),
  bsDate: z.string().trim().optional(),
};

const purchaseSchema = z.strictObject({
  ...when,
  billNumber: text,
  supplierName: text,
  supplierPan: pan,
  customsDeclarationNumber: z.string().trim().optional(),
  description: z.string().trim().optional(),
  exemptPurchase: paisa,
  taxablePurchase: paisa,
  vat: paisa,
  taxableImport: paisa,
  importVat: paisa,
  capitalTaxable: paisa,
  capitalVat: paisa,
  totalPurchase: paisa,
});

const debitSchema = z.strictObject({
  ...when,
  debitNoteNumber: text,
  refBillNumber: text,
  supplierName: text,
  supplierPan: pan,
  reason: text,
  exemptAmount: paisa,
  taxableAmount: paisa,
  vat: paisa,
  totalAmount: paisa,
});

const PURCHASE_PARTS = ['exemptPurchase', 'taxablePurchase', 'vat', 'taxableImport', 'importVat', 'capitalTaxable', 'capitalVat'] as const;
const DEBIT_PARTS = ['exemptAmount', 'taxableAmount', 'vat'] as const;

interface Dated {
  bs: BsDate;
  ad: CivilDate;
}

function dateOf(entry: { date?: Date; bsDate?: string }, calendar: BsCalendar, path: string, issues: ValidationIssue[]): Dated | undefined {
  if ((entry.date === undefined) === (entry.bsDate === undefined)) {
    issues.push({ path, message: 'Give exactly one of date or bsDate' });
    return undefined;
  }
  try {
    if (entry.date) {
      const ad = nepalCivilDate(entry.date);
      return { ad, bs: calendar.toBs(ad) };
    }
    const bs = parseBsDate(entry.bsDate!);
    return { bs, ad: calendar.toAd(bs) };
  } catch (error) {
    issues.push({ path: `${path}.${entry.date ? 'date' : 'bsDate'}`, message: (error as Error).message });
    return undefined;
  }
}

async function readAll<T>(entries: Iterable<T> | AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const e of entries) out.push(e);
  return out;
}

function checkPeriod(options: EntryBookOptions): void {
  fiscalMonthLabel(options.fiscalYear, 4); // validates the fiscal year label
  if (options.month !== undefined && !(Number.isInteger(options.month) && options.month >= 1 && options.month <= 12)) {
    throw new ValidationError(`month must be a BS month from 1 to 12, got ${options.month}`);
  }
}

/**
 * Validates every entry first and reports all problems at once; nothing is half-built.
 * Returns the entries of the period with their dates, in date order.
 */
async function prepare<T extends { date?: Date; bsDate?: string }>(
  input: Iterable<unknown> | AsyncIterable<unknown>,
  schema: z.ZodType<T>,
  options: EntryBookOptions,
  check: (entry: T, path: string, issues: ValidationIssue[]) => void,
  what: string,
): Promise<{ entry: T; dated: Dated }[]> {
  checkPeriod(options);
  const calendar = options.calendar ?? defaultCalendar;
  const issues: ValidationIssue[] = [];
  const prepared: { entry: T; dated: Dated }[] = [];
  (await readAll(input)).forEach((raw, i) => {
    const path = `entries.${i}`;
    const result = schema.safeParse(raw);
    if (!result.success) {
      for (const issue of result.error.issues) issues.push({ path: [path, ...issue.path.map(String)].join('.'), message: issue.message });
      return;
    }
    const dated = dateOf(result.data, calendar, path, issues);
    check(result.data, path, issues);
    if (dated) prepared.push({ entry: result.data, dated });
  });
  if (issues.length > 0) throw new ValidationError(`Invalid ${what} entries`, issues);
  const monthKey = options.month === undefined ? undefined : String(options.month).padStart(2, '0');
  return prepared
    .filter(({ dated }) => fiscalYearOf(dated.bs) === options.fiscalYear)
    .filter(({ dated }) => monthKey === undefined || formatBsDate(dated.bs).slice(5, 7) === monthKey)
    .sort((a, b) => (formatBsDate(a.dated.bs) < formatBsDate(b.dated.bs) ? -1 : formatBsDate(a.dated.bs) > formatBsDate(b.dated.bs) ? 1 : 0));
}

function totalCheck(entry: Record<string, unknown>, parts: readonly string[], totalKey: string, path: string, issues: ValidationIssue[]): number {
  const sum = parts.reduce((a, k) => a + ((entry[k] as number | undefined) ?? 0), 0);
  const total = entry[totalKey] as number | undefined;
  if (total !== undefined && total !== sum) {
    issues.push({ path: `${path}.${totalKey}`, message: `Is ${total} but the amounts add up to ${sum}` });
  }
  return sum;
}

function duplicateCheck(seen: Set<string>, key: string, path: string, message: string, issues: ValidationIssue[]): void {
  if (seen.has(key)) issues.push({ path, message });
  seen.add(key);
}

function subtitle(options: EntryBookOptions, count: number, noun: string): string {
  const period = options.month === undefined ? `Fiscal year ${options.fiscalYear}` : `Fiscal year ${options.fiscalYear}, ${fiscalMonthLabel(options.fiscalYear, options.month)}`;
  return `${period}${options.shopPan ? `, PAN ${options.shopPan}` : ''}, ${count} ${noun}`;
}

const money = (key: string, header: string, width = 14): Column => ({ key, header, type: 'money', width });
const textCol = (key: string, header: string, width: number): Column => ({ key, header, type: 'text', width });

function totals(columns: Column[], rows: Row[], label: string): Row {
  const out: Row = {};
  for (const c of columns) if (c.type !== 'text') out[c.key] = rows.reduce((a, r) => a + (Number(r[c.key]) || 0), 0);
  out[columns[0]!.key] = label;
  return out;
}

/** Purchase Book (खरिद खाता) from the host app's supplier bills. */
export async function purchaseBook(entries: Iterable<PurchaseEntry> | AsyncIterable<PurchaseEntry>, options: EntryBookOptions): Promise<Report> {
  if (options.shopPan !== undefined && !/^\d{9}$/.test(options.shopPan)) throw new ValidationError('shopPan must be 9 digits');
  const seen = new Set<string>();
  const list = await prepare(entries, purchaseSchema as z.ZodType<PurchaseEntry>, options, (e, path, issues) => {
    totalCheck(e as unknown as Record<string, unknown>, PURCHASE_PARTS, 'totalPurchase', path, issues);
    duplicateCheck(seen, `${e.supplierPan ?? e.supplierName}|${e.billNumber}`, `${path}.billNumber`, `Bill ${e.billNumber} from this supplier is already in the list`, issues);
  }, 'purchase');
  const columns: Column[] = [
    textCol('bsDate', 'Date (BS)', 11),
    textCol('adDate', 'Date (AD)', 11),
    textCol('billNumber', 'Bill no.', 16),
    textCol('customsDeclarationNumber', 'Customs declaration no.', 16),
    textCol('supplierName', 'Supplier', 24),
    textCol('supplierPan', 'Supplier PAN', 12),
    textCol('description', 'Goods or services', 22),
    money('totalPurchase', 'Total purchase'),
    money('exemptPurchase', 'Exempt purchase'),
    money('taxablePurchase', 'Taxable purchase'),
    money('vat', 'VAT'),
    money('taxableImport', 'Taxable import'),
    money('importVat', 'Import VAT'),
    money('capitalTaxable', 'Capital goods (taxable)'),
    money('capitalVat', 'Capital goods VAT'),
  ];
  const rows: Row[] = list.map(({ entry: e, dated }) => ({
    bsDate: formatBsDate(dated.bs),
    adDate: formatCivil(dated.ad),
    billNumber: e.billNumber,
    customsDeclarationNumber: e.customsDeclarationNumber ?? '',
    supplierName: e.supplierName,
    supplierPan: e.supplierPan ?? '',
    description: e.description ?? '',
    totalPurchase: PURCHASE_PARTS.reduce((a, k) => a + (e[k] ?? 0), 0),
    ...Object.fromEntries(PURCHASE_PARTS.map((k) => [k, e[k] ?? 0])),
  }));
  return {
    id: 'purchase-book',
    title: 'Purchase Book (खरिद खाता)',
    subtitle: subtitle(options, rows.length, 'bill(s)'),
    sheetName: 'Purchase Book',
    columns,
    rows,
    totals: totals(columns, rows, `Total, ${rows.length} bill(s)`),
  };
}

/** Debit Note Book from the host app's debit notes to suppliers. */
export async function debitNoteBook(entries: Iterable<DebitNoteEntry> | AsyncIterable<DebitNoteEntry>, options: EntryBookOptions): Promise<Report> {
  if (options.shopPan !== undefined && !/^\d{9}$/.test(options.shopPan)) throw new ValidationError('shopPan must be 9 digits');
  const seen = new Set<string>();
  const list = await prepare(entries, debitSchema as z.ZodType<DebitNoteEntry>, options, (e, path, issues) => {
    totalCheck(e as unknown as Record<string, unknown>, DEBIT_PARTS, 'totalAmount', path, issues);
    duplicateCheck(seen, e.debitNoteNumber, `${path}.debitNoteNumber`, `Debit note ${e.debitNoteNumber} is already in the list`, issues);
  }, 'debit note');
  const columns: Column[] = [
    textCol('bsDate', 'Date (BS)', 11),
    textCol('adDate', 'Date (AD)', 11),
    textCol('debitNoteNumber', 'Debit note no.', 16),
    textCol('refBillNumber', 'For bill', 16),
    textCol('supplierName', 'Supplier', 24),
    textCol('supplierPan', 'Supplier PAN', 12),
    textCol('reason', 'Reason', 26),
    money('totalAmount', 'Total'),
    money('exemptAmount', 'Exempt amount'),
    money('taxableAmount', 'Taxable amount'),
    money('vat', 'VAT'),
  ];
  const rows: Row[] = list.map(({ entry: e, dated }) => ({
    bsDate: formatBsDate(dated.bs),
    adDate: formatCivil(dated.ad),
    debitNoteNumber: e.debitNoteNumber,
    refBillNumber: e.refBillNumber,
    supplierName: e.supplierName,
    supplierPan: e.supplierPan ?? '',
    reason: e.reason,
    totalAmount: DEBIT_PARTS.reduce((a, k) => a + (e[k] ?? 0), 0),
    ...Object.fromEntries(DEBIT_PARTS.map((k) => [k, e[k] ?? 0])),
  }));
  return {
    id: 'debit-note-book',
    title: 'Debit Note Book',
    subtitle: subtitle(options, rows.length, 'debit note(s)'),
    sheetName: 'Debit Note Book',
    columns,
    rows,
    totals: totals(columns, rows, `Total, ${rows.length} debit note(s)`),
  };
}
