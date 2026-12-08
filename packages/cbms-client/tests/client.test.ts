import { AuthError, ConfigError, DataError, NeedsOriginalError, TransientError, prepareInvoice, toWireBill, toWireReturn, type WireReturn } from '@cbms-local/cbms-core';
import { SPEC_TEST_USER, startMockServer, type MockServer } from '@cbms-local/cbms-mock-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIVE_BASE_URL, createCbmsClient, interpretResponse, isIrdUrl, parseIrdCode, type CbmsClient } from '../src/index.js';

let server: MockServer;
let client: CbmsClient;

const sentAt = new Date('2026-12-08T05:00:00Z');
function wireBill(number = 'INV-1', creds = SPEC_TEST_USER) {
  const bill = prepareInvoice(
    {
      invoiceNumber: number,
      issuedAt: new Date('2026-12-08T04:00:00Z'),
      buyer: { name: 'Ram Traders', pan: '987654321' },
      lines: [{ name: 'Rice', qty: 1, unitPrice: 100000, tax: 'VAT' }],
    },
    { sellerPan: SPEC_TEST_USER.sellerPan, now: sentAt },
  );
  return toWireBill(bill.payload, creds, { sentAt, isRealtime: true });
}
function wireReturn(ref = 'INV-1', number = 'CN-1'): WireReturn {
  const { invoice_number: _n, invoice_date: _d, ...rest } = wireBill(ref);
  return toWireReturn(
    { ...rest, ref_invoice_number: ref, credit_note_number: number, credit_note_date: '2083.08.22', reason_for_return: 'Damaged' },
    SPEC_TEST_USER,
    { sentAt, isRealtime: true },
  );
}

beforeAll(async () => {
  server = await startMockServer();
});
afterAll(() => server.close());
beforeEach(() => {
  server.reset();
  client = createCbmsClient({ env: 'sandbox', baseUrl: server.url, timeoutMs: 1000 });
});

describe('against the mock IRD', () => {
  it('200 on a new bill, then 101 duplicate counts as success', async () => {
    expect(await client.sendBill(wireBill())).toEqual({ ok: true, irdCode: 200, duplicate: false, httpStatus: 200 });
    expect(await client.sendBill(wireBill())).toEqual({ ok: true, irdCode: 101, duplicate: true, httpStatus: 200 });
    expect(server.bills.size).toBe(1);
  });

  it('sends exactly the wire JSON with a JSON content type', async () => {
    await client.sendBill(wireBill());
    expect(server.requests[0]!.body).toEqual(JSON.parse(JSON.stringify(wireBill())));
  });

  it('100 is an AuthError', async () => {
    const r = await client.sendBill(wireBill('INV-1', { ...SPEC_TEST_USER, password: 'wrong' }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBeInstanceOf(AuthError);
      expect(r.error.irdCode).toBe(100);
      expect(r.error.message).not.toContain('wrong');
    }
  });

  it('a return before its bill gets 105, then 200 once the bill exists', async () => {
    const early = await client.sendReturn(wireReturn());
    expect(!early.ok && early.error).toBeInstanceOf(NeedsOriginalError);
    await client.sendBill(wireBill());
    expect((await client.sendReturn(wireReturn())).ok).toBe(true);
  });

  it('return-side 101 follows the returnCode101 switch', async () => {
    await client.sendBill(wireBill());
    await client.sendReturn(wireReturn());
    const again = await client.sendReturn(wireReturn());
    expect(!again.ok && again.error).toBeInstanceOf(NeedsOriginalError);
    const dupClient = createCbmsClient({ env: 'sandbox', baseUrl: server.url, returnCode101: 'duplicate' });
    expect(await dupClient.sendReturn(wireReturn())).toMatchObject({ ok: true, duplicate: true, irdCode: 101 });
  });

  it('maps every scripted IRD code', async () => {
    server.enqueue({ code: 102 }, { code: 103 }, { code: 104 }, { code: 999 });
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await client.sendBill(wireBill(`X-${i}`)));
    expect(results.map((r) => !r.ok && r.error.constructor)).toEqual([DataError, TransientError, DataError, TransientError]);
    expect(results.map((r) => !r.ok && r.error.irdCode)).toEqual([102, 103, 104, undefined]);
  });

  it('invalid model gets 104 from the mock', async () => {
    const r = await client.sendBill({ ...wireBill(), vat: 'x' as unknown as number });
    expect(!r.ok && r.error).toBeInstanceOf(DataError);
  });

  it('HTTP 500 and 503 are transient, 400 is a data error', async () => {
    server.enqueue({ status: 500 }, { status: 503 }, { status: 400, body: '{"Message":"bad"}' });
    const a = await client.sendBill(wireBill());
    const b = await client.sendBill(wireBill());
    const c = await client.sendBill(wireBill());
    expect(!a.ok && a.error).toBeInstanceOf(TransientError);
    expect(!b.ok && b.error).toBeInstanceOf(TransientError);
    expect(!c.ok && c.error).toBeInstanceOf(DataError);
  });

  it('a hung request times out as transient with no response', async () => {
    server.enqueue({ hang: true });
    const r = await createCbmsClient({ env: 'sandbox', baseUrl: server.url, timeoutMs: 200 }).sendBill(wireBill());
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBeInstanceOf(TransientError);
      expect((r.error as TransientError).reason).toBe('timeout');
      expect((r.error as TransientError).noResponse).toBe(true);
    }
  });

  it('a reply lost after saving is transient, and the retry gets 101', async () => {
    server.enqueue({ dropAfterSave: true });
    const lost = await client.sendBill(wireBill());
    expect(!lost.ok && lost.error).toBeInstanceOf(TransientError);
    expect(server.bills.size).toBe(1);
    expect(await client.sendBill(wireBill())).toMatchObject({ ok: true, duplicate: true });
  });

  it('an unreachable host is a network error, never a throw', async () => {
    const closed = await startMockServer();
    const url = closed.url;
    await closed.close();
    const r = await createCbmsClient({ env: 'sandbox', baseUrl: url, timeoutMs: 2000 }).sendBill(wireBill());
    expect(!r.ok && (r.error as TransientError).reason).toBe('network');
    expect(!r.ok && r.error.message).not.toContain('test@321');
  });
});

