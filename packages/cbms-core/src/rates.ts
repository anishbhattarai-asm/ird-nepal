import { ConfigError } from './errors.js';

/** One row of the dated rate table. Rates are fractions: 0.13 means 13%. */
export interface RateRow {
  /** First AD date (Nepal time, `YYYY-MM-DD`) this row applies to. */
  readonly from: string;
  readonly vat: number;
  /** Health Service Tax. Lines taxed HST fail with ConfigError until this is set. */
  readonly hst?: number;
  /** Education Service Fee. Lines taxed ESF fail with ConfigError until this is set. */
  readonly esf?: number;
}

/** Sorted by `from`, oldest first. Add a row when the budget changes a rate; never edit old rows. */
export type RateTable = readonly RateRow[];

/**
 * VAT 13%. The table starts at BS 2070-01-01 (2013-04-14), well before CBMS existed, so
 * no real bill falls before it. HST and ESF are left unset on purpose: set them from
 * the current Finance Act rather than trusting a default.
 */
export const DEFAULT_RATES: RateTable = Object.freeze([Object.freeze({ from: '2013-04-14', vat: 0.13 })]);

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function checkRate(value: number | undefined, label: string, from: string): void {
  if (value === undefined) return;
  if (!Number.isFinite(value) || value < 0 || value >= 1) {
    throw new ConfigError(`Rate table row ${from}: ${label} must be a fraction between 0 and 1, got ${value}`);
  }
}

/** Throws ConfigError if the table is empty, unsorted, or has impossible values. */
export function checkRateTable(table: RateTable): void {
  if (table.length === 0) throw new ConfigError('Rate table is empty');
  let previous = '';
  for (const row of table) {
    if (!ISO_DATE.test(row.from)) throw new ConfigError(`Rate table row has a bad date: ${row.from}`);
    if (row.from <= previous) throw new ConfigError('Rate table rows must be sorted by date with no duplicates');
    checkRate(row.vat, 'vat', row.from);
    checkRate(row.hst, 'hst', row.from);
    checkRate(row.esf, 'esf', row.from);
    previous = row.from;
  }
}

/** The row in force on `adDate` (`YYYY-MM-DD`, Nepal time). */
export function rateFor(table: RateTable, adDate: string): RateRow {
  let found: RateRow | undefined;
  for (const row of table) {
    if (row.from <= adDate) found = row;
    else break;
  }
  if (!found) throw new ConfigError(`No tax rates configured for ${adDate}`);
  return found;
}
