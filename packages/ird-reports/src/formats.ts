import { formatRupees, paisaToRupees } from '@cbms-local/cbms-core';
import type { Cell, Report } from './books.js';
import { writeXlsx } from './xlsx.js';

/**
 * JSON: the report with money as rupee numbers (5837.74), like the CBMS payload. Keys and rows
 * keep a fixed order, so equal data gives equal text.
 */
export function toJson(report: Report): string {
  const convert = (row: Record<string, Cell>) =>
    Object.fromEntries(report.columns.map((c) => [c.key, c.type === 'money' ? paisaToRupees(Number(row[c.key] ?? 0)) : (row[c.key] ?? '')]));
  return JSON.stringify(
    {
      report: report.id,
      title: report.title,
      subtitle: report.subtitle,
      columns: report.columns.map(({ key, header, type }) => ({ key, header, type })),
      rows: report.rows.map(convert),
      totals: convert(report.totals),
    },
    null,
    2,
  );
}

export interface CsvOptions {
  /** Start with a UTF-8 byte order mark so Excel shows Devanagari correctly. Default true. */
  bom?: boolean;
  /** Add the totals row at the end. Default true. */
  totals?: boolean;
}

const FORMULA_START = /^[=+\-@\t\r]/;

function csvCell(value: Cell | undefined, type: 'text' | 'money' | 'count'): string {
  let text: string;
  if (type === 'money') text = formatRupees(Number(value ?? 0));
  else if (type === 'count') text = String(value ?? 0);
  else {
    text = String(value ?? '');
    // A text cell starting like a formula would run as one in a spreadsheet: neutralise it.
    if (FORMULA_START.test(text)) text = `'${text}`;
  }
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** CSV (RFC 4180, CRLF line ends): a header row, the rows, then a totals row. Money in rupees, "5837.74". */
export function toCsv(report: Report, options: CsvOptions = {}): string {
  const line = (row: Record<string, Cell>) => report.columns.map((c) => csvCell(row[c.key], c.type)).join(',');
  const header = report.columns.map((c) => csvCell(c.header, 'text')).join(',');
  const lines = [header, ...report.rows.map(line)];
  if (options.totals ?? true) lines.push(line(report.totals));
  const bom = (options.bom ?? true) ? String.fromCharCode(0xfeff) : '';
  return `${bom}${lines.join('\r\n')}\r\n`;
}

/** XLSX with one sheet per report, title and period on top, totals in bold. Same reports, same bytes. */
export function toXlsx(reports: Report | readonly Report[]): Uint8Array {
  const list: readonly Report[] = Array.isArray(reports) ? (reports as readonly Report[]) : [reports as Report];
  return writeXlsx(
    list.map((report) => ({
      name: report.sheetName,
      title: report.title,
      subtitle: report.subtitle,
      columns: report.columns,
      rows: report.rows.map((row) => report.columns.map((c) => cellValue(row[c.key], c.type))),
      totals: report.columns.map((c) => cellValue(report.totals[c.key], c.type)),
    })),
  );
}

function cellValue(value: Cell | undefined, type: 'text' | 'money' | 'count'): string | number | null {
  if (value === undefined || value === '') return null;
  if (type === 'money') return paisaToRupees(Number(value));
  if (type === 'count') return Number(value);
  return String(value);
}
