import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SPEC_TEST_USER, startMockServer, type MockServer } from '@cbms-local/cbms-mock-server';
import { Cbms } from '@cbms-local/cbms-sync';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { storageConformance } from '@cbms-local/cbms-adapters/conformance';
import { openSqlite, sqliteAdapter, type SqliteDatabase } from '../src/index.js';

// node:sqlite exists unflagged from Node 22.13 / 23.4. On older Node (the engines floor is 20.19)
// the SQLite tests are skipped, and openSqlite must say why.
const nodeSqlite = await import('node:sqlite').catch(() => undefined);
type DatabaseSync = { close(): void; exec(sql: string): void };
const memoryDb = () => new nodeSqlite!.DatabaseSync(':memory:') as unknown as SqliteDatabase;

describe.runIf(!nodeSqlite)('without node:sqlite', () => {
  it('openSqlite explains which Node versions it needs', async () => {
    await expect(openSqlite(':memory:')).rejects.toThrow(/^22.13.0 || >=23.4.0/);
  });
});

describe.runIf(nodeSqlite)('sqlite adapter conformance', () => {
  for (const c of storageConformance(() => sqliteAdapter({ database: memoryDb() }))) {
    it(c.name, c.run);
  }
});

describe.runIf(nodeSqlite)('sqlite on a file', () => {
  let mock: MockServer;
  let dir: string;
  // Every connection is closed before the folder is removed (Windows will not delete open files).
  const opened = new Set<SqliteDatabase>();
  const open = async (file: string) => {
    const database = await openSqlite(file);
    opened.add(database);
    return database;
  };
  const close = (database: SqliteDatabase) => {
    (database as unknown as DatabaseSync).close();
    opened.delete(database);
  };
  beforeAll(async () => {
    mock = await startMockServer();
    dir = mkdtempSync(join(tmpdir(), 'cbms-sqlite-'));
  });
  afterAll(async () => {
    await mock.close();
    for (const database of opened) close(database);
    rmSync(dir, { recursive: true, force: true });
  });

  const sale = (n: string) => ({
    invoiceNumber: n,
    issuedAt: new Date(),
    buyer: { name: 'राम ट्रेडर्स', pan: '987654321' },
    lines: [{ name: 'Rice 25kg', qty: 2, unitPrice: 250000, tax: 'VAT' }],
  });
  const app = (database: SqliteDatabase) =>
    new Cbms({ env: 'sandbox', baseUrl: mock.url, storage: sqliteAdapter({ database }), credentials: SPEC_TEST_USER, sync: { mode: 'external' } });

  it('two connections (two app instances) on one file send every bill exactly once', async () => {
    mock.reset();
    const file = join(dir, 'shared.db');
    const a = app(await open(file));
    const b = app(await open(file));
    for (let i = 1; i <= 20; i++) await a.issueInvoice(sale(`INV-${i}`));
    await a.issueCreditNote({ creditNoteNumber: 'CN-1', refInvoiceNumber: 'INV-1', reason: 'Damaged', lines: [{ name: 'Rice 25kg', qty: 1, unitPrice: 250000, tax: 'VAT' }] });
    await Promise.all([a.syncOnce(), b.syncOnce(), a.syncOnce(), b.syncOnce()]);
    await a.syncOnce();
    expect(mock.requests.filter((r) => r.endpoint === 'bill')).toHaveLength(20);
    expect(new Set(mock.requests.map((r) => r.body.invoice_number ?? r.body.credit_note_number)).size).toBe(21);
    expect(await b.status()).toMatchObject({ synced: 21, unsynced: 0 });
  });

  it('keeps bills across a restart, Devanagari included', async () => {
    const file = join(dir, 'restart.db');
    const first = await open(file);
    const bill = await app(first).issueInvoice(sale('INV-1'));
    close(first);
    const again = app(await open(file));
    expect(await again.get(bill.id)).toMatchObject({ number: 'INV-1', state: 'PENDING', payload: { buyer_name: 'राम ट्रेडर्स' } });
  });

  it('refuses to delete bills or change audit entries, even with raw SQL', async () => {
    const database = await open(join(dir, 'triggers.db'));
    await app(database).issueInvoice(sale('INV-1'));
    expect(() => database.exec('DELETE FROM cbms_outbox')).toThrow(/never deleted/);
    expect(() => database.exec("UPDATE cbms_audit SET action = 'x'")).toThrow(/append-only/);
    expect(() => database.exec('DELETE FROM cbms_audit')).toThrow(/append-only/);
  });

  it('rejects an unsafe table prefix', () => {
    expect(() => sqliteAdapter({ database: memoryDb(), prefix: 'x; DROP TABLE y' })).toThrow(TypeError);
  });
});
