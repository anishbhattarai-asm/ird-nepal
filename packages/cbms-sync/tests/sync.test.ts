import { createCbmsClient, type CbmsClient } from '@cbms-local/cbms-client';
import {
  ConfigError,
  DuplicateNumberError,
  ReturnExceedsOriginalError,
  TransientError,
  ValidationError,
  type OutboxRecord,
} from '@cbms-local/cbms-core';
import { SPEC_TEST_USER, startMockServer, type MockServer } from '@cbms-local/cbms-mock-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Cbms } from '../src/cbms.js';
import { collect, creditNote, harness, invoice, waitFor } from './helpers.js';

let server: MockServer;
beforeAll(async () => {
  server = await startMockServer();
});
afterAll(() => server.close());
beforeEach(() => server.reset());

const sentNumbers = () =>
  server.requests.map((r) => String(r.endpoint === 'bill' ? r.body.invoice_number : r.body.credit_note_number));

describe('issue and sync', () => {
  it('stores first, returns at once, then syncs', async () => {
    const h = harness(server);
    const issued: OutboxRecord[] = [];
    const synced: OutboxRecord[] = [];
    h.cbms.on('issued', (r) => issued.push(r));
    h.cbms.on('synced', (r) => synced.push(r));

    const bill = await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    expect(bill).toMatchObject({ state: 'PENDING', number: 'INV-1', fiscalYear: '2083.084', bsDate: '2083.08.22', grandTotal: 595000 });
    expect(server.requests).toHaveLength(0);
    expect(issued).toHaveLength(1);

    const report = await h.cbms.syncOnce();
    expect(report).toMatchObject({ attempted: 1, synced: 1, offline: false });
    expect(synced.map((r) => r.state)).toEqual(['SYNCED']);
    expect(server.requests[0]!.body).toMatchObject({ invoice_number: 'INV-1', isrealtime: true, total_sales: 5950 });
    expect(await h.cbms.status()).toMatchObject({ synced: 1, pending: 0, unsynced: 0, lastSyncAt: h.now() });
    expect(await h.cbms.health()).toBe('ok');
    const audit = await collect(h.cbms.auditLog());
    expect(audit.map((a) => a.action)).toEqual(['issue', 'sync']);
  });

  it('rejects bad input synchronously and stores nothing', async () => {
    const h = harness(server);
    await expect(h.cbms.issueInvoice({ ...invoice('INV-1', h.now()), lines: [] })).rejects.toThrow(ValidationError);
    expect(h.storage.all()).toHaveLength(0);
    expect(await collect(h.cbms.auditLog())).toHaveLength(0);
  });

  it('refuses a duplicate invoice number in the same fiscal year', async () => {
    const h = harness(server);
    await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    await expect(h.cbms.issueInvoice(invoice('INV-1', h.now()))).rejects.toThrow(DuplicateNumberError);
    expect(h.storage.all()).toHaveLength(1);
  });

  it('inline mode sends during issue', async () => {
    const h = harness(server, { sync: { mode: 'inline' } });
    const bill = await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    expect(bill.state).toBe('SYNCED');
    expect(server.bills.size).toBe(1);
  });

  it('background mode syncs by itself', async () => {
    const h = harness(server, { now: undefined, sync: { mode: 'background', intervalMs: 20 } });
    const done = new Promise<OutboxRecord>((resolve) => h.cbms.on('synced', resolve));
    await h.cbms.issueInvoice(invoice('INV-1', new Date()));
    expect((await done).state).toBe('SYNCED');
    await h.cbms.close();
    await expect(h.cbms.issueInvoice(invoice('INV-2', new Date()))).rejects.toThrow(ConfigError);
  });

  it('sends isrealtime false when the bill waited more than 5 minutes', async () => {
    const h = harness(server);
    await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    h.advance(5 * 60_000 + 1);
    await h.cbms.syncOnce();
    expect(server.requests[0]!.body.isrealtime).toBe(false);
  });

  it('sends one tenant in issue order', async () => {
    const h = harness(server, { sync: { concurrencyPerTenant: 1 } });
    for (let i = 1; i <= 6; i++) await h.cbms.issueInvoice(invoice(`INV-${i}`, h.now()));
    await h.cbms.syncOnce();
    expect(sentNumbers()).toEqual(['INV-1', 'INV-2', 'INV-3', 'INV-4', 'INV-5', 'INV-6']);
  });
});

