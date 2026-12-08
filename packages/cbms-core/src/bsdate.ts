import { BS_TABLE } from './bs-table.js';
import { BsOutOfRangeError, ConfigError, ValidationError } from './errors.js';

/** A calendar date with no time and no time zone. Months and days start at 1. */
export interface CivilDate {
  readonly y: number;
  readonly m: number;
  readonly d: number;
}

/** A Bikram Sambat date. Month 1 is Baisakh, month 4 is Shrawan. */
export type BsDate = CivilDate;

/**
 * Converts between AD and BS calendar dates. Works on plain dates, never on instants,
 * so the server's time zone cannot shift a bill to the wrong day.
 */
export interface BsCalendar {
  toBs(ad: CivilDate): BsDate;
  toAd(bs: BsDate): CivilDate;
  /** First and last supported BS dates, `YYYY-MM-DD`. */
  supportedRange(): { from: string; to: string };
}

/** Nepal Standard Time is UTC+05:45 with no daylight saving (fixed since 1986). */
export const NEPAL_OFFSET_MINUTES = 5 * 60 + 45;
const NEPAL_OFFSET_MS = NEPAL_OFFSET_MINUTES * 60_000;
const DAY_MS = 86_400_000;

export interface NepalDateTime extends CivilDate {
  readonly hh: number;
  readonly mi: number;
  readonly ss: number;
}

/** Wall-clock date and time in Nepal at `instant`, whatever the server's time zone. */
export function nepalDateTime(instant: Date): NepalDateTime {
  const t = instant.getTime();
  if (Number.isNaN(t)) throw new RangeError('Invalid date');
  const shifted = new Date(t + NEPAL_OFFSET_MS);
  return {
    y: shifted.getUTCFullYear(),
    m: shifted.getUTCMonth() + 1,
    d: shifted.getUTCDate(),
    hh: shifted.getUTCHours(),
    mi: shifted.getUTCMinutes(),
    ss: shifted.getUTCSeconds(),
  };
}

/** The date in Nepal at `instant`. A bill at 23:59 Nepal time stays on that day. */
export function nepalCivilDate(instant: Date): CivilDate {
  const { y, m, d } = nepalDateTime(instant);
  return { y, m, d };
}

/** The instant Nepal's day `ad` begins (00:00 Nepal time). */
export function nepalMidnight(ad: CivilDate): Date {
  return new Date(Date.UTC(ad.y, ad.m - 1, ad.d) - NEPAL_OFFSET_MS);
}

const p2 = (n: number) => String(n).padStart(2, '0');
const p4 = (n: number) => String(n).padStart(4, '0');

/** `YYYY-MM-DD`. */
export function formatCivil(date: CivilDate): string {
  return `${p4(date.y)}-${p2(date.m)}-${p2(date.d)}`;
}

/** Days since 1970-01-01 for an AD date, or NaN if the date does not exist. */
function adDayNumber(ad: CivilDate): number {
  const t = Date.UTC(ad.y, ad.m - 1, ad.d);
  const back = new Date(t);
  if (back.getUTCFullYear() !== ad.y || back.getUTCMonth() + 1 !== ad.m || back.getUTCDate() !== ad.d) {
    return Number.NaN;
  }
  return t / DAY_MS;
}

export interface BsTable {
  /** BS year of the first row. */
  readonly firstYear: number;
  /** AD date of BS `firstYear`-01-01. */
  readonly anchorAd: CivilDate;
  /** Days in each month, Baisakh to Chaitra, one row per year with no gaps. */
  readonly months: readonly (readonly number[])[];
}

