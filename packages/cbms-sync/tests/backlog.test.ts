import { createCbmsClient } from '@cbms-local/cbms-client';
import { startMockServer, type MockServer } from '@cbms-local/cbms-mock-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { BacklogReason } from '../src/events.js';
import type { TenantStatus } from '../src/types.js';
import { harness, invoice, switchableClient, waitFor } from './helpers.js';

// A send with no response is not an attempt, so an offline bill never reaches FAILED.
// The age check on `backlog` is what tells someone it is stuck.

const MIN = 60_000;
let server: MockServer;
beforeAll(async () => {
  server = await startMockServer();
});
afterAll(() => server.close());
beforeEach(() => server.reset());

function offlineHarness(sync: Record<string, unknown> = {}, mode: 'external' | 'inline' = 'external') {
  const net = { online: false };
  const real = createCbmsClient({ env: 'sandbox', baseUrl: server.url });
  const h = harness(server, { client: switchableClient(real, net), sync: { mode, ...sync } });
  const fired: { status: TenantStatus; reasons: BacklogReason[] }[] = [];
  h.cbms.on('backlog', (_tenant, status, reasons) => fired.push({ status, reasons }));
  return { ...h, net, fired };
}

describe('backlog by age', () => {
  it('fires for one bill stuck offline longer than 30 minutes, though the count is tiny', async () => {
    const h = offlineHarness();
    const issuedAt = h.now();
    await h.cbms.issueInvoice(invoice('INV-1', issuedAt));
    await h.cbms.syncOnce();
    h.advance(30 * MIN);
    await h.cbms.syncOnce();
    expect(h.fired).toEqual([]); // exactly 30 minutes is not yet "older than"

    h.advance(1);
    await h.cbms.syncOnce();
    expect(h.fired).toHaveLength(1);
    expect(h.fired[0]!.reasons).toEqual(['age']);
    expect(h.fired[0]!.status).toMatchObject({ unsynced: 1, pending: 1, offline: true, oldestUnsyncedAt: issuedAt });
    expect(await h.cbms.get(h.storage.all()[0]!.id)).toMatchObject({ state: 'PENDING', attempts: 0 });
  });

  it('uses the configured age', async () => {
    const h = offlineHarness({ backlogAgeMs: 10 * MIN });
    await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    h.advance(10 * MIN + 1);
    await h.cbms.syncOnce();
    expect(h.fired.map((f) => f.reasons)).toEqual([['age']]);
  });

  it('reminds every backlogAgeMs while stuck, stops once drained, and fires again for a new stall', async () => {
    const h = offlineHarness({ backlogAgeMs: 10 * MIN });
    await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    h.advance(11 * MIN);
    await h.cbms.syncOnce();
    h.advance(5 * MIN);
    await h.cbms.syncOnce();
    expect(h.fired).toHaveLength(1);
    h.advance(5 * MIN);
    await h.cbms.syncOnce();
    expect(h.fired).toHaveLength(2);

    h.net.online = true;
    await h.cbms.syncOnce();
    expect(await h.cbms.status()).toMatchObject({ synced: 1, unsynced: 0 });
    h.net.online = false;
    await h.cbms.issueInvoice(invoice('INV-2', h.now()));
    h.advance(11 * MIN);
    await h.cbms.syncOnce();
    expect(h.fired).toHaveLength(3);
  });

  it('reports both reasons when both hold', async () => {
    const h = offlineHarness({ backlogThreshold: 1 });
    await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    await h.cbms.issueInvoice(invoice('INV-2', h.now()));
    h.advance(31 * MIN);
    await h.cbms.syncOnce();
    expect(h.fired.map((f) => f.reasons)).toEqual([['age', 'count']]);
  });

  it('a bill retrying on IRD errors counts too', async () => {
    const h = harness(server, { sync: { backoffMs: [60 * MIN] } });
    const fired: BacklogReason[][] = [];
    h.cbms.on('backlog', (_t, _s, reasons) => fired.push(reasons));
    await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    server.enqueue({ code: 103 });
    await h.cbms.syncOnce();
    h.advance(31 * MIN);
    await h.cbms.syncOnce();
    expect(fired).toEqual([['age']]);
    expect(await h.cbms.status()).toMatchObject({ retrying: 1 });
  });

  it('inline mode keeps a worker running, so a bill that could not be sent at issue still raises it', async () => {
    const h = offlineHarness({ intervalMs: 5 }, 'inline');
    const bill = await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    expect(bill.state).toBe('PENDING');
    h.advance(31 * MIN);
    await waitFor(() => h.fired.length > 0);
    expect(h.fired[0]!.reasons).toEqual(['age']);

    h.net.online = true;
    await waitFor(() => server.bills.size === 1);
    await h.cbms.close();
  });
});
