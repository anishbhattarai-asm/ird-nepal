import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createCbmsClient } from '@cbms-local/cbms-client';
import { memoryAdapter } from '@cbms-local/cbms-adapters/memory';
import { mongoAdapter } from '@cbms-local/cbms-adapters/mongodb';
import { run } from '@cbms-local/cbms-cli';
import { SPEC_TEST_USER, startMockServer, type MockServer } from '@cbms-local/cbms-mock-server';
import { Cbms, type CbmsConfig } from '@cbms-local/cbms-sync';
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain JS example modules
import { createApp } from '../src/app.mjs';
// @ts-expect-error plain JS example modules
import { switchableClient } from '../src/network.mjs';
// @ts-expect-error plain JS example modules
import { MOCK_LOGIN, settingsFromEnv } from '../src/settings.mjs';

let mock: MockServer;
beforeAll(async () => {
  mock = await startMockServer();
});
afterAll(() => mock.close());
beforeEach(() => mock.reset());

interface Pos {
  url: string;
  cbms: Cbms;
  network: { online: boolean };
  call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }>;
  close(): Promise<void>;
}

async function startPos(storage: CbmsConfig['storage'] = memoryAdapter()): Promise<Pos> {
  const network = { online: true };
  const client = switchableClient(createCbmsClient({ env: 'sandbox', baseUrl: mock.url }), network);
  const cbms = new Cbms({ env: 'sandbox', client, storage, credentials: SPEC_TEST_USER, sync: { mode: 'external' } });
  const app = createApp({ cbms, storage, sellerPan: SPEC_TEST_USER.sellerPan, network });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    cbms,
    network,
    async call(method, path, body) {
      const res = await fetch(url + path, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    async close() {
      await cbms.close();
      await new Promise((r) => server.close(r));
    },
  };
}

const sale = {
  buyer: { name: 'Ram Traders', pan: '987654321' },
  lines: [
    { name: 'Rice 25kg', qty: 2, unitPrice: 250000, tax: 'VAT' },
    { name: 'Vegetables', qty: 1, unitPrice: 30000, tax: 'EXEMPT' },
  ],
  discount: 10000,
};

let pos: Pos;
beforeEach(async () => {
  pos = await startPos();
});
afterEach(() => pos.close());

describe('selling', () => {
  it('serves the POS page', async () => {
    const res = await fetch(pos.url + '/');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Bills go to a mock CBMS, never to the IRD.');
  });

  it('issues a bill, then syncs it to the mock CBMS', async () => {
    const issued = await pos.call('POST', '/api/invoices', sale);
    expect(issued.status).toBe(201);
    expect(issued.body).toMatchObject({ kind: 'BILL', state: 'PENDING', total: '5837.74', vat: '637.74', net: '5200.00' });
    expect(issued.body.number).toMatch(/^INV-\d{2}\/\d{2}-000001$/);
    expect((await pos.call('POST', '/api/invoices', sale)).body.number).toMatch(/-000002$/);
    expect(issued.body.dates).toMatchObject({ bs: expect.stringMatching(/^\d{4}\.\d{2}\.\d{2}$/), ad: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });

    expect((await pos.call('POST', '/api/sync')).body).toMatchObject({ synced: 2 });
    const bill = await pos.call('GET', `/api/bills/${issued.body.id}`);
    expect(bill.body).toMatchObject({ state: 'SYNCED', payload: { invoice_number: issued.body.number, total_sales: 5837.74 } });
    expect(mock.bills.size).toBe(2);
    expect((await pos.call('GET', '/api/bills')).body.map((b: { id: string }) => b.id)[1]).toEqual(issued.body.id);
  });

  it('explains bad input with 400 and the field, and refuses unknown fields', async () => {
    const empty = await pos.call('POST', '/api/invoices', { ...sale, lines: [] });
    expect(empty).toMatchObject({ status: 400, body: { code: 'VALIDATION', issues: [{ path: 'lines' }] } });
    const pan = await pos.call('POST', '/api/invoices', { ...sale, buyer: { name: 'X', pan: '123' } });
    expect(pan).toMatchObject({ status: 400, body: { code: 'INVALID_PAN' } });
    const typo = await pos.call('POST', '/api/invoices', { ...sale, lines: [{ ...sale.lines[0], unit_price: 5 }] });
    expect(typo.status).toBe(400);
    expect((await pos.call('POST', '/api/invoices', '{oops')).body).toMatchObject({ code: 'BAD_JSON' });
    expect((await pos.call('GET', '/api/bills')).body).toEqual([]);
  });

  it('a reused invoice number is a 409', async () => {
    await pos.call('POST', '/api/invoices', { ...sale, invoiceNumber: 'INV-1' });
    expect(await pos.call('POST', '/api/invoices', { ...sale, invoiceNumber: 'INV-1' })).toMatchObject({ status: 409, body: { code: 'DUPLICATE_NUMBER' } });
  });

  it('unknown bills are a 404', async () => {
    expect((await pos.call('GET', '/api/bills/nope')).status).toBe(404);
    expect((await pos.call('POST', '/api/bills/nope/print', {})).status).toBe(404);
  });
});

describe('returns and printing', () => {
  it('returns a whole bill, discount included, and refuses a second whole return', async () => {
    const bill = (await pos.call('POST', '/api/invoices', sale)).body;
    const credit = await pos.call('POST', `/api/bills/${bill.id}/return`, { reason: 'Damaged' });
    expect(credit).toMatchObject({ status: 201, body: { kind: 'RETURN', refNumber: bill.number, total: bill.total } });
    expect(await pos.call('POST', `/api/bills/${bill.id}/return`, { reason: 'Again' })).toMatchObject({
      status: 400,
      body: { code: 'RETURN_EXCEEDS_ORIGINAL' },
    });

    await pos.call('POST', '/api/sync');
    expect(mock.requests.map((r) => r.endpoint)).toEqual(['bill', 'return']);
    expect((await pos.call('GET', `/api/bills/${credit.body.id}`)).body.state).toBe('SYNCED');
  });

  it('returns part of a bill', async () => {
    const bill = (await pos.call('POST', '/api/invoices', { ...sale, discount: 0 })).body;
    const credit = await pos.call('POST', `/api/bills/${bill.id}/return`, {
      reason: 'One bag torn',
      lines: [{ name: 'Rice 25kg', qty: 1, unitPrice: 250000, tax: 'VAT' }],
    });
    expect(credit.body).toMatchObject({ total: '2825.00' });
  });

  it('prints the original once, then marks copies', async () => {
    const bill = (await pos.call('POST', '/api/invoices', sale)).body;
    const first = (await pos.call('POST', `/api/bills/${bill.id}/print`, {})).body;
    expect(first).toMatchObject({ label: null, title: 'TAX INVOICE', sellerPan: '999999999', printCount: 1 });
    expect(first.dates.bs).toBe(bill.dates.bs);
    expect((await pos.call('POST', `/api/bills/${bill.id}/print`, {})).body).toMatchObject({ label: 'Copy of original - 1', printCount: 2 });
    // Line amounts are before VAT and add up to the sub-total; VAT is shown once, below.
    expect(first.lines.map((l: { amount: string }) => l.amount)).toEqual(['4905.66', '294.34']);
    expect(first).toMatchObject({ net: '5200.00', vat: '637.74', total: '5837.74' });
  });
});

describe('when things go wrong', () => {
  it('internet off: bills wait as PENDING, then drain when it is back', async () => {
    expect((await pos.call('POST', '/api/network', { online: false })).body).toEqual({ online: false });
    const a = (await pos.call('POST', '/api/invoices', sale)).body;
    const b = (await pos.call('POST', '/api/invoices', sale)).body;
    expect((await pos.call('POST', '/api/sync')).body).toMatchObject({ offline: true });
    const status = (await pos.call('GET', '/api/status')).body;
    expect(status).toMatchObject({ network: false, health: 'degraded', status: { pending: 2, offline: true } });
    expect(mock.requests).toHaveLength(0);

    await pos.call('POST', '/api/network', { online: true });
    await pos.call('POST', '/api/sync');
    expect(mock.requests.map((r) => r.body.invoice_number)).toEqual([a.number, b.number]);
    expect((await pos.call('GET', '/api/status')).body).toMatchObject({ health: 'ok', network: true });
  });

  it('a rejected bill can be retried from the page', async () => {
    const bill = (await pos.call('POST', '/api/invoices', sale)).body;
    mock.enqueue({ code: 104 });
    await pos.call('POST', '/api/sync');
    expect((await pos.call('GET', `/api/bills/${bill.id}`)).body).toMatchObject({ state: 'REJECTED', lastResponseCode: 104 });
    expect((await pos.call('POST', `/api/bills/${bill.id}/retry`, {})).body).toMatchObject({ state: 'PENDING' });
    await pos.call('POST', '/api/sync');
    expect((await pos.call('GET', `/api/bills/${bill.id}`)).body.state).toBe('SYNCED');
  });

  it('/health is 503 once the IRD rejects the login', async () => {
    expect(await pos.call('GET', '/health')).toMatchObject({ status: 200, body: { health: 'ok' } });
    await pos.call('POST', '/api/invoices', sale);
    mock.setUsers([]);
    await pos.call('POST', '/api/sync');
    expect(await pos.call('GET', '/health')).toMatchObject({ status: 503, body: { health: 'down' } });
  });
});

describe('settings', () => {
  it('refuses an IRD host even with CBMS_ALLOW_REMOTE, unless CBMS_ALLOW_IRD=1 too', () => {
    const login = { CBMS_USER: 'u', CBMS_PASS: 'p', CBMS_PAN: '123456789' };
    expect(() => settingsFromEnv({ CBMS_URL: 'https://cbapi.ird.gov.np.invalid', CBMS_ALLOW_REMOTE: '1', ...login })).toThrow(/CBMS_ALLOW_IRD=1/);
    expect(() => settingsFromEnv({ CBMS_URL: 'https://CBAPI.IRD.GOV.NP.INVALID' })).toThrow(/is an IRD server/);
    const allowed = settingsFromEnv({ CBMS_URL: 'https://cbapi.ird.gov.np.invalid', CBMS_ALLOW_REMOTE: '1', CBMS_ALLOW_IRD: '1', ...login });
    expect(allowed.cbmsUrl).toBe('https://cbapi.ird.gov.np.invalid');
  });

  it('defaults to the mock and its public test login', () => {
    expect(settingsFromEnv({})).toMatchObject({ port: 3000, mockPort: 8080, cbmsUrl: undefined, credentials: MOCK_LOGIN });
  });

  it('refuses a non-local CBMS unless explicitly allowed, and then needs a real login', () => {
    expect(() => settingsFromEnv({ CBMS_URL: 'https://cbms.example.invalid' })).toThrow(/CBMS_ALLOW_REMOTE=1/);
    expect(() => settingsFromEnv({ CBMS_URL: 'https://cbms.example.invalid', CBMS_ALLOW_REMOTE: '1' })).toThrow(/CBMS_USER, CBMS_PASS and CBMS_PAN/);
    const ok = settingsFromEnv({ CBMS_URL: 'https://example.invalid', CBMS_ALLOW_REMOTE: '1', CBMS_USER: 'u', CBMS_PASS: 'p', CBMS_PAN: '123456789' });
    expect(ok.credentials).toEqual({ username: 'u', password: 'p', sellerPan: '123456789' });
    expect(settingsFromEnv({ CBMS_URL: 'http://localhost:9000' }).cbmsUrl).toBe('http://localhost:9000');
    expect(() => settingsFromEnv({ CBMS_URL: 'not a url' })).toThrow(/not a URL/);
  });
});

describe('POS and CLI on one MongoDB', () => {
  let mongod: MongoMemoryServer | undefined;
  let mongoUrl: string;
  beforeAll(async () => {
    mongoUrl = process.env.MONGO_URL ?? (mongod = await MongoMemoryServer.create()).getUri();
  });
  afterAll(async () => {
    await mongod?.stop();
  });

  it('the CLI sees and fixes what the POS stored, through the example config file', async () => {
    const client = await MongoClient.connect(mongoUrl);
    const dbName = `express_pos_test_${process.pid}`;
    const shared = await startPos(mongoAdapter({ db: client.db(dbName) }));
    try {
      const bill = (await shared.call('POST', '/api/invoices', sale)).body;
      mock.enqueue({ code: 104 });
      await shared.call('POST', '/api/sync');

      const out: string[] = [];
      const env = { MONGO_URL: mongoUrl, MONGO_DB: dbName, CBMS_URL: mock.url };
      Object.assign(process.env, env);
      const config = fileURLToPath(new URL('../cbms.config.mjs', import.meta.url));
      const cli = (args: string[]) => run([...args, '--config', config], { out: (l) => out.push(l), err: (l) => out.push(l), env });

      expect(await cli(['list'])).toBe(0);
      expect(out.join('\n')).toContain(`${bill.number}  REJECTED`);
      const retried = await cli(['retry', bill.id, '--actor', 'cli-test']);
      expect(retried, out.join(' / ')).toBe(0);
      expect(await cli(['sync'])).toBe(0);
      expect((await shared.call('GET', `/api/bills/${bill.id}`)).body.state).toBe('SYNCED');
    } finally {
      await shared.close();
      await client.db(dbName).dropDatabase();
      await client.close();
      for (const key of ['MONGO_URL', 'MONGO_DB', 'CBMS_URL']) delete process.env[key];
    }
  });
});
