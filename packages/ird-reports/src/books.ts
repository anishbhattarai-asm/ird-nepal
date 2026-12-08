import {
  ValidationError,
  defaultCalendar,
  fiscalYearStart,
  formatCivil,
  nepalCivilDate,
  rupeesToPaisa,
  type BsCalendar,
  type CbmsStorage,
  type OutboxRecord,
  type ReturnPayload,
} from '@cbms-local/cbms-core';

export type ColumnType = 'text' | 'money' | 'count';

export interface Column {
  key: string;
  header: string;
  type: ColumnType;
  /** Suggested width in characters, for spreadsheets. */
  width: number;
}

/** Money cells are paisa (integers), like everywhere else in the SDK. Formats convert to rupees. */
export type Cell = string | number;
export type Row = Record<string, Cell>;

export interface Report {
  id: 'sales-book' | 'credit-note-book' | 'sync-report' | 'purchase-book' | 'debit-note-book';
  title: string;
  subtitle: string;
  /** Tab name in a workbook. */
  sheetName: string;
  columns: Column[];
  rows: Row[];
  totals: Row;
}

export interface ReportOptions {
  /** Default "default". */
  tenantId?: string;
  /** e.g. "2083.084". */
  fiscalYear: string;
  /** BS month 1 (Baisakh) to 12 (Chaitra), inside the fiscal year. Books only; leave out for the whole year. */
  month?: number;
  /** For AD dates of BS months. Defaults to the bundled calendar. */
  calendar?: BsCalendar;
}

export const BS_MONTHS = ['Baisakh', 'Jestha', 'Ashadh', 'Shrawan', 'Bhadra', 'Ashwin', 'Kartik', 'Mangsir', 'Poush', 'Magh', 'Falgun', 'Chaitra'] as const;
/** Months of a fiscal year in order: Shrawan (4) to Ashadh (3). */
export const FISCAL_MONTHS = [4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2, 3] as const;

/** The IRD amount fields, in the order they appear in the CBMS payload. */
const AMOUNTS: readonly [key: string, header: string, field: keyof ReturnPayload][] = [
  ['totalSales', 'Total sales', 'total_sales'],
  ['exemptSales', 'Exempt sales', 'tax_exempted_sales'],
  ['exportSales', 'Export sales', 'export_sales'],
  ['taxableVat', 'Taxable sales (VAT)', 'taxable_sales_vat'],
  ['vat', 'VAT', 'vat'],
  ['excisable', 'Excisable amount', 'excisable_amount'],
  ['excise', 'Excise', 'excise'],
  ['taxableHst', 'Taxable sales (HST)', 'taxable_sales_hst'],
  ['hst', 'HST', 'hst'],
  ['amountForEsf', 'Amount for ESF', 'amount_for_esf'],
  ['esf', 'ESF', 'esf'],
];

const money = (key: string, header: string, width = 14): Column => ({ key, header, type: 'money', width });
const count = (key: string, header: string, width = 10): Column => ({ key, header, type: 'count', width });
const text = (key: string, header: string, width: number): Column => ({ key, header, type: 'text', width });

function checkOptions(options: ReportOptions): { tenantId: string; start: number } {
  const start = fiscalYearStart(options.fiscalYear);
  if (options.month !== undefined && !(Number.isInteger(options.month) && options.month >= 1 && options.month <= 12)) {
    throw new ValidationError(`month must be a BS month from 1 to 12, got ${options.month}`);
  }
  return { tenantId: options.tenantId ?? 'default', start };
}

/** "Mangsir 2083" for BS month 8 of fiscal year 2083.084. */
export function fiscalMonthLabel(fiscalYear: string, month: number): string {
  const start = fiscalYearStart(fiscalYear);
  return `${BS_MONTHS[month - 1]} ${month >= 4 ? start : start + 1}`;
}

function period(options: ReportOptions): string {
  return options.month === undefined ? `Fiscal year ${options.fiscalYear}` : `Fiscal year ${options.fiscalYear}, ${fiscalMonthLabel(options.fiscalYear, options.month)}`;
}