describe('retries', () => {
  it('a lost reply is not counted, and the retry gets 101 which counts as synced', async () => {
    const h = harness(server);
    const events: string[] = [];
    h.cbms.on('offline', () => events.push('offline'));
    h.cbms.on('online', () => events.push('online'));
    const bill = await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    server.enqueue({ dropAfterSave: true });

    expect((await h.cbms.syncOnce()).offline).toBe(true);
    expect(await h.cbms.get(bill.id)).toMatchObject({ state: 'PENDING', attempts: 0 });
    expect(server.bills.size).toBe(1); // the IRD has it already

    await h.cbms.syncOnce();
    expect(await h.cbms.get(bill.id)).toMatchObject({ state: 'SYNCED', lastResponseCode: 101, attempts: 1 });
    expect(events).toEqual(['offline', 'online']);
    expect(server.requests.map((r) => r.outcome)).toEqual(['dropped', 101]);
  });

  it('backs off on code 103 and sends again when due', async () => {
    const h = harness(server);
    const retrying: Date[] = [];
    h.cbms.on('retrying', (_r, _e, next) => retrying.push(next));
    const bill = await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    server.enqueue({ code: 103 });
    await h.cbms.syncOnce();
    expect(await h.cbms.get(bill.id)).toMatchObject({ state: 'RETRYING', attempts: 1, lastResponseCode: 103 });
    expect(retrying[0]!.getTime() - h.now().getTime()).toBe(5000);

    await h.cbms.syncOnce();
    expect(server.requests).toHaveLength(1); // not due yet
    h.advance(5000);
    await h.cbms.syncOnce();
    expect(await h.cbms.get(bill.id)).toMatchObject({ state: 'SYNCED', attempts: 2 });
  });

  it('gives up after maxAttempts, and retry() starts over', async () => {
    const h = harness(server, { sync: { maxAttempts: 3, backoffMs: [1000] } });
    const failed: OutboxRecord[] = [];
    h.cbms.on('failed', (r) => failed.push(r));
    const bill = await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    server.enqueue({ code: 103 }, { status: 503 }, { code: 103 });
    for (let i = 0; i < 3; i++) {
      await h.cbms.syncOnce();
      h.advance(1200);
    }
    expect(await h.cbms.get(bill.id)).toMatchObject({ state: 'FAILED', attempts: 3 });
    expect(failed).toHaveLength(1);
    expect(await h.cbms.health()).toBe('degraded');

    await expect(h.cbms.retry(failed[0]!.id, 'owner')).resolves.toMatchObject({ state: 'PENDING', attempts: 0 });
    await h.cbms.syncOnce();
    expect(await h.cbms.get(bill.id)).toMatchObject({ state: 'SYNCED' });
    await expect(h.cbms.retry(bill.id)).rejects.toThrow(ValidationError);
    const audit = await collect(h.cbms.auditLog(undefined, bill.id));
    expect(audit.map((a) => a.action)).toEqual(['issue', 'fail', 'retry', 'sync']);
    expect(audit[2]!.actor).toBe('owner');
  });

  it('a data error rejects that bill only; the others keep flowing', async () => {
    const h = harness(server, { sync: { concurrencyPerTenant: 1 } });
    const rejected: string[] = [];
    h.cbms.on('rejected', (r, e) => rejected.push(`${r.number}:${e.irdCode}`));
    await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    await h.cbms.issueInvoice(invoice('INV-2', h.now()));
    server.enqueue({ code: 104 });
    await h.cbms.syncOnce();
    expect(rejected).toEqual(['INV-1:104']);
    expect(await h.cbms.status()).toMatchObject({ rejected: 1, synced: 1 });
  });
});

