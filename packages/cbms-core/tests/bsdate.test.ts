import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import DateConverter from '@remotemerge/nepali-date-converter';
import bikram from 'bikram-sambat';
import NepaliDate from 'nepali-date-converter';
import { describe, expect, it } from 'vitest';
import { BS_TABLE } from '../src/bs-table.js';
import {
  bsDateOf,
  calendarStatus,
  defaultCalendar,
  extendBsTable,
  extendCalendar,
  formatBillDates,
  fiscalYearOf,
  fiscalYearStart,
  formatBsDate,
  nepalCivilDate,
  nepalMidnight,
  parseBsDate,
  tableCalendar,
} from '../src/bsdate.js';
import { BsOutOfRangeError, ConfigError, ValidationError } from '../src/errors.js';

const pad = (n: number) => String(n).padStart(2, '0');
const ad = (y: number, m: number, d: number) => ({ y, m, d });

describe('defaultCalendar', () => {
  it('converts known dates', () => {
    expect(defaultCalendar.toBs(ad(1943, 4, 14))).toEqual({ y: 2000, m: 1, d: 1 });
    expect(defaultCalendar.toBs(ad(2023, 4, 14))).toEqual({ y: 2080, m: 1, d: 1 });
    expect(defaultCalendar.toBs(ad(2025, 7, 16))).toEqual({ y: 2082, m: 3, d: 32 });
    expect(defaultCalendar.toBs(ad(2025, 7, 17))).toEqual({ y: 2082, m: 4, d: 1 });
    expect(defaultCalendar.toBs(ad(2026, 12, 8))).toEqual({ y: 2083, m: 8, d: 22 });
    expect(defaultCalendar.toAd({ y: 2083, m: 4, d: 1 })).toEqual(ad(2026, 7, 17));
  });

  it('covers BS 2000 to 2083 and nothing after', () => {
    expect(defaultCalendar.supportedRange()).toEqual({ from: '2000-01-01', to: '2083-12-30' });
    const last = defaultCalendar.toAd({ y: 2083, m: 12, d: 30 });
    expect(last).toEqual(ad(2027, 4, 13));
    expect(() => defaultCalendar.toBs(ad(2027, 4, 14))).toThrow(BsOutOfRangeError);
    expect(() => defaultCalendar.toBs(ad(1943, 4, 13))).toThrow(BsOutOfRangeError);
    expect(() => defaultCalendar.toAd({ y: 2084, m: 1, d: 1 })).toThrow(BsOutOfRangeError);
  });

  it('refuses dates that do not exist', () => {
    expect(() => defaultCalendar.toAd({ y: 2083, m: 1, d: 32 })).toThrow(ValidationError);
    expect(() => defaultCalendar.toAd({ y: 2083, m: 13, d: 1 })).toThrow(ValidationError);
    expect(() => defaultCalendar.toBs(ad(2025, 2, 29))).toThrow(ValidationError);
  });

  it('agrees with three independent libraries on every day it covers', () => {
    const start = Date.UTC(1943, 3, 14);
    const end = Date.UTC(2027, 3, 13);
    let days = 0;
    for (let t = start; t <= end; t += 86_400_000) {
      const d = new Date(t);
      const civil = ad(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
      const iso = `${civil.y}-${pad(civil.m)}-${pad(civil.d)}`;
      const bs = defaultCalendar.toBs(civil);
      const ours = `${bs.y}-${pad(bs.m)}-${pad(bs.d)}`;

      const r = new DateConverter(iso).toBs();
      const b = bikram.toBik(iso);
      const theirs = [`${r.year}-${pad(r.month)}-${pad(r.date)}`, `${b.year}-${pad(b.month)}-${pad(b.day)}`];
      // nepali-date-converter works in local time. Skip days the test machine's zone never had
      // (Kiribati skipped 1994-12-31), which is exactly the trap our UTC-only code avoids.
      const local = new Date(civil.y, civil.m - 1, civil.d);
      if (local.getDate() === civil.d) {
        const n = new NepaliDate(local);
        theirs.push(`${n.getYear()}-${pad(n.getMonth() + 1)}-${pad(n.getDate())}`);
      }
      if (theirs.some((x) => x !== ours)) expect({ iso, ours, theirs }).toBeUndefined();
      if (defaultCalendar.toAd(bs).d !== civil.d) expect({ iso, back: defaultCalendar.toAd(bs) }).toBeUndefined();
      days++;
    }
    expect(days).toBe(30681);
  });

  it('can be extended with a confirmed year', () => {
    const extended = tableCalendar({ ...BS_TABLE, months: [...BS_TABLE.months, [31, 31, 32, 31, 31, 30, 30, 30, 29, 30, 30, 30]] });
    expect(extended.toBs(ad(2027, 4, 14))).toEqual({ y: 2084, m: 1, d: 1 });
    expect(extended.supportedRange().to).toBe('2084-12-30');
  });

  it('rejects a malformed table', () => {
    expect(() => tableCalendar({ ...BS_TABLE, months: [[30, 30]] })).toThrow(RangeError);
    expect(() => tableCalendar({ ...BS_TABLE, months: [] })).toThrow(RangeError);
  });
});

describe('extending the calendar', () => {
  // Example values only (one library's projection), not the official 2084 calendar.
  const y2084 = [31, 31, 32, 31, 31, 30, 30, 30, 29, 30, 30, 30];

  it('adds a year after the bundled table', () => {
    const cal = extendCalendar({ 2084: y2084 });
    expect(cal.toBs(ad(2027, 4, 14))).toEqual({ y: 2084, m: 1, d: 1 });
    expect(cal.supportedRange().to).toBe('2084-12-30');
    expect(defaultCalendar.supportedRange().to).toBe('2083-12-30'); // the bundled one is untouched
  });

  it('accepts a year the table already has only with identical lengths', () => {
    expect(extendBsTable({ 2083: [...BS_TABLE.months[83]!] }).months).toHaveLength(84);
    expect(() => extendBsTable({ 2083: y2084 })).toThrow(/already in the table/);
    const withYear = extendBsTable({ 2084: y2084 });
    expect(extendBsTable({ 2084: y2084 }, withYear).months).toHaveLength(85);
  });

  it('refuses gaps, wrong month counts, impossible months and impossible years', () => {
    expect(() => extendCalendar({ 2085: y2084 })).toThrow(/expected 2084, got 2085/);
    expect(() => extendCalendar({ 2084: y2084.slice(0, 11) })).toThrow(ConfigError);
    expect(() => extendCalendar({ 2084: [...y2084.slice(0, 11), 33] })).toThrow(/29 to 32/);
    expect(() => extendCalendar({ 2084: [...y2084.slice(0, 11), 29] })).toThrow(/364 days/);
    expect(extendCalendar({ 2084: y2084, 2085: [31, 32, 31, 32, 31, 30, 30, 30, 29, 30, 29, 31] }).supportedRange().to).toBe('2085-12-31');
  });

  it('every bundled year is 365 or 366 days, which is what the check relies on', () => {
    for (const row of BS_TABLE.months) expect([365, 366]).toContain(row.reduce((a, b) => a + b, 0));
  });
});

describe('calendarStatus', () => {
  it('counts the days bills can still be dated, today included', () => {
    expect(calendarStatus(defaultCalendar, new Date('2027-04-13T12:00:00+05:45'))).toEqual({
      lastSupportedBs: '2083-12-30',
      lastSupportedAd: '2027-04-13',
      daysLeft: 1,
    });
    expect(calendarStatus(defaultCalendar, new Date('2027-04-13T23:59:59+05:45')).daysLeft).toBe(1);
    expect(calendarStatus(defaultCalendar, new Date('2027-04-14T00:00:00+05:45')).daysLeft).toBe(0);
    expect(calendarStatus(defaultCalendar, new Date('2027-02-13T09:00:00+05:45')).daysLeft).toBe(60);
    expect(calendarStatus(defaultCalendar, new Date('2026-12-08T09:00:00+05:45')).daysLeft).toBe(127);
  });
});

describe('Nepal time', () => {
  it('puts a bill on the Nepal date, not the server date', () => {
    // 23:59:59 in Nepal on Ashad 32, 2082 is 18:14:59 UTC.
    const lastSecond = new Date('2025-07-16T18:14:59Z');
    const firstSecond = new Date('2025-07-16T18:15:00Z');
    expect(nepalCivilDate(lastSecond)).toEqual(ad(2025, 7, 16));
    expect(bsDateOf(lastSecond)).toEqual({ y: 2082, m: 3, d: 32 });
    expect(fiscalYearOf(bsDateOf(lastSecond))).toBe('2081.082');
    expect(bsDateOf(firstSecond)).toEqual({ y: 2082, m: 4, d: 1 });
    expect(fiscalYearOf(bsDateOf(firstSecond))).toBe('2082.083');
  });

  it('nepalMidnight is 18:15 UTC the day before', () => {
    expect(nepalMidnight(ad(2026, 12, 8)).toISOString()).toBe('2026-12-07T18:15:00.000Z');
  });

  it('never reads the server time zone', () => {
    const dir = fileURLToPath(new URL('../src/', import.meta.url));
    const local = /\.(getFullYear|getMonth|getDate|getDay|getHours|getMinutes|getSeconds|getTimezoneOffset)\(/;
    for (const file of readdirSync(dir)) {
      expect(local.test(readFileSync(dir + file, 'utf8')), file).toBe(false);
    }
  });
});

describe('fiscal year', () => {
  it('starts on Shrawan 1', () => {
    expect(fiscalYearOf({ y: 2082, m: 8, d: 22 })).toBe('2082.083');
    expect(fiscalYearOf({ y: 2083, m: 2, d: 10 })).toBe('2082.083');
    expect(fiscalYearOf({ y: 2083, m: 3, d: 32 })).toBe('2082.083');
    expect(fiscalYearOf({ y: 2083, m: 4, d: 1 })).toBe('2083.084');
    expect(fiscalYearOf({ y: 2099, m: 4, d: 1 })).toBe('2099.100');
    expect(fiscalYearOf({ y: 2100, m: 4, d: 1 })).toBe('2100.101');
  });

  it('parses labels', () => {
    expect(fiscalYearStart('2082.083')).toBe(2082);
    expect(() => fiscalYearStart('2082.084')).toThrow(ValidationError);
    expect(() => fiscalYearStart('2082/083')).toThrow(ValidationError);
  });
});

describe('formatBillDates', () => {
  it('gives BS and AD dates and the time in Nepal, from a record or a Date', () => {
    const issuedAt = new Date('2026-12-08T18:14:00Z'); // 23:59 in Nepal
    expect(formatBillDates(issuedAt)).toEqual({ bs: '2083.08.22', ad: '2026-12-08', time: '23:59' });
    expect(formatBillDates({ issuedAt: new Date('2026-12-08T18:15:00Z') })).toEqual({ bs: '2083.08.23', ad: '2026-12-09', time: '00:00' });
  });
});

describe('BS date text', () => {
  it('formats with zero padding and reads common separators', () => {
    expect(formatBsDate({ y: 2074, m: 7, d: 6 })).toBe('2074.07.06');
    expect(parseBsDate('2074.07.06')).toEqual({ y: 2074, m: 7, d: 6 });
    expect(parseBsDate('2074-7-6')).toEqual({ y: 2074, m: 7, d: 6 });
    expect(() => parseBsDate('06.07.2074')).toThrow(ValidationError);
  });
});