/** Amounts as sent to CBMS, read back to exact paisa. */
function amountCells(record: OutboxRecord): Row {
  const payload = record.payload as unknown as Record<string, number>;
  return Object.fromEntries(AMOUNTS.map(([key, , field]) => [key, rupeesToPaisa(payload[field] ?? 0)]));
}

function sellerLine(records: OutboxRecord[]): string {
  const pans = [...new Set(records.map((r) => r.payload.seller_pan))];
  return pans.length === 1 ? `, seller PAN ${pans[0]}` : '';
}

function totalsRow(columns: Column[], rows: Row[], label: string): Row {
  const totals: Row = {};
  for (const c of columns) {
    if (c.type !== 'text') totals[c.key] = rows.reduce((a, r) => a + (Number(r[c.key]) || 0), 0);
  }
  totals[columns[0]!.key] = label;
  return totals;
}

async function collect(storage: CbmsStorage, tenantId: string, options: ReportOptions, kind: OutboxRecord['kind']): Promise<OutboxRecord[]> {
  const out: OutboxRecord[] = [];
  for await (const r of storage.listForReport(tenantId, options.fiscalYear, options.month)) if (r.kind === kind) out.push(r);
  return out;
}

const adDate = (r: OutboxRecord) => formatCivil(nepalCivilDate(r.issuedAt));

/**
 * Sales Book (बिक्री खाता): every bill of the fiscal year or month in issue order, with buyer PAN
 * and the IRD amount fields exactly as sent to CBMS, plus each bill's CBMS state.
 */
export async function salesBook(storage: CbmsStorage, options: ReportOptions): Promise<Report> {
  const { tenantId } = checkOptions(options);
  const records = await collect(storage, tenantId, options, 'BILL');
  const columns: Column[] = [
    text('bsDate', 'Date (BS)', 11),
    text('adDate', 'Date (AD)', 11),
    text('invoiceNumber', 'Invoice no.', 18),
    text('buyerName', 'Buyer', 24),
    text('buyerPan', 'Buyer PAN', 11),
    ...AMOUNTS.map(([key, header]) => money(key, header)),
    text('cbmsState', 'CBMS state', 12),
  ];
  const rows = records.map((r) => ({
    bsDate: r.bsDate,
    adDate: adDate(r),
    invoiceNumber: r.number,
    buyerName: r.payload.buyer_name,
    buyerPan: r.payload.buyer_pan,
    ...amountCells(r),
    cbmsState: r.state,
  }));
  return {
    id: 'sales-book',
    title: 'Sales Book (बिक्री खाता)',
    subtitle: `${period(options)}${sellerLine(records)}`,
    sheetName: 'Sales Book',
    columns,
    rows,
    totals: totalsRow(columns, rows, `Total, ${rows.length} bill(s)`),
  };
}

/** Credit Note Book: every return of the fiscal year or month, with its invoice and reason. */
export async function creditNoteBook(storage: CbmsStorage, options: ReportOptions): Promise<Report> {
  const { tenantId } = checkOptions(options);
  const records = await collect(storage, tenantId, options, 'RETURN');
  const columns: Column[] = [
    text('bsDate', 'Date (BS)', 11),
    text('adDate', 'Date (AD)', 11),
    text('creditNoteNumber', 'Credit note no.', 18),
    text('refInvoiceNumber', 'For invoice', 18),
    text('buyerName', 'Buyer', 24),
    text('buyerPan', 'Buyer PAN', 11),
    text('reason', 'Reason', 28),
    ...AMOUNTS.map(([key, header]) => money(key, header)),
    text('cbmsState', 'CBMS state', 12),
  ];
  const rows = records.map((r) => {
    const payload = r.payload as ReturnPayload;
    return {
      bsDate: r.bsDate,
      adDate: adDate(r),
      creditNoteNumber: r.number,
      refInvoiceNumber: payload.ref_invoice_number,
      buyerName: payload.buyer_name,
      buyerPan: payload.buyer_pan,
      reason: payload.reason_for_return,
      ...amountCells(r),
      cbmsState: r.state,
    };
  });
  return {
    id: 'credit-note-book',
    title: 'Credit Note Book',
    subtitle: `${period(options)}${sellerLine(records)}`,
    sheetName: 'Credit Note Book',
    columns,
    rows,
    totals: totalsRow(columns, rows, `Total, ${rows.length} credit note(s)`),
  };
}