describe('offline', () => {
  function flakyClient(real: CbmsClient, state: { online: boolean }): CbmsClient {
    const down = async () => ({ ok: false as const, error: new TransientError('network', 'Could not reach CBMS: ENOTFOUND') });
    return {
      baseUrl: real.baseUrl,
      sendBill: (b) => (state.online ? real.sendBill(b) : down()),
      sendReturn: (b) => (state.online ? real.sendReturn(b) : down()),
    };
  }

  it('keeps bills pending while offline, then drains them in order', async () => {
    const net = { online: false };
    const real = createCbmsClient({ env: 'sandbox', baseUrl: server.url });
    const h = harness(server, { client: flakyClient(real, net), sync: { concurrencyPerTenant: 1, backlogAgeMs: 60_000 } });
    const offline: unknown[] = [];
    h.cbms.on('offline', (e) => offline.push(e));
    for (let i = 1; i <= 4; i++) await h.cbms.issueInvoice(invoice(`INV-${i}`, h.now()));

    for (let i = 0; i < 3; i++) {
      expect((await h.cbms.syncOnce()).offline).toBe(true);
      h.advance(30_000);
    }
    expect(offline).toHaveLength(1);
    expect(h.storage.all().map((r) => [r.state, r.attempts])).toEqual(Array(4).fill(['PENDING', 0]));
    expect(await h.cbms.health()).toBe('down'); // offline for 90 s > backlogAgeMs

    net.online = true;
    await h.cbms.syncOnce();
    expect(sentNumbers()).toEqual(['INV-1', 'INV-2', 'INV-3', 'INV-4']);
    expect(await h.cbms.health()).toBe('ok');
  });

  it('an unreachable server counts as offline', async () => {
    const dead = await startMockServer();
    const url = dead.url;
    await dead.close();
    const h = harness(server, { baseUrl: url });
    await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    expect((await h.cbms.syncOnce()).offline).toBe(true);
    expect(await h.cbms.status()).toMatchObject({ pending: 1, offline: true });
  });

  it('warns once about a backlog', async () => {
    const net = { online: false };
    const h = harness(server, {
      client: flakyClient(createCbmsClient({ env: 'sandbox', baseUrl: server.url }), net),
      sync: { backlogThreshold: 2 },
    });
    const backlog: number[] = [];
    h.cbms.on('backlog', (_t, s) => backlog.push(s.unsynced));
    for (let i = 1; i <= 3; i++) await h.cbms.issueInvoice(invoice(`INV-${i}`, h.now()));
    await h.cbms.syncOnce();
    await h.cbms.syncOnce();
    expect(backlog).toEqual([3]);
  });
});

