import { fileURLToPath } from 'node:url';
import { memoryAdapter, type MemoryStorage } from '@cbms-local/cbms-adapters/memory';
import { SPEC_TEST_USER, startMockServer, type MockServer } from '@cbms-local/cbms-mock-server';
import { Cbms, type CbmsConfig } from '@cbms-local/cbms-sync';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { run, type CliIo } from '../src/index.js';

let server: MockServer;
let deadUrl: string;
beforeAll(async () => {
  server = await startMockServer();
  const dead = await startMockServer();
  deadUrl = dead.url;
  await dead.close();
});
afterAll(() => server.close());
beforeEach(() => server.reset());

interface Ran {
  code: number;
  out: string;
  err: string;
}

/** Runs the CLI with an injected config (shared storage) and captured output. */
async function cli(argv: string[], options: { config?: CbmsConfig; env?: Record<string, string> } = {}): Promise<Ran> {
  const out: string[] = [];
  const err: string[] = [];
  const io: Partial<CliIo> = {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    env: options.env ?? {},
    cwd: fileURLToPath(new URL('./fixtures/', import.meta.url)).replace(/fixtures[\\/]$/, ''),
    loadConfig: async () => {
      if (!options.config) throw new Error('no config in this test');
      return { config: options.config };
    },
  };
  const argvWithConfig = options.config ? ['--config', 'injected.mjs', ...argv] : argv;
  const code = await run(argvWithConfig, io);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function shop(baseUrl = server.url): { config: CbmsConfig; storage: MemoryStorage; app: Cbms } {
  const storage = memoryAdapter();
  const config: CbmsConfig = { env: 'sandbox', baseUrl, storage, credentials: SPEC_TEST_USER, sync: { mode: 'external' } };
  return { config, storage, app: new Cbms(config) };
}

const invoice = (n: string) => ({
  invoiceNumber: n,
  issuedAt: new Date(),
  buyer: { name: 'Ram Traders', pan: '987654321' },
  lines: [{ name: 'Rice 25kg', qty: 1, unitPrice: 250000, tax: 'VAT' }],
});

describe('usage', () => {
  it('help exits 0; no command, unknown commands and unknown flags exit 2', async () => {
    expect(await cli(['help'])).toMatchObject({ code: 0, out: expect.stringContaining('Usage: cbms') });
    expect((await cli([])).code).toBe(2);
    expect(await cli(['frobnicate'])).toMatchObject({ code: 2, err: expect.stringContaining('Unknown command') });
    expect(await cli(['status', '--bogus'])).toMatchObject({ code: 2, err: expect.stringContaining('bogus') });
  });

  it('commands that need storage say how to give the config', async () => {
    expect(await cli(['status'])).toMatchObject({ code: 2, err: expect.stringContaining('--config') });
  });
});

describe('calendar', () => {
  it('works without a config', async () => {
    const r = await cli(['calendar', '--json']);
    expect(JSON.parse(r.out)).toMatchObject({ lastSupportedBs: '2083-12-30', lastSupportedAd: '2027-04-13' });
    expect((await cli(['calendar'])).out).toContain('supported until 2083-12-30 (2027-04-13 AD)');
  });

  it('uses the config calendar when there is one', async () => {
    const { config } = shop();
    const extended = { ...config, calendar: { extraYears: { 2084: [31, 31, 32, 31, 31, 30, 30, 30, 29, 30, 30, 30] } } };
    expect((await cli(['calendar'], { config: extended })).out).toContain('until 2084-12-30');
  });
});

describe('status, list, show, sync, retry, resume', () => {
  it('status shows counts and health; --json omits the per-process offline flag', async () => {
    const { config, app } = shop();
    await app.issueInvoice(invoice('INV-1'));
    const human = await cli(['status'], { config });
    expect(human.code).toBe(0);
    expect(human.out).toContain('Tenant default: ok');
    expect(human.out).toContain('pending 1');
    const json = JSON.parse((await cli(['status', '--json'], { config })).out);
    expect(json).toMatchObject({ pending: 1, health: 'ok', calendar: { lastSupportedBs: '2083-12-30' } });
    expect(json).not.toHaveProperty('offline');
  });

  it('sync sends due bills; exits 1 when CBMS does not answer', async () => {
    const { config, app } = shop();
    await app.issueInvoice(invoice('INV-1'));
    expect(await cli(['sync'], { config })).toMatchObject({ code: 0, out: expect.stringContaining('Sent 1: synced 1') });
    expect(server.bills.size).toBe(1);

    const down = shop(deadUrl);
    await down.app.issueInvoice(invoice('INV-2'));
    expect(await cli(['sync'], { config: down.config })).toMatchObject({ code: 1, out: expect.stringContaining('did not answer') });
  });

  it('list finds rejected bills, show explains one, retry and --all queue them again', async () => {
    const { config, app } = shop();
    const a = await app.issueInvoice(invoice('INV-1'));
    await app.issueInvoice(invoice('INV-2'));
    server.enqueue({ code: 104 });
    await app.syncOnce();

    const list = await cli(['list'], { config });
    expect(list.out).toMatch(new RegExp(`${a.id} +bill +INV-1 +REJECTED +attempts 1 +CBMS says the model is invalid`));
    expect((await cli(['list', '--state', 'synced'], { config })).out).toContain('INV-2');
    expect((await cli(['list', '--state', 'LOST'], { config })).code).toBe(2);

    const show = await cli(['show', a.id], { config });
    expect(show.out).toContain('Invoice INV-1');
    expect(show.out).toContain('state REJECTED, attempts 1, last IRD code 104');
    expect(show.out).toMatch(/Z {2}issue .*\n.*Z {2}reject /);
    expect((await cli(['show', 'nope'], { config })).code).toBe(1);

    expect(await cli(['retry', a.id, '--actor', 'owner'], { config })).toMatchObject({ code: 0, out: expect.stringContaining('INV-1 is PENDING again') });
    await cli(['sync'], { config });
    expect((await app.get(a.id))!.state).toBe('SYNCED');
    expect(await cli(['retry', a.id], { config })).toMatchObject({ code: 1, err: expect.stringContaining('Only FAILED or REJECTED') });
  });

  it('retry --all takes every FAILED bill', async () => {
    const { config, app } = shop();
    const failing = { ...config, sync: { mode: 'external' as const, maxAttempts: 1 } };
    const shopApp = new Cbms(failing);
    await shopApp.issueInvoice(invoice('INV-1'));
    await shopApp.issueInvoice(invoice('INV-2'));
    server.enqueue({ code: 103 }, { code: 103 });
    await shopApp.syncOnce();
    expect((await app.status()).failed).toBe(2);
    expect(await cli(['retry', '--all'], { config })).toMatchObject({ code: 0, out: expect.stringMatching(/INV-1.*\n.*INV-2/) });
    expect((await app.status()).pending).toBe(2);
  });

  it('resume un-pauses a tenant after the password is fixed', async () => {
    const { config, app } = shop();
    await app.issueInvoice(invoice('INV-1'));
    server.setUsers([{ ...SPEC_TEST_USER, password: 'changed' }]);
    await app.syncOnce();
    const status = await cli(['status'], { config });
    expect(status).toMatchObject({ code: 1, out: expect.stringContaining('Tenant default: down') });
    expect(status.out).toContain('cbms resume');
    server.setUsers([SPEC_TEST_USER]);
    expect(await cli(['resume', '--actor', 'owner'], { config })).toMatchObject({ code: 0, out: expect.stringContaining('1 bill(s) back to PENDING') });
    await cli(['sync'], { config });
    expect((await app.status()).synced).toBe(1);
  });
});

describe('test-login', () => {
  const env = { CBMS_USER: 'Test_CBMS', CBMS_PASS: 'test@321', CBMS_PAN: '999999999' };

  it('reports OK when CBMS refuses the probe for the missing invoice, and stores nothing', async () => {
    const r = await cli(['test-login', '--url', server.url], { env });
    expect(r).toMatchObject({ code: 0, out: expect.stringContaining('Login OK for Test_CBMS (PAN 999999999)') });
    expect(r.out).toContain('code 105');
    expect(server.returns.size).toBe(0);
    expect(server.requests[0]!.body).toMatchObject({ reason_for_return: 'Login test: not a real return', total_sales: 0 });
  });

  it('reports a rejected login, and never prints the password', async () => {
    const r = await cli(['test-login', '--url', server.url, '--json'], { env: { ...env, CBMS_PASS: 'Wr0ng-Pass!7' } });
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toMatchObject({ ok: false, irdCode: 100, message: expect.stringContaining('REJECTED') });
    expect(r.out + r.err).not.toContain('Wr0ng-Pass!7');
  });

  it('warns loudly if the server saved the probe', async () => {
    server.enqueue({ code: 200 });
    expect((await cli(['test-login', '--url', server.url], { env })).out).toContain('SAVED the probe return');
  });

  it('says so when CBMS cannot be reached', async () => {
    expect(await cli(['test-login', '--url', deadUrl], { env })).toMatchObject({ code: 1, out: expect.stringContaining('Could not reach') });
  });

  it('will not send to a non-local server without --confirm-remote', async () => {
    // .invalid never resolves, so nothing could leave this machine even if the guard broke.
    const r = await cli(['test-login', '--url', 'https://cbms.example.invalid'], { env });
    expect(r).toMatchObject({ code: 2, err: expect.stringContaining('--confirm-remote') });
    expect(server.requests).toHaveLength(0);
  });

  it('needs every credential, and takes the password only from config or $CBMS_PASS', async () => {
    expect(await cli(['test-login', '--url', server.url], { env: { CBMS_USER: 'Test_CBMS', CBMS_PAN: '999999999' } })).toMatchObject({
      code: 2,
      err: expect.stringContaining('Missing password'),
    });
    expect((await cli(['test-login', '--url', server.url, '--pass', 'x'], { env })).code).toBe(2);
  });

  it('can take everything from the config', async () => {
    const { config } = shop();
    expect((await cli(['test-login'], { config })).out).toContain('Login OK');
  });
});

describe('config modules', () => {
  it('loads a real config file, calls its close(), and exits cleanly', async () => {
    const out: string[] = [];
    process.env.FIXTURE_CBMS_URL = server.url;
    const before = (globalThis as { __fixtureClosed?: number }).__fixtureClosed ?? 0;
    const code = await run(['status', '--config', 'fixtures/cbms.config.mjs'], {
      out: (l) => out.push(l),
      err: () => {},
      env: {},
      cwd: fileURLToPath(new URL('.', import.meta.url)),
    });
    expect(code).toBe(0);
    expect(out[0]).toBe('Tenant default: ok');
    expect((globalThis as { __fixtureClosed?: number }).__fixtureClosed).toBe(before + 1);
  });

  it('loads the module afresh on every run, so one run cannot hand the next a closed resource', async () => {
    const io = { out: () => {}, err: () => {}, env: {}, cwd: fileURLToPath(new URL('.', import.meta.url)) };
    process.env.FIXTURE_CBMS_URL = server.url;
    const before = (globalThis as { __fixtureClosed?: number }).__fixtureClosed ?? 0;
    expect(await run(['status', '--config', 'fixtures/cbms.config.mjs'], io)).toBe(0);
    expect(await run(['status', '--config', 'fixtures/cbms.config.mjs'], io)).toBe(0);
    expect((globalThis as { __fixtureClosed?: number }).__fixtureClosed).toBe(before + 2);
  });
});