/** A calendar from a month-length lookup table. BS month lengths cannot be computed by formula. */
export function tableCalendar(table: BsTable): BsCalendar {
  const { firstYear, months } = table;
  if (months.length === 0) throw new RangeError('BS table is empty');
  for (const [i, row] of months.entries()) {
    if (row.length !== 12 || row.some((n) => !Number.isInteger(n) || n < 29 || n > 32)) {
      throw new RangeError(`BS table row for ${firstYear + i} is not 12 month lengths of 29 to 32 days`);
    }
  }
  const anchorDay = adDayNumber(table.anchorAd);
  if (Number.isNaN(anchorDay)) throw new RangeError('BS table anchor is not a real AD date');

  // yearStart[i] = days from the anchor to BS (firstYear + i)-01-01.
  const yearStart: number[] = [0];
  for (const row of months) yearStart.push(yearStart[yearStart.length - 1]! + row.reduce((a, b) => a + b, 0));
  const totalDays = yearStart[yearStart.length - 1]!;
  const lastYear = firstYear + months.length - 1;
  const lastRow = months[months.length - 1]!;
  const range = { from: `${p4(firstYear)}-01-01`, to: `${p4(lastYear)}-12-${p2(lastRow[11]!)}` };

  return {
    toBs(ad) {
      const day = adDayNumber(ad);
      if (Number.isNaN(day)) throw new ValidationError(`Not a real AD date: ${formatCivil(ad)}`);
      let offset = day - anchorDay;
      if (offset < 0 || offset >= totalDays) {
        throw new BsOutOfRangeError(
          `${formatCivil(ad)} AD is outside the supported BS range ${range.from} to ${range.to}`,
        );
      }
      // Binary search for the year, then walk the months.
      let lo = 0;
      let hi = months.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (yearStart[mid]! <= offset) lo = mid;
        else hi = mid - 1;
      }
      offset -= yearStart[lo]!;
      const row = months[lo]!;
      let m = 0;
      while (offset >= row[m]!) offset -= row[m++]!;
      return { y: firstYear + lo, m: m + 1, d: offset + 1 };
    },

    toAd(bs) {
      const i = bs.y - firstYear;
      if (!Number.isInteger(bs.y) || i < 0 || i >= months.length) {
        throw new BsOutOfRangeError(`BS year ${bs.y} is outside the supported range ${range.from} to ${range.to}`);
      }
      const row = months[i]!;
      if (!Number.isInteger(bs.m) || bs.m < 1 || bs.m > 12) throw new ValidationError(`Not a BS month: ${bs.m}`);
      if (!Number.isInteger(bs.d) || bs.d < 1 || bs.d > row[bs.m - 1]!) {
        throw new ValidationError(`Not a real BS date: ${formatCivil(bs)}`);
      }
      let offset = yearStart[i]! + bs.d - 1;
      for (let m = 0; m < bs.m - 1; m++) offset += row[m]!;
      const t = new Date((anchorDay + offset) * DAY_MS);
      return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
    },

    supportedRange() {
      return { ...range };
    },
  };
}

/** The bundled calendar: BS 2000 to BS 2083, cross-checked against three libraries. */
export const defaultCalendar: BsCalendar = tableCalendar(BS_TABLE);

/** Month lengths (Baisakh to Chaitra) by BS year, e.g. `{ 2084: [31, 31, 32, ...] }`. */
export type ExtraBsYears = Readonly<Record<number, readonly number[]>>;

/**
 * Appends years to a BS table, so a newly published official calendar can be used without
 * waiting for an SDK release. Years must follow the table with no gaps; each needs 12 months of
 * 29 to 32 days adding up to 365 or 366. A year the table already has is accepted only if the
 * lengths match exactly, so an SDK update that bundles the year cannot silently change it.
 */
export function extendBsTable(extraYears: ExtraBsYears, base: BsTable = BS_TABLE): BsTable {
  const months = [...base.months];
  const years = Object.keys(extraYears)
    .map(Number)
    .sort((a, b) => a - b);
  for (const year of years) {
    const row = extraYears[year]!;
    if (!Number.isInteger(year)) throw new ConfigError(`Not a BS year: ${year}`);
    if (!Array.isArray(row) || row.length !== 12 || row.some((n) => !Number.isInteger(n) || n < 29 || n > 32)) {
      throw new ConfigError(`BS ${year}: give 12 month lengths, each 29 to 32 days`);
    }
    const total = row.reduce((a, b) => a + b, 0);
    if (total !== 365 && total !== 366) {
      throw new ConfigError(`BS ${year}: months add up to ${total} days; a BS year has 365 or 366`);
    }
    const index = year - base.firstYear;
    if (index < 0) throw new ConfigError(`BS ${year} is before the table starts (${base.firstYear})`);
    if (index < months.length) {
      if (months[index]!.join() !== row.join()) {
        throw new ConfigError(`BS ${year} is already in the table with different month lengths: ${months[index]!.join(', ')}`);
      }
      continue;
    }
    if (index !== months.length) {
      throw new ConfigError(`Add BS years in order with no gaps: expected ${base.firstYear + months.length}, got ${year}`);
    }
    months.push([...row]);
  }
  return { ...base, months };
}