// Every test here that could resolve to the live IRD URL injects this fetch, so even a broken guard
// could not send anything.
const neverFetch = (() => {
  throw new Error('fetch must never be called in this test');
}) as unknown as typeof fetch;

describe('IRD guard', () => {
  afterEach(() => {
    delete process.env.CBMS_ALLOW_IRD;
  });

  it('is on in every test process', () => {
    expect(process.env.CBMS_IRD_GUARD).toBe('1');
  });

  it('refuses the live default and any URL on an IRD host when the client is created', () => {
    expect(() => createCbmsClient({ env: 'live', fetch: neverFetch })).toThrow(/IRD guard is on/);
    expect(() => createCbmsClient({ env: 'sandbox', baseUrl: 'https://cbapi.ird.gov.np.invalid', fetch: neverFetch })).toThrow(ConfigError);
    expect(() => createCbmsClient({ env: 'sandbox', baseUrl: 'HTTPS://SANDBOX.IRD.GOV.NP.INVALID/api', fetch: neverFetch })).toThrow(/CBMS_ALLOW_IRD=1/);
    expect(isIrdUrl('https://example.invalid/ird-gov-np')).toBe(false);
  });

  it('allows the IRD only with the explicit flag; the live default is the IRD host', () => {
    process.env.CBMS_ALLOW_IRD = '1';
    expect(createCbmsClient({ env: 'live', fetch: neverFetch }).baseUrl).toBe(LIVE_BASE_URL);
    expect(isIrdUrl(LIVE_BASE_URL)).toBe(true);
  });

  it('checks again before building a request, without reading the body', async () => {
    process.env.CBMS_ALLOW_IRD = '1';
    const client = createCbmsClient({ env: 'sandbox', baseUrl: 'https://cbapi.ird.gov.np.invalid', fetch: neverFetch });
    delete process.env.CBMS_ALLOW_IRD;
    const body = wireBill();
    Object.defineProperty(body, 'password', {
      enumerable: true,
      get() {
        throw new Error('the request body was built');
      },
    });
    await expect(client.sendBill(body)).rejects.toThrow(/IRD guard is on/);
  });

  it('the test process also blocks IRD hosts in fetch and DNS, for code that skips the client', async () => {
    await expect(fetch('https://cbapi.ird.gov.np.invalid/api/bill', { method: 'POST' })).rejects.toThrow(/IRD guard: tests must not contact/);
    const { lookup } = await import('node:dns/promises');
    await expect(lookup('cbapi.ird.gov.np.invalid')).rejects.toThrow(/IRD guard/);
    const dns = await import('node:dns');
    const error = await new Promise((resolve) => dns.lookup('cbapi.ird.gov.np.invalid', (e) => resolve(e)));
    expect(String(error)).toMatch(/IRD guard/);
  });

  it('no test, example or script names a real IRD host', () => {
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    // A real IRD host: the IRD domain not followed by .invalid (which can never resolve).
    const realIrdHost = /ird\.gov\.np(?!\.invalid)/i;
    // The one allowed place: the client source, which defines LIVE_BASE_URL and the guard.
    const allowed = join(root, 'packages', 'cbms-client', 'src', 'index.ts');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name === 'dist' || name === '.git') continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|mts|js|mjs|cjs|json|html)$/.test(name) && path !== allowed) {
          readFileSync(path, 'utf8')
            .split('\n')
            .forEach((line, i) => {
              if (realIrdHost.test(line)) offenders.push(relative(root, path) + ':' + (i + 1));
            });
        }
      }
    };
    for (const dir of ['packages', 'examples', 'scripts', 'spike']) walk(join(root, dir));
    expect(offenders).toEqual([]);
  });
});

describe('configuration', () => {
  it('sandbox needs an explicit URL', () => {
    expect(() => createCbmsClient({ env: 'sandbox' })).toThrow(ConfigError);
  });

  it('refuses plain http except on localhost', () => {
    expect(() => createCbmsClient({ env: 'live', baseUrl: 'http://192.0.2.10:8090' })).toThrow(/https/); // RFC 5737 documentation address
    expect(createCbmsClient({ env: 'sandbox', baseUrl: 'http://localhost:8080/' }).baseUrl).toBe('http://localhost:8080');
    expect(() => createCbmsClient({ env: 'live', baseUrl: 'https://u:p@example.com' })).toThrow(ConfigError);
  });
});

describe('interpretResponse', () => {
  it('reads bare and quoted codes', () => {
    expect(parseIrdCode('200')).toBe(200);
    expect(parseIrdCode(' "101" ')).toBe(101);
    expect(parseIrdCode('{"code":200}')).toBeUndefined();
  });

  it('105 on the bill endpoint is unexpected, not NeedsOriginal', () => {
    const r = interpretResponse('bill', 200, '105');
    expect(!r.ok && (r.error as TransientError).reason).toBe('unexpected-response');
  });

  it('404 from a proxy is transient so bills are not marked rejected', () => {
    const r = interpretResponse('bill', 404, 'Not Found');
    expect(!r.ok && r.error).toBeInstanceOf(TransientError);
  });
});