describe('credentials', () => {
  it('pauses the tenant on code 100, survives a restart, and resumes when fixed', async () => {
    const h = harness(server, { sync: { concurrencyPerTenant: 1 } });
    const authFailed: string[] = [];
    h.cbms.on('authFailed', (t) => authFailed.push(t));
    for (let i = 1; i <= 3; i++) await h.cbms.issueInvoice(invoice(`INV-${i}`, h.now()));
    server.setUsers([{ ...SPEC_TEST_USER, password: 'changed-on-ird' }]);

    await h.cbms.syncOnce();
    expect(server.requests).toHaveLength(1); // stops at the first refusal
    expect(authFailed).toEqual(['default']);
    expect(await h.cbms.health()).toBe('down');
    await h.cbms.syncOnce();
    expect(server.requests).toHaveLength(1);

    // A fresh process on the same storage also stays paused.
    const restarted = harness(server, { sync: { concurrencyPerTenant: 1 } }, { storage: h.storage, clock: h.clock });
    await restarted.cbms.syncOnce();
    expect(server.requests).toHaveLength(1);

    server.setUsers([SPEC_TEST_USER]);
    expect(await restarted.cbms.resumeTenant('default', 'owner')).toBe(1);
    await restarted.cbms.syncOnce();
    expect(await restarted.cbms.status()).toMatchObject({ synced: 3, pausedAuth: 0 });
  });

  it('a resume on one instance is noticed by another that saw the failure', async () => {
    const a = harness(server, { sync: { concurrencyPerTenant: 1 } });
    const b = harness(server, { sync: { concurrencyPerTenant: 1 } }, { storage: a.storage, clock: a.clock });
    const authFailed: string[] = [];
    b.cbms.on('authFailed', (t) => authFailed.push(t));
    await a.cbms.issueInvoice(invoice('INV-1', a.now()));
    await a.cbms.issueInvoice(invoice('INV-2', a.now()));
    server.setUsers([{ ...SPEC_TEST_USER, password: 'changed-on-ird' }]);
    await b.cbms.syncOnce();
    expect(authFailed).toEqual(['default']);

    server.setUsers([SPEC_TEST_USER]);
    await a.cbms.resumeTenant();
    await b.cbms.syncOnce();
    expect(await b.cbms.status()).toMatchObject({ synced: 2, pausedAuth: 0 });

    // A second failure after the resume is reported again.
    await a.cbms.issueInvoice(invoice('INV-3', a.now()));
    server.setUsers([]);
    await b.cbms.syncOnce();
    expect(authFailed).toEqual(['default', 'default']);
  });

  it('one tenant with a bad password does not block another', async () => {
    const creds = {
      shopA: { username: 'Test_CBMS', password: 'wrong', sellerPan: '999999999' },
      shopB: { ...SPEC_TEST_USER },
    };
    const h = harness(server, { credentials: (t: string) => creds[t as keyof typeof creds] });
    await h.cbms.issueInvoice(invoice('A-1', h.now(), { tenantId: 'shopA' }));
    await h.cbms.issueInvoice(invoice('B-1', h.now(), { tenantId: 'shopB' }));
    await h.cbms.syncOnce();
    expect(await h.cbms.status('shopA')).toMatchObject({ pausedAuth: 1 });
    expect(await h.cbms.status('shopB')).toMatchObject({ synced: 1 });
  });

  it('a resolver error leaves the bill pending and reports it', async () => {
    let fail = false;
    const h = harness(server, {
      credentials: () => {
        if (fail) throw new Error('vault unreachable');
        return SPEC_TEST_USER;
      },
    });
    const errors: unknown[] = [];
    h.cbms.on('workerError', (e) => errors.push(e));
    const bill = await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    fail = true;
    await h.cbms.syncOnce();
    expect(errors).toHaveLength(1);
    expect(await h.cbms.get(bill.id)).toMatchObject({ state: 'PENDING', attempts: 0 });
    fail = false;
    h.advance(5000);
    await h.cbms.syncOnce();
    expect(await h.cbms.get(bill.id)).toMatchObject({ state: 'SYNCED' });
  });
});

