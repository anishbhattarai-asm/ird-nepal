import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-expect-error plain JS example modules
import { CHANNEL, createRequestHandler } from '../src/ipc.mjs';
// @ts-expect-error plain JS example modules
import { startPos } from '../src/pos.mjs';

// The Electron-free part of the app: everything except windows. Needs node:sqlite like the app.
const nodeSqlite = await import('node:sqlite').catch(() => undefined);

type Result = { status: number; body: any };
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const newDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'cbms-electron-test-'));
  dirs.push(d);
  return d;
};

describe('IPC requests from the renderer', () => {
  const service = { handle: async (method: string, path: string, body: unknown) => ({ status: 200, body: { method, path, body } }) };
  const handle = createRequestHandler(service) as (event: unknown, request: unknown) => Promise<Result>;

  it('uses one named channel', () => {
    expect(CHANNEL).toBe('pos:request');
  });

  it('passes good requests through', async () => {
    expect(await handle({}, { method: 'GET', path: '/api/status', body: null })).toEqual({ status: 200, body: { method: 'GET', path: '/api/status', body: {} } });
  });

  it('refuses anything else from the page', async () => {
    const refused = async (request: unknown) => (await handle({}, request)).status;
    expect(await refused(null)).toBe(400);
    expect(await refused('GET /api/status')).toBe(400);
    expect(await refused({ method: 'DELETE', path: '/api/bills' })).toBe(400);
    expect(await refused({ method: 'GET', path: '/etc/passwd' })).toBe(400);
    expect(await refused({ method: 'GET', path: '/api/../secret' })).toBe(400);
    expect(await refused({ method: 'GET', path: `/api/${'x'.repeat(300)}` })).toBe(400);
    expect(await refused({ method: 'POST', path: '/api/invoices', body: [1, 2] })).toBe(400);
    expect(await refused({ method: 'POST', path: '/api/invoices', body: { note: 'x'.repeat(200_000) } })).toBe(400);
  });
});

describe.runIf(nodeSqlite)('the offline POS on a SQLite file', () => {
  const sale = { buyer: { name: 'राम ट्रेडर्स', pan: '987654321' }, lines: [{ name: 'Rice 25kg', qty: 2, unitPrice: 250000, tax: 'VAT' }] };

  it('issues through the IPC handler, syncs to the mock, and keeps everything across a restart', async () => {
    const dataDir = newDir();
    const first = await startPos({ dataDir, env: {} });
    const call = (method: string, path: string, body: unknown = null) => createRequestHandler(first.service)({}, { method, path, body }) as Promise<Result>;
    expect(first.info.cbms).toMatch(/^mock at http:\/\/127\.0\.0\.1:\d+ \(nothing goes to the IRD\)$/);

    const issued = await call('POST', '/api/invoices', sale);
    expect(issued).toMatchObject({ status: 201, body: { state: 'PENDING', total: '5650.00', buyer: { name: 'राम ट्रेडर्स' } } });
    expect(issued.body.number).toMatch(/^INV-\d{2}\/\d{2}-000001$/);
    await first.cbms.syncOnce();
    expect((await call('GET', `/api/bills/${issued.body.id}`)).body.state).toBe('SYNCED');
    await first.close();

    // A restart (or a power cut) loses nothing, and numbering carries on.
    const second = await startPos({ dataDir, env: {} });
    const again = (method: string, path: string, body: unknown = null) => createRequestHandler(second.service)({}, { method, path, body }) as Promise<Result>;
    expect((await again('GET', `/api/bills/${issued.body.id}`)).body).toMatchObject({ state: 'SYNCED', number: issued.body.number });
    expect((await again('POST', '/api/invoices', sale)).body.number).toMatch(/-000002$/);
    await second.close();
  });

  it('works offline: bills wait in the file, then drain when the network is back', async () => {
    const pos = await startPos({ dataDir: newDir(), env: {} });
    const call = (method: string, path: string, body: unknown = null) => createRequestHandler(pos.service)({}, { method, path, body }) as Promise<Result>;
    await call('POST', '/api/network', { online: false });
    await call('POST', '/api/invoices', sale);
    await call('POST', '/api/invoices', sale);
    await pos.cbms.syncOnce();
    expect((await call('GET', '/api/status')).body).toMatchObject({ network: false, status: { pending: 2, offline: true } });
    await call('POST', '/api/network', { online: true });
    await pos.cbms.syncOnce();
    expect((await call('GET', '/api/status')).body).toMatchObject({ health: 'ok', status: { synced: 2 } });
    await pos.close();
  });

  it('refuses an IRD CBMS_URL like the Express example', async () => {
    await expect(startPos({ dataDir: newDir(), env: { CBMS_URL: 'https://cbapi.ird.gov.np.invalid' } })).rejects.toThrow(/CBMS_ALLOW_IRD=1/);
  });
});
