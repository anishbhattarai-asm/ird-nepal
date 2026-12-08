import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SPEC_TEST_USER, startMockServer, type MockServer } from '@cbms-local/cbms-mock-server';
import { Cbms } from '@cbms-local/cbms-sync';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { storageConformance } from '../src/conformance.js';
import { postgresAdapter } from '../src/postgres.js';

// Uses POSTGRES_URL when set, otherwise a throwaway local Postgres 17 (embedded-postgres).
let server: EmbeddedPostgres | undefined;
let connection: pg.PoolConfig;
const pools: pg.Pool[] = [];
/**
 * pg emits 'error' on a Pool when the server drops one of its idle connections (a restart, a
 * network blip, or this file's server shutting down); with no listener that becomes an uncaught
 * exception. Query errors still reject their promises, so the tests miss nothing by this.
 */
const quiet = (pool: pg.Pool) => pool.on('error', () => {});
const newPool = (max = 8) => {
  const pool = quiet(new pg.Pool({ ...connection, max }));
  pools.push(pool);
  return pool;
};

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

beforeAll(async () => {
  if (process.env.POSTGRES_URL) {
    connection = { connectionString: process.env.POSTGRES_URL };
    return;
  }
  const port = await freePort();
  // A local, throwaway server for this test run only; the password never leaves this machine.
  const password = 'local-test-only';
  server = new EmbeddedPostgres({
    databaseDir: mkdtempSync(join(tmpdir(), 'cbms-pg-')),
    user: 'postgres',
    password,
    port,
    persistent: false,
    // Windows would otherwise default to WIN1252, which cannot store Devanagari.
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    onLog: () => {},
    onError: () => {},
  });
  await server.initialise();
  await server.start();
  connection = { host: '127.0.0.1', port, user: 'postgres', password, database: 'postgres' };
});

afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
  await server?.stop();
});

let tables = 0;
const prefix = () => `t${process.pid}_${tables++}_`;

describe('postgres adapter conformance', () => {
  for (const c of storageConformance(async () => {
    const storage = postgresAdapter({ pool: pools[0] ?? newPool(), prefix: prefix() });
    await storage.ensureSchema();
    return storage;
  })) {
    it(c.name, c.run);
  }
});

describe('postgres with the sync engine', () => {
  let mock: MockServer;
  beforeAll(async () => {
    mock = await startMockServer();
  });
  afterAll(() => mock.close());

  const sale = (n: string) => ({
    invoiceNumber: n,
    issuedAt: new Date(),
    buyer: { name: 'Ram Traders', pan: '987654321' },
    lines: [{ name: 'Rice 25kg', qty: 2, unitPrice: 250000, tax: 'VAT' }],
  });

  it('two app servers with their own pools drain one queue, each bill exactly once', async () => {
    const p = prefix();
    const [a, b] = [newPool(), newPool()].map(
      (pool) =>
        new Cbms({
          env: 'sandbox',
          baseUrl: mock.url,
          storage: postgresAdapter({ pool, prefix: p }),
          credentials: SPEC_TEST_USER,
          sync: { mode: 'external', concurrencyPerTenant: 4 },
        }),
    );
    for (let i = 1; i <= 30; i++) await a!.issueInvoice(sale(`INV-${i}`));
    await b!.issueCreditNote({ creditNoteNumber: 'CN-1', refInvoiceNumber: 'INV-1', reason: 'Damaged', lines: [{ name: 'Rice 25kg', qty: 1, unitPrice: 250000, tax: 'VAT' }] });
    await Promise.all([a!.syncOnce(), b!.syncOnce(), a!.syncOnce(), b!.syncOnce()]);
    await a!.syncOnce();
    expect(mock.requests.filter((r) => r.endpoint === 'bill')).toHaveLength(30);
    expect(new Set(mock.requests.map((r) => r.body.invoice_number ?? r.body.credit_note_number)).size).toBe(31);
    expect(await b!.status()).toMatchObject({ synced: 31, unsynced: 0 });
  });

  it('two servers creating the schema at once both succeed', async () => {
    const p = prefix();
    await Promise.all([postgresAdapter({ pool: newPool(), prefix: p }).ensureSchema(), postgresAdapter({ pool: newPool(), prefix: p }).ensureSchema()]);
  });

  it('refuses a database that cannot store Nepali text', async () => {
    const admin = newPool(1);
    const name = `latin_${process.pid}`;
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.query(`CREATE DATABASE ${name} TEMPLATE template0 ENCODING 'WIN1252' LC_COLLATE 'C' LC_CTYPE 'C'`);
    const latin = quiet(new pg.Pool({ ...connection, database: name, max: 1 }));
    try {
      await expect(postgresAdapter({ pool: latin }).ensureSchema()).rejects.toThrow(/WIN1252 encoding; it must be UTF8/);
    } finally {
      await latin.end();
      await admin.query(`DROP DATABASE ${name}`);
    }
  });

  it('refuses to delete bills or change audit entries, even with raw SQL', async () => {
    const p = prefix();
    const pool = newPool(2);
    const app = new Cbms({ env: 'sandbox', baseUrl: mock.url, storage: postgresAdapter({ pool, prefix: p }), credentials: SPEC_TEST_USER, sync: { mode: 'external' } });
    await app.issueInvoice(sale('INV-1'));
    await expect(pool.query(`DELETE FROM ${p}outbox`)).rejects.toThrow(/DELETE on .*outbox is not allowed/);
    await expect(pool.query(`UPDATE ${p}audit SET action = 'x'`)).rejects.toThrow(/UPDATE on .*audit is not allowed/);
    await expect(pool.query(`DELETE FROM ${p}audit`)).rejects.toThrow(/not allowed/);
  });
});
