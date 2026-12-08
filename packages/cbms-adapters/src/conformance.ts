import assert from 'node:assert/strict';
import {
  DuplicateNumberError,
  NotFoundError,
  VersionConflictError,
  createUlid,
  type AuditEntry,
  type CbmsStorage,
  type OutboxRecord,
} from '@cbms-local/cbms-core';

export interface ConformanceCase {
  name: string;
  run(): Promise<void>;
}

/** Called once per case. Return a fresh, empty storage. */
export type StorageFactory = () => Promise<CbmsStorage> | CbmsStorage;

const T0 = new Date('2026-12-08T04:00:00.000Z');
const at = (ms: number) => new Date(T0.getTime() + ms);

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

/**
 * The behaviour every CbmsStorage must have. Framework-free: register each case with your
 * test runner, e.g. `for (const c of storageConformance(make)) it(c.name, c.run)`.
 */
export function storageConformance(make: StorageFactory): ConformanceCase[] {
  let clock = T0.getTime();
  const nextId = createUlid(() => clock++);

  function record(overrides: Partial<OutboxRecord> = {}): OutboxRecord {
    const number = overrides.number ?? `INV-${clock}`;
    return {
      id: nextId(),
      tenantId: 't1',
      kind: 'BILL',
      number,
      fiscalYear: '2083.084',
      bsDate: '2083.08.22',
      payload: {
        seller_pan: '999999999',
        buyer_pan: '',
        fiscal_year: '2083.084',
        buyer_name: 'राम ट्रेडर्स',
        invoice_number: number,
        invoice_date: '2083.08.22',
        total_sales: 113,
        taxable_sales_vat: 100,
        vat: 13,
        excisable_amount: 0,
        excise: 0,
        taxable_sales_hst: 0,
        hst: 0,
        amount_for_esf: 0,
        esf: 0,
        export_sales: 0,
        tax_exempted_sales: 0,
      },
      payloadHash: 'a'.repeat(64),
      lines: [
        { name: 'Rice', qty: 1, unitPrice: 10000, tax: 'VAT', gross: 10000, lineDiscount: 0, invoiceDiscount: 0, net: 10000, excise: 0, vat: 1300, hst: 0, esf: 0, total: 11300 },
      ],
      grandTotal: 11300,
      state: 'PENDING',
      attempts: 0,
      nextAttemptAt: T0,
      issuedAt: T0,
      printCount: 0,
      version: 0,
      ...overrides,
    };
  }

  const cases: [string, (s: CbmsStorage) => Promise<void>][] = [
    [
      'insert then get returns an equal copy with real Dates',
      async (s) => {
        const r = record({ refNumber: undefined, returned: { total: 0, lines: [{ key: 'VAT|Rice 2.5kg', qtyMicro: 1 }] } });
        await s.insert(r);
        const { refNumber: _drop, ...expected } = r;
        const got = await s.get(r.id);
        assert.deepEqual(got, expected);
        assert.ok(got!.issuedAt instanceof Date && got!.nextAttemptAt instanceof Date);
        assert.equal(await s.get('missing'), null);
      },
    ],
    [
      'returned objects are copies',
      async (s) => {
        const r = record();
        await s.insert(r);
        r.state = 'SYNCED';
        const got = (await s.get(r.id))!;
        assert.equal(got.state, 'PENDING');
        got.payload.vat = 999;
        assert.equal((await s.get(r.id))!.payload.vat, 13);
      },
    ],
    [
      'number is unique per tenant, kind and fiscal year',
      async (s) => {
        await s.insert(record({ number: 'A-1' }));
        await assert.rejects(s.insert(record({ number: 'A-1' })), DuplicateNumberError);
        await s.insert(record({ number: 'A-1', fiscalYear: '2082.083' }));
        await s.insert(record({ number: 'A-1', kind: 'RETURN' }));
        await s.insert(record({ number: 'A-1', tenantId: 't2' }));
        assert.equal((await s.findByNumber('t1', 'BILL', 'A-1')).length, 2);
        assert.equal((await s.findByNumber('t1', 'BILL', 'A-1', '2082.083')).length, 1);
        assert.equal((await s.findByNumber('t1', 'RETURN', 'A-1')).length, 1);
        assert.equal((await s.findByNumber('t3', 'BILL', 'A-1')).length, 0);
      },
    ],
    [
      'two inserts racing for one number: exactly one wins',
      async (s) => {
        const results = await Promise.allSettled([1, 2, 3, 4].map(() => s.insert(record({ number: 'RACE' }))));
        assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
        for (const r of results) if (r.status === 'rejected') assert.ok(r.reason instanceof DuplicateNumberError);
      },
    ],
    [
      'update applies the patch, removes undefined keys and bumps version',
      async (s) => {
        const r = record({ lastError: 'boom', leaseUntil: at(1000) });
        await s.insert(r);
        const u = await s.update(r.id, { state: 'SYNCED', syncedAt: at(5), lastError: undefined, leaseUntil: undefined }, 0);
        assert.equal(u.version, 1);
        assert.equal(u.state, 'SYNCED');
        assert.deepEqual(u.syncedAt, at(5));
        assert.ok(!('lastError' in u) && !('leaseUntil' in u));
        assert.deepEqual(await s.get(r.id), u);
      },
    ],
    [
      'update with a stale version or unknown id fails, and changes nothing',
      async (s) => {
        const r = record();
        await s.insert(r);
        await s.update(r.id, { attempts: 1 }, 0);
        await assert.rejects(s.update(r.id, { attempts: 5 }, 0), VersionConflictError);
        await assert.rejects(s.update('missing', { attempts: 5 }, 0), NotFoundError);
        assert.equal((await s.get(r.id))!.attempts, 1);
      },
    ],
    [
      'update refuses to touch frozen fields',
      async (s) => {
        const r = record();
        await s.insert(r);
        const sneaky = { payload: { ...r.payload, vat: 0 } } as never;
        await assert.rejects(s.update(r.id, sneaky, 0), TypeError);
        assert.equal((await s.get(r.id))!.payload.vat, 13);
      },
    ],
    [
      'concurrent updates with the same version: exactly one wins',
      async (s) => {
        const r = record();
        await s.insert(r);
        const results = await Promise.allSettled([1, 2, 3].map((n) => s.update(r.id, { attempts: n }, 0)));
        assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
      },
    ],
    [
      'leaseNext claims due records oldest first, up to the limit',
      async (s) => {
        const a = record();
        const b = record();
        const notDue = record({ nextAttemptAt: at(60_000) });
        const retrying = record({ state: 'RETRYING' });
        const synced = record({ state: 'SYNCED' });
        const waiting = record({ state: 'WAITING_ORIGINAL' });
        const other = record({ tenantId: 't2' });
        for (const r of [retrying, b, notDue, a, synced, waiting, other]) await s.insert(r);
        const first = await s.leaseNext('t1', T0, 30_000, 2);
        assert.deepEqual(first.map((r) => r.id), [a.id, b.id]);
        assert.deepEqual(first[0]!.leaseUntil, at(30_000));
        assert.equal(first[0]!.version, 1);
        const second = await s.leaseNext('t1', T0, 30_000, 10);
        assert.deepEqual(second.map((r) => r.id), [retrying.id]);
        assert.deepEqual(await s.leaseNext('t1', T0, 30_000, 10), []);
      },
    ],
    [
      'an expired lease can be claimed again; an updated lease is released',
      async (s) => {
        const r = record();
        await s.insert(r);
        const [leased] = await s.leaseNext('t1', T0, 1000, 1);
        assert.deepEqual(await s.leaseNext('t1', at(999), 1000, 1), []);
        const again = await s.leaseNext('t1', at(1000), 1000, 1);
        assert.equal(again[0]!.id, r.id);
        assert.equal(again[0]!.version, leased!.version + 1);
        await s.update(r.id, { leaseUntil: undefined }, again[0]!.version);
        assert.equal((await s.leaseNext('t1', at(1001), 1000, 1)).length, 1);
      },
    ],
    [
      'concurrent leaseNext calls never hand out the same record',
      async (s) => {
        for (let i = 0; i < 20; i++) await s.insert(record());
        const batches = await Promise.all([1, 2, 3, 4, 5].map(() => s.leaseNext('t1', T0, 30_000, 6)));
        const ids = batches.flat().map((r) => r.id);
        assert.equal(ids.length, 20);
        assert.equal(new Set(ids).size, 20);
      },
    ],
    [
      'findByState and findReturnsOf',
      async (s) => {
        const bill = record();
        const ret1 = record({ kind: 'RETURN', refId: bill.id, refNumber: bill.number, state: 'WAITING_ORIGINAL' });
        const ret2 = record({ kind: 'RETURN', refId: bill.id, refNumber: bill.number });
        for (const r of [bill, ret2, ret1]) await s.insert(r);
        assert.deepEqual((await s.findReturnsOf('t1', bill.id)).map((r) => r.id), [ret1.id, ret2.id]);
        assert.deepEqual((await s.findByState('t1', 'WAITING_ORIGINAL', 10)).map((r) => r.id), [ret1.id]);
        assert.equal((await s.findByState('t1', 'PENDING', 1)).length, 1);
        assert.deepEqual(await s.findReturnsOf('t2', bill.id), []);
      },
    ],
    [
      'stats counts states and finds the oldest unsynced and last synced',
      async (s) => {
        await s.insert(record({ issuedAt: at(5000) }));
        await s.insert(record({ state: 'PAUSED_AUTH', issuedAt: at(1000) }));
        await s.insert(record({ state: 'FAILED', issuedAt: at(0) }));
        await s.insert(record({ state: 'SYNCED', syncedAt: at(7000) }));
        await s.insert(record({ state: 'SYNCED', syncedAt: at(9000) }));
        await s.insert(record({ tenantId: 't2', issuedAt: at(-5000) }));
        const st = await s.stats('t1');
        assert.deepEqual(st.counts, { PENDING: 1, RETRYING: 0, WAITING_ORIGINAL: 0, PAUSED_AUTH: 1, SYNCED: 2, FAILED: 1, REJECTED: 0 });
        assert.deepEqual(st.oldestUnsyncedAt, at(1000));
        assert.deepEqual(st.lastSyncedAt, at(9000));
        const empty = await s.stats('nobody');
        assert.equal(empty.counts.PENDING, 0);
        assert.equal(empty.oldestUnsyncedAt, undefined);
      },
    ],
    [
      'activeTenants lists tenants with sendable work',
      async (s) => {
        await s.insert(record({ tenantId: 'b' }));
        await s.insert(record({ tenantId: 'a', state: 'RETRYING' }));
        await s.insert(record({ tenantId: 'c', state: 'SYNCED' }));
        await s.insert(record({ tenantId: 'd', state: 'PAUSED_AUTH' }));
        assert.deepEqual(await s.activeTenants(), ['a', 'b']);
      },
    ],
    [
      'listForReport filters by fiscal year and BS month, in issue order',
      async (s) => {
        const shrawan = record({ bsDate: '2083.04.01', issuedAt: at(3000) });
        const mangsir = record({ bsDate: '2083.08.22', issuedAt: at(1000) });
        const baisakh = record({ bsDate: '2084.01.05', issuedAt: at(9000) });
        const lastYear = record({ fiscalYear: '2082.083', bsDate: '2083.01.05' });
        for (const r of [baisakh, lastYear, shrawan, mangsir]) await s.insert(r);
        const all = await collect(s.listForReport('t1', '2083.084'));
        assert.deepEqual(all.map((r) => r.id), [mangsir.id, shrawan.id, baisakh.id]);
        assert.deepEqual((await collect(s.listForReport('t1', '2083.084', 1))).map((r) => r.id), [baisakh.id]);
        assert.deepEqual((await collect(s.listForReport('t1', '2083.084', 4))).map((r) => r.id), [shrawan.id]);
        assert.deepEqual((await collect(s.listForReport('t1', '2082.083', 1))).map((r) => r.id), [lastYear.id]);
      },
    ],
    [
      'audit is append-only and listed in time order',
      async (s) => {
        const e = (n: number, recordId?: string): AuditEntry => ({
          id: nextId(),
          at: at(n),
          tenantId: 't1',
          action: 'issue',
          ...(recordId ? { recordId } : {}),
          detail: { n, note: null },
        });
        const second = e(2000, 'r1');
        const first = e(1000, 'r1');
        const other = e(1500);
        for (const x of [second, first, other]) await s.appendAudit(x);
        await s.appendAudit({ ...e(0), tenantId: 't2' });
        assert.deepEqual(await collect(s.listAudit('t1')), [first, other, second]);
        assert.deepEqual(await collect(s.listAudit('t1', 'r1')), [first, second]);
      },
    ],
    [
      'nextSequence counts from 1, per tenant and key',
      async (s) => {
        assert.equal(await s.nextSequence('t1', 'INV|2083.084'), 1);
        assert.equal(await s.nextSequence('t1', 'INV|2083.084'), 2);
        assert.equal(await s.nextSequence('t1', 'INV|2084.085'), 1);
        assert.equal(await s.nextSequence('t1', 'CN|2083.084'), 1);
        assert.equal(await s.nextSequence('t2', 'INV|2083.084'), 1);
        assert.equal(await s.nextSequence('t1', 'INV|2083.084'), 3);
      },
    ],
    [
      'concurrent nextSequence calls never share a value or skip one',
      async (s) => {
        const values = await Promise.all(Array.from({ length: 20 }, () => s.nextSequence('t1', 'RACE')));
        assert.deepEqual([...values].sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i + 1));
      },
    ],
  ];

  return cases.map(([name, body]) => ({
    name,
    run: async () => body(await make()),
  }));
}