/** The bundled calendar plus extra years: `extendCalendar({ 2084: [...] })`. */
export function extendCalendar(extraYears: ExtraBsYears, base: BsTable = BS_TABLE): BsCalendar {
  return tableCalendar(extendBsTable(extraYears, base));
}

export interface CalendarStatus {
  /** Last BS date the calendar can convert, `YYYY-MM-DD`. */
  lastSupportedBs: string;
  /** The same day in AD, `YYYY-MM-DD`. */
  lastSupportedAd: string;
  /** Days, today in Nepal included, on which bills can still be dated. 0 once the table has run out. */
  daysLeft: number;
}

/** How long until `calendar` runs out. */
export function calendarStatus(calendar: BsCalendar, now: Date): CalendarStatus {
  const lastBs = parseBsDate(calendar.supportedRange().to);
  const lastAd = calendar.toAd(lastBs);
  const daysLeft = adDayNumber(lastAd) - adDayNumber(nepalCivilDate(now)) + 1;
  return { lastSupportedBs: formatCivil(lastBs), lastSupportedAd: formatCivil(lastAd), daysLeft: Math.max(0, daysLeft) };
}

/** The BS date in Nepal at `instant`. */
export function bsDateOf(instant: Date, calendar: BsCalendar = defaultCalendar): BsDate {
  return calendar.toBs(nepalCivilDate(instant));
}

/**
 * Fiscal year label. The year starts on Shrawan 1 (month 4).
 * BS 2082-08-22 is in "2082.083"; BS 2083-02-10 is also in "2082.083".
 * Format to confirm in the IRD sandbox (the spec sample is `2073.074`).
 */
export function fiscalYearOf(bs: BsDate): string {
  const start = bs.m >= 4 ? bs.y : bs.y - 1;
  return `${start}.${String((start + 1) % 1000).padStart(3, '0')}`;
}

/** First BS year of a fiscal year label: `fiscalYearStart("2082.083")` is 2082. */
export function fiscalYearStart(fiscalYear: string): number {
  const match = /^(\d{4})\.(\d{3})$/.exec(fiscalYear);
  const start = Number(match?.[1]);
  if (!match || (start + 1) % 1000 !== Number(match[2])) {
    throw new ValidationError(`Not a fiscal year: ${fiscalYear}`);
  }
  return start;
}

export interface BillDates {
  /** BS date, `YYYY.MM.DD`. */
  bs: string;
  /** AD date in Nepal, `YYYY-MM-DD`. */
  ad: string;
  /** Time in Nepal, `HH:mm`. */
  time: string;
}

/** Both dates for a printed bill (the IRD expects BS and AD), from a record or an instant. */
export function formatBillDates(source: Date | { issuedAt: Date }, calendar: BsCalendar = defaultCalendar): BillDates {
  const instant = source instanceof Date ? source : source.issuedAt;
  const t = nepalDateTime(instant);
  return {
    bs: formatBsDate(calendar.toBs(t)),
    ad: formatCivil(t),
    time: `${p2(t.hh)}:${p2(t.mi)}`,
  };
}

/** `YYYY.MM.DD`, the IRD date format (spec sample `2074.07.06`). */
export function formatBsDate(bs: BsDate): string {
  return `${p4(bs.y)}.${p2(bs.m)}.${p2(bs.d)}`;
}

/** Reads `YYYY.MM.DD`, `YYYY-MM-DD` or `YYYY/MM/DD`. Checks the shape only, not the calendar. */
export function parseBsDate(text: string): BsDate {
  const match = /^(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})$/.exec(text.trim());
  if (!match) throw new ValidationError(`Not a BS date: ${text}`);
  return { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) };
}