describe('credit notes', () => {
  it('a return never goes before its original bill', async () => {
    const h = harness(server, { sync: { backoffMs: [1000] } });
    const waiting: string[] = [];
    h.cbms.on('waitingOriginal', (r) => waiting.push(r.number));
    await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    const note = await h.cbms.issueCreditNote(creditNote('CN-1', 'INV-1', h.now()));
    expect(note).toMatchObject({ kind: 'RETURN', refNumber: 'INV-1', grandTotal: 282500 });

    server.enqueue({ code: 103, when: 'bill' });
    await h.cbms.syncOnce();
    expect(waiting).toEqual(['CN-1']);
    expect(server.requests.map((r) => r.endpoint)).toEqual(['bill']);

    h.advance(1000);
    await h.cbms.syncOnce();
    expect(server.requests.map((r) => `${r.endpoint}:${r.outcome}`)).toEqual(['bill:103', 'bill:200', 'return:200']);
    expect(await h.cbms.status()).toMatchObject({ synced: 2, waitingOriginal: 0 });
  });

  it('a 105 for a return whose bill is synced here is retried, not parked forever', async () => {
    const h = harness(server, { sync: { maxAttempts: 2, backoffMs: [1000] } });
    await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    await h.cbms.syncOnce();
    const note = await h.cbms.issueCreditNote(creditNote('CN-1', 'INV-1', h.now()));
    server.enqueue({ code: 105 }, { code: 105 });
    await h.cbms.syncOnce();
    expect(await h.cbms.get(note.id)).toMatchObject({ state: 'RETRYING', attempts: 1, lastResponseCode: 105 });
    h.advance(1000);
    await h.cbms.syncOnce();
    expect(await h.cbms.get(note.id)).toMatchObject({ state: 'FAILED', attempts: 2 });
  });

  it('cannot return more than was sold, across several notes', async () => {
    const h = harness(server);
    await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    await h.cbms.issueCreditNote(creditNote('CN-1', 'INV-1', h.now(), 1));
    await expect(h.cbms.issueCreditNote(creditNote('CN-2', 'INV-1', h.now(), 2))).rejects.toThrow(ReturnExceedsOriginalError);
    await h.cbms.issueCreditNote(creditNote('CN-3', 'INV-1', h.now(), 1));
    await expect(h.cbms.issueCreditNote(creditNote('CN-4', 'INV-1', h.now(), 0.5))).rejects.toThrow(ReturnExceedsOriginalError);
  });

  it('two counters returning the last unit at once: exactly one succeeds', async () => {
    const h = harness(server);
    await h.cbms.issueInvoice(invoice('INV-1', h.now(), { lines: [{ name: 'Rice 25kg', qty: 1, unitPrice: 250000, tax: 'VAT' }] }));
    const results = await Promise.allSettled(
      ['CN-1', 'CN-2', 'CN-3'].map((n) => h.cbms.issueCreditNote(creditNote(n, 'INV-1', h.now(), 1))),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(ReturnExceedsOriginalError);
  });

  it('a duplicate credit note number gives its reservation back', async () => {
    const h = harness(server);
    const bill = await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    await h.cbms.issueCreditNote(creditNote('CN-1', 'INV-1', h.now(), 1));
    await expect(h.cbms.issueCreditNote(creditNote('CN-1', 'INV-1', h.now(), 1))).rejects.toThrow(DuplicateNumberError);
    expect((await h.cbms.get(bill.id))!.returned!.lines).toEqual([{ key: 'VAT|Rice 25kg', qtyMicro: 1_000_000 }]);
    await expect(h.cbms.issueCreditNote(creditNote('CN-2', 'INV-1', h.now(), 1))).resolves.toBeTruthy();
  });

  it('finds the original across fiscal years, and asks when it is ambiguous', async () => {
    const h = harness(server);
    const lastYear = new Date('2026-07-10T04:00:00Z'); // BS 2083-03-26, FY 2082.083
    await h.cbms.issueInvoice(invoice('INV-1', lastYear));
    const note = await h.cbms.issueCreditNote(creditNote('CN-1', 'INV-1', h.now()));
    expect(note.fiscalYear).toBe('2083.084');
    await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    await expect(h.cbms.issueCreditNote(creditNote('CN-2', 'INV-1', h.now()))).rejects.toThrow(/more than one fiscal year/);
    await expect(
      h.cbms.issueCreditNote(creditNote('CN-2', 'INV-1', h.now(), 1, { refFiscalYear: '2082.083' })),
    ).resolves.toMatchObject({ refNumber: 'INV-1' });
    await expect(h.cbms.issueCreditNote(creditNote('CN-3', 'NOPE', h.now()))).rejects.toThrow(/not found/);
  });
});

describe('concurrency and crashes', () => {
  it('two workers on one storage send every bill exactly once', async () => {
    const a = harness(server);
    const b = harness(server, {}, { storage: a.storage, clock: a.clock });
    for (let i = 1; i <= 20; i++) await a.cbms.issueInvoice(invoice(`INV-${i}`, a.now()));
    await Promise.all([a.cbms.syncOnce(), b.cbms.syncOnce(), a.cbms.syncOnce(), b.cbms.syncOnce()]);
    expect(server.requests).toHaveLength(20);
    expect(new Set(sentNumbers()).size).toBe(20);
    expect(await a.cbms.status()).toMatchObject({ synced: 20 });
  });

  it('a worker that died holding a lease: the bill goes out after the lease expires', async () => {
    const h = harness(server, { sync: { leaseMs: 60_000 } });
    await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    await h.storage.leaseNext('default', h.now(), 60_000, 10); // the dead worker
    await h.cbms.syncOnce();
    expect(server.requests).toHaveLength(0);
    h.advance(60_000);
    await h.cbms.syncOnce();
    expect(await h.cbms.status()).toMatchObject({ synced: 1 });
  });

  it('a slow worker whose lease expired mid-send: the second send gets 101 and the bill is synced once', async () => {
    const a = harness(server, { sync: { leaseMs: 1000 } });
    const b = harness(server, { sync: { leaseMs: 1000 } }, { storage: a.storage, clock: a.clock });
    const synced: string[] = [];
    a.cbms.on('synced', () => synced.push('a'));
    b.cbms.on('synced', () => synced.push('b'));
    const bill = await a.cbms.issueInvoice(invoice('INV-1', a.now()));
    server.enqueue({ delayMs: 300 });
    const slow = a.cbms.syncOnce();
    await waitFor(() => server.requests.length === 1);
    a.advance(1001);
    await b.cbms.syncOnce();
    await slow;
    expect(server.requests.map((r) => r.outcome)).toEqual([101, 200]); // b's request finished first
    expect(synced).toEqual(['b']);
    expect(await a.cbms.get(bill.id)).toMatchObject({ state: 'SYNCED' });
  });

  it('serves tenants round-robin so one backlog cannot starve another', async () => {
    const h = harness(server, { sync: { concurrencyPerTenant: 1, parallelTenants: 1 } });
    for (let i = 1; i <= 8; i++) await h.cbms.issueInvoice(invoice(`A-${i}`, h.now(), { tenantId: 'a' }));
    await h.cbms.issueInvoice(invoice('B-1', h.now(), { tenantId: 'b' }));
    await h.cbms.syncOnce();
    expect(sentNumbers().indexOf('B-1')).toBeLessThanOrEqual(1);
    expect(server.requests).toHaveLength(9);
  });

  it('caps each tenant per tick so a big backlog drains in steps', async () => {
    const h = harness(server, { sync: { maxPerTenantPerTick: 3 } });
    for (let i = 1; i <= 7; i++) await h.cbms.issueInvoice(invoice(`INV-${i}`, h.now()));
    expect((await h.cbms.syncOnce()).synced).toBe(3);
    expect((await h.cbms.syncOnce()).synced).toBe(3);
    expect((await h.cbms.syncOnce()).synced).toBe(1);
  });
});

describe('integrity and printing', () => {
  it('a bill edited in storage is rejected, never sent', async () => {
    const h = harness(server);
    const bill = await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    const leaseNext = h.storage.leaseNext.bind(h.storage);
    h.storage.leaseNext = async (...args) =>
      (await leaseNext(...args)).map((r) => ({ ...r, payload: { ...r.payload, vat: 0 } }));
    const rejected: string[] = [];
    h.cbms.on('rejected', (_r, e) => rejected.push(e.message));
    await h.cbms.syncOnce();
    expect(server.requests).toHaveLength(0);
    expect(rejected[0]).toMatch(/edited after issue/);
    const audit = await collect(h.cbms.auditLog(undefined, bill.id));
    expect(audit.map((a) => a.action)).toContain('tamper');
  });

  it('labels reprints', async () => {
    const h = harness(server);
    const bill = await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    expect(await h.cbms.markPrinted(bill.id, 'cashier-1')).toEqual({ printCount: 1, label: null });
    expect(await h.cbms.markPrinted(bill.id)).toEqual({ printCount: 2, label: 'Copy of original - 1' });
    expect(await h.cbms.markPrinted(bill.id)).toEqual({ printCount: 3, label: 'Copy of original - 2' });
    const prints = (await collect(h.cbms.auditLog(undefined, bill.id))).filter((a) => a.action === 'print');
    expect(prints.map((p) => p.actor)).toEqual(['cashier-1', undefined, undefined]);
  });
});

describe('configuration', () => {
  it('fails fast on bad config', () => {
    const storage = harness(server).storage;
    expect(() => new Cbms({ env: 'sandbox', storage, credentials: SPEC_TEST_USER, sync: { mode: 'external' } })).toThrow(/sandbox URL/);
    expect(
      () => new Cbms({ env: 'sandbox', baseUrl: server.url, storage, credentials: SPEC_TEST_USER, sync: { mode: 'external', maxAttempts: 0 } }),
    ).toThrow(ConfigError);
    expect(
      () => new Cbms({ env: 'sandbox', baseUrl: server.url, storage, credentials: SPEC_TEST_USER, rates: [], sync: { mode: 'external' } }),
    ).toThrow(ConfigError);
  });
});
