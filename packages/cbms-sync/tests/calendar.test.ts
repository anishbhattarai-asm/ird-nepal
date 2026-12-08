import { BsOutOfRangeError, type CalendarStatus } from '@cbms-local/cbms-core';
import { startMockServer, type MockServer } from '@cbms-local/cbms-mock-server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Logger } from '../src/logger.js';
import { harness, invoice } from './helpers.js';

// Example values only (one library's projection), not the official 2084 calendar.
const Y2084 = [31, 31, 32, 31, 31, 30, 30, 30, 29, 30, 30, 30];
const DAY = 86_400_000;
const at = (iso: string) => ({ t: Date.parse(iso) });
const tick = () => new Promise((r) => setTimeout(r, 10));

let server: MockServer;
beforeAll(async () => {
  server = await startMockServer();
});
afterAll(() => server.close());
afterEach(() => vi.restoreAllMocks());

function captureLogger() {
  const warnings: string[] = [];
  const logger: Logger = { debug() {}, info() {}, error() {}, warn: (_o, msg) => warnings.push(msg ?? '') };
  return { logger, warnings };
}

describe('calendarExpiring', () => {
  it('fires at startup once 60 or fewer days are left', async () => {
    const { logger, warnings } = captureLogger();
    const h = harness(server, { logger }, { clock: at('2027-02-13T04:00:00Z') });
    const events: CalendarStatus[] = [];
    h.cbms.on('calendarExpiring', (s) => events.push(s));
    await tick();
    expect(events).toEqual([{ lastSupportedBs: '2083-12-30', lastSupportedAd: '2027-04-13', daysLeft: 60 }]);
    expect(warnings[0]).toMatch(/ends on 2083-12-30 \(2027-04-13 AD\), 60 day\(s\) left/);
  });

  it('stays quiet with 61 days left', async () => {
    const h = harness(server, {}, { clock: at('2027-02-12T04:00:00Z') });
    const events: CalendarStatus[] = [];
    h.cbms.on('calendarExpiring', (s) => events.push(s));
    await tick();
    await h.cbms.syncOnce();
    expect(events).toEqual([]);
    expect(h.cbms.calendarStatus().daysLeft).toBe(61);
  });

  it('repeats at most once a day while the process runs', async () => {
    const h = harness(server, { logger: captureLogger().logger }, { clock: at('2027-03-01T04:00:00Z') });
    const days: number[] = [];
    h.cbms.on('calendarExpiring', (s) => days.push(s.daysLeft));
    await tick();
    await h.cbms.syncOnce();
    await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    h.advance(DAY - 1);
    await h.cbms.syncOnce();
    h.advance(1);
    await h.cbms.syncOnce();
    expect(days).toEqual([44, 43]);
  });

  it('without a logger, prints one Node warning per process', async () => {
    const spy = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    harness(server, {}, { clock: at('2027-04-01T04:00:00Z') });
    harness(server, {}, { clock: at('2027-04-01T04:00:00Z') });
    await tick();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![0]).toMatch(/13 day\(s\) left/);
    expect(spy.mock.calls[0]![1]).toEqual({ code: 'CBMS_CALENDAR_EXPIRING' });
  });

  it('after the table ends, says so and bills are refused', async () => {
    const { logger, warnings } = captureLogger();
    const h = harness(server, { logger }, { clock: at('2027-04-14T04:00:00Z') });
    await tick();
    expect(warnings[0]).toMatch(/ended on 2083-12-30.*new bills are refused/);
    await expect(h.cbms.issueInvoice(invoice('INV-1', h.now()))).rejects.toThrow(BsOutOfRangeError);
  });
});

describe('adding a year through config', () => {
  it('extraYears lets bills past BS 2083 through, with no warning', async () => {
    const h = harness(
      server,
      { calendar: { extraYears: { 2084: Y2084 } } },
      { clock: at('2027-04-14T04:00:00Z') },
    );
    const events: CalendarStatus[] = [];
    h.cbms.on('calendarExpiring', (s) => events.push(s));
    await tick();
    const bill = await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    expect(bill).toMatchObject({ bsDate: '2084.01.01', fiscalYear: '2083.084' });
    expect(h.cbms.calendarStatus()).toMatchObject({ lastSupportedBs: '2084-12-30', lastSupportedAd: '2028-04-12' });
    expect(events).toEqual([]);
  });

  it('a mistyped year fails at startup, not at the first bill', () => {
    expect(() => harness(server, { calendar: { extraYears: { 2084: [...Y2084.slice(0, 11), 32] } } })).toThrow(/367 days/);
    expect(() => harness(server, { calendar: { extraYears: { 2085: Y2084 } } })).toThrow(/no gaps/);
  });

  it('calendarWarningDays changes the window', async () => {
    const h = harness(server, { calendarWarningDays: 90, logger: captureLogger().logger }, { clock: at('2027-01-20T04:00:00Z') });
    const events: CalendarStatus[] = [];
    h.cbms.on('calendarExpiring', (s) => events.push(s));
    await tick();
    expect(events.map((e) => e.daysLeft)).toEqual([84]);
  });
});
