import { ValidationError } from '@cbms-local/cbms-core';
import { SPEC_TEST_USER, startMockServer, type MockServer } from '@cbms-local/cbms-mock-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { defaultNumberFormat } from '../src/cbms.js';
import { collect, creditNote, harness, invoice } from './helpers.js';

let server: MockServer;
beforeAll(async () => {
  server = await startMockServer();
});
afterAll(() => server.close());
beforeEach(() => server.reset());

const noNumber = (at: Date, extra: Record<string, unknown> = {}) => {
  const { invoiceNumber: _drop, ...rest } = invoice('x', at, extra);
  return rest;
};

describe('numbering', () => {
  it('numbering.next counts per tenant, series and fiscal year', async () => {
    const h = harness(server);
    expect(await h.cbms.numbering.next('default', 'INV')).toBe('INV-83/84-000001');
    expect(await h.cbms.numbering.next('default', 'INV')).toBe('INV-83/84-000002');
    expect(await h.cbms.numbering.next('default', 'CN')).toBe('CN-83/84-000001');
    expect(await h.cbms.numbering.next('shop2', 'INV')).toBe('INV-83/84-000001');
    expect(await h.cbms.numbering.next('default', 'INV', new Date('2026-07-10T04:00:00Z'))).toBe('INV-82/83-000001');
    await expect(h.cbms.numbering.next('default', 'IN V')).rejects.toThrow(ValidationError);
  });

  it('issueInvoice with a series numbers the bill, and a rejected bill takes no number', async () => {
    const h = harness(server);
    await expect(h.cbms.issueInvoice({ ...noNumber(h.now()), lines: [] }, { series: 'INV' })).rejects.toThrow(ValidationError);
    const first = await h.cbms.issueInvoice(noNumber(h.now()), { series: 'INV' });
    const second = await h.cbms.issueInvoice(noNumber(h.now()), { series: 'INV' });
    expect([first.number, second.number]).toEqual(['INV-83/84-000001', 'INV-83/84-000002']);
    expect(first.payload).toMatchObject({ invoice_number: 'INV-83/84-000001' });
    // A bill dated in the previous fiscal year takes that year's series.
    const old = await h.cbms.issueInvoice(noNumber(new Date('2026-07-10T04:00:00Z')), { series: 'INV' });
    expect(old).toMatchObject({ number: 'INV-82/83-000001', fiscalYear: '2082.083' });
  });

  it('refuses a number and a series together', async () => {
    const h = harness(server);
    await expect(h.cbms.issueInvoice(invoice('INV-9', h.now()), { series: 'INV' })).rejects.toThrow(/either invoiceNumber or a numbering series/);
  });

  it('parallel counters get every number once, with no gaps', async () => {
    const h = harness(server);
    const bills = await Promise.all(Array.from({ length: 12 }, () => h.cbms.issueInvoice(noNumber(h.now()), { series: 'INV' })));
    expect(bills.map((b) => b.number).sort()).toEqual(Array.from({ length: 12 }, (_, i) => `INV-83/84-${String(i + 1).padStart(6, '0')}`));
  });

  it('credit notes take their own series, after validation', async () => {
    const h = harness(server);
    const bill = await h.cbms.issueInvoice(noNumber(h.now()), { series: 'INV' });
    const { creditNoteNumber: _drop, ...note } = creditNote('x', bill.number, h.now(), 1);
    await expect(h.cbms.issueCreditNote({ ...note, lines: [{ name: 'Rice 25kg', qty: 99, unitPrice: 250000, tax: 'VAT' }] }, { series: 'CN' })).rejects.toThrow(
      /more than what is left/,
    );
    const cn = await h.cbms.issueCreditNote(note, { series: 'CN' });
    expect(cn).toMatchObject({ number: 'CN-83/84-000001', payload: { credit_note_number: 'CN-83/84-000001' } });
  });

  it('takes a custom format', async () => {
    const h = harness(server, { numbering: { format: ({ series, fiscalYear, sequence }) => `${fiscalYear}/${series}/${sequence}` } });
    expect((await h.cbms.issueInvoice(noNumber(h.now()), { series: 'B' })).number).toBe('2083.084/B/1');
    expect(defaultNumberFormat({ series: 'X', fiscalYear: '2099.100', sequence: 7 })).toBe('X-99/00-000007');
  });
});

describe('credential changes', () => {
  it('a changed password is audited (field names only) and announced', async () => {
    let password = 'test@321';
    const h = harness(server, { credentials: () => ({ ...SPEC_TEST_USER, password }) });
    const events: string[] = [];
    h.cbms.on('credentialsChanged', (t, source) => events.push(`${t}:${source}`));
    await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    password = 'new-secret-9';
    await h.cbms.issueInvoice(invoice('INV-2', h.now()));
    expect(events).toEqual(['default:detected']);
    const audit = (await collect(h.cbms.auditLog())).filter((a) => a.action === 'credentials-changed');
    expect(audit).toEqual([expect.objectContaining({ detail: { source: 'detected', fields: 'password' } })]);
    expect(JSON.stringify(await collect(h.cbms.auditLog()))).not.toContain('new-secret-9');
  });

  it('a tenant paused for a wrong password resumes by itself once the password changes', async () => {
    let password = 'old-password';
    server.setUsers([{ ...SPEC_TEST_USER, password: 'fixed-password' }]);
    const h = harness(server, { credentials: () => ({ ...SPEC_TEST_USER, password }), sync: { credentialsCheckMs: 60_000, concurrencyPerTenant: 1 } });
    await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    await h.cbms.issueInvoice(invoice('INV-2', h.now()));
    await h.cbms.syncOnce();
    expect(await h.cbms.status()).toMatchObject({ pausedAuth: 1, pending: 1 });
    const tries = server.requests.length;

    h.advance(60_000);
    await h.cbms.syncOnce(); // checks the credentials: unchanged, stays paused, sends nothing
    expect(server.requests.length).toBe(tries);

    password = 'fixed-password';
    await h.cbms.syncOnce(); // checked too recently: waits for the next check
    expect(server.requests.length).toBe(tries);
    h.advance(60_000);
    await h.cbms.syncOnce();
    expect(await h.cbms.status()).toMatchObject({ synced: 2, pausedAuth: 0 });
    const actions = (await collect(h.cbms.auditLog())).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['auth-failed', 'credentials-changed', 'resume']));
  });

  it('credentialsChanged() audits who changed them and resumes the tenant', async () => {
    const h = harness(server);
    await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    server.setUsers([]);
    await h.cbms.syncOnce();
    server.setUsers([SPEC_TEST_USER]);
    expect(await h.cbms.credentialsChanged('default', 'owner')).toBe(1);
    const entry = (await collect(h.cbms.auditLog())).find((a) => a.action === 'credentials-changed');
    expect(entry).toMatchObject({ actor: 'owner', detail: { source: 'host' } });
    await h.cbms.syncOnce();
    expect(await h.cbms.status()).toMatchObject({ synced: 1 });
  });
});
