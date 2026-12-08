import { AuthError, ConfigError, DataError, NeedsOriginalError, TransientError, prepareInvoice, toWireBill, toWireReturn, type WireReturn } from '@cbms-local/cbms-core';
import { SPEC_TEST_USER, startMockServer, type MockServer } from '@cbms-local/cbms-mock-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createCbmsClient, interpretResponse, parseIrdCode, type CbmsClient } from '../src/index.js';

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

describe('configuration', () => {
  it('live defaults to the spec host', () => {
    expect(createCbmsClient({ env: 'live' }).baseUrl).toBe('https://cbapi.ird.gov.np');
  });

  it('sandbox needs an explicit URL', () => {
    expect(() => createCbmsClient({ env: 'sandbox' })).toThrow(ConfigError);
  });

  it('refuses plain http except on localhost', () => {
    expect(() => createCbmsClient({ env: 'live', baseUrl: 'http://202.166.207.75:8090' })).toThrow(/https/);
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