/** AD dates of a BS month, e.g. "2026-11-16 to 2026-12-15", or "" outside the calendar. */
function adRange(calendar: BsCalendar, y: number, m: number): string {
  try {
    const first = calendar.toAd({ y, m, d: 1 });
    for (const d of [32, 31, 30, 29]) {
      try {
        return `${formatCivil(first)} to ${formatCivil(calendar.toAd({ y, m, d }))}`;
      } catch {
        // not that many days in this month
      }
    }
  } catch {
    // outside the calendar table
  }
  return '';
}

const WAITING = new Set(['PENDING', 'RETRYING', 'WAITING_ORIGINAL', 'PAUSED_AUTH']);

/**
 * Sync report: per BS month of the fiscal year, bills and credit notes issued against those in
 * CBMS, for reconciling with the CBMS portal's "Sales Register Sync" report.
 */
export async function syncReport(storage: CbmsStorage, options: ReportOptions): Promise<Report> {
  const { tenantId, start } = checkOptions({ ...options, month: undefined });
  const calendar = options.calendar ?? defaultCalendar;
  const columns: Column[] = [
    text('month', 'Month (BS)', 15),
    text('adDates', 'Dates (AD)', 25),
    count('billsIssued', 'Bills issued'),
    count('billsSynced', 'Bills in CBMS'),
    count('billsWaiting', 'Bills waiting'),
    count('billsFailed', 'Bills failed'),
    count('billsRejected', 'Bills rejected'),
    money('salesIssued', 'Sales issued', 16),
    money('salesSynced', 'Sales in CBMS', 16),
    count('returnsIssued', 'Credit notes issued', 12),
    count('returnsSynced', 'Credit notes in CBMS', 12),
    count('returnsNotSynced', 'Credit notes not in CBMS', 12),
    money('creditIssued', 'Credit issued', 16),
    money('creditSynced', 'Credit in CBMS', 16),
  ];
  const byMonth = new Map<number, Row>();
  for (const m of FISCAL_MONTHS) {
    const y = m >= 4 ? start : start + 1;
    const row: Row = { month: `${BS_MONTHS[m - 1]} ${y}`, adDates: adRange(calendar, y, m) };
    for (const c of columns) if (c.type !== 'text') row[c.key] = 0;
    byMonth.set(m, row);
  }
  const add = (row: Row, key: string, value: number) => {
    row[key] = (row[key] as number) + value;
  };
  for await (const r of storage.listForReport(tenantId, options.fiscalYear)) {
    const row = byMonth.get(Number(r.bsDate.slice(5, 7)));
    if (!row) continue;
    const total = rupeesToPaisa(r.payload.total_sales);
    const synced = r.state === 'SYNCED';
    if (r.kind === 'BILL') {
      add(row, 'billsIssued', 1);
      add(row, 'salesIssued', total);
      if (synced) {
        add(row, 'billsSynced', 1);
        add(row, 'salesSynced', total);
      } else if (r.state === 'FAILED') add(row, 'billsFailed', 1);
      else if (r.state === 'REJECTED') add(row, 'billsRejected', 1);
      else if (WAITING.has(r.state)) add(row, 'billsWaiting', 1);
    } else {
      add(row, 'returnsIssued', 1);
      add(row, 'creditIssued', total);
      if (synced) {
        add(row, 'returnsSynced', 1);
        add(row, 'creditSynced', total);
      } else add(row, 'returnsNotSynced', 1);
    }
  }
  const rows = FISCAL_MONTHS.map((m) => byMonth.get(m)!);
  const totals = totalsRow(columns, rows, 'Total');
  totals.adDates = '';
  return {
    id: 'sync-report',
    title: 'CBMS sync report',
    subtitle: `Fiscal year ${options.fiscalYear}${tenantId === 'default' ? '' : `, tenant ${tenantId}`}`,
    sheetName: 'Sync Report',
    columns,
    rows,
    totals,
  };
}
