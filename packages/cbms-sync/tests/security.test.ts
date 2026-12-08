import { startMockServer, type MockServer } from '@cbms-local/cbms-mock-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Redactor } from '../src/logger.js';
import type { Logger } from '../src/logger.js';
import { collect, creditNote, harness, invoice } from './helpers.js';

const GOOD = 'S3cret-Pass!9';
const BAD = 'Wr0ng-Pass!7';
const user = { username: 'shop1-login', password: GOOD, sellerPan: '123456789' };

let server: MockServer;
beforeAll(async () => {
  server = await startMockServer({ users: [user] });
});
afterAll(() => server.close());

describe('credentials never leak', () => {
  it('no password or username in any log line, event, error, stored record or audit entry', async () => {
    const seen: string[] = [];
    const capture = (level: string) => (obj: object, msg?: string) => seen.push(JSON.stringify([level, obj, msg]));
    const logger: Logger = { debug: capture('debug'), info: capture('info'), warn: capture('warn'), error: capture('error') };

    let password = GOOD;
    let vaultDown = false;
    const h = harness(server, {
      logger,
      sync: { backoffMs: [1000], maxAttempts: 2 },
      credentials: () => {
        // Only secrets the SDK has seen can be masked; BAD is not known yet at this point.
        if (vaultDown) throw new Error(`vault timeout while reading ${GOOD}`);
        return { ...user, password };
      },
    });
    const events = ['issued', 'synced', 'retrying', 'failed', 'rejected', 'waitingOriginal', 'authFailed', 'backlog', 'offline', 'online', 'workerError'] as const;
    for (const e of events) h.cbms.on(e, (...args: unknown[]) => seen.push(JSON.stringify([e, ...args.map((a) => (a instanceof Error ? { ...a, message: a.message } : a))])));

    // Success, transient, data error, lost reply.
    await h.cbms.issueInvoice(invoice('INV-1', h.now()));
    await h.cbms.issueInvoice(invoice('INV-2', h.now()));
    await h.cbms.issueInvoice(invoice('INV-3', h.now()));
    server.enqueue({ code: 103 }, { code: 104 }, { dropAfterSave: true });
    await h.cbms.syncOnce();
    h.advance(1000);
    await h.cbms.syncOnce();
    await h.cbms.issueCreditNote(creditNote('CN-1', 'INV-1', h.now()));
    await h.cbms.syncOnce();

    // Resolver throws with the password in its message (both of them).
    await h.cbms.issueInvoice(invoice('INV-4', h.now()));
    vaultDown = true;
    await h.cbms.syncOnce();
    vaultDown = false;

    // Wrong password: AuthError path.
    password = BAD;
    h.advance(10_000);
    await h.cbms.syncOnce();
    let thrown = '';
    try {
      await h.cbms.issueInvoice({ ...invoice('INV-5', h.now()), buyer: { name: 'X', pan: 'bad' } });
    } catch (e) {
      thrown = JSON.stringify({ ...(e as object), message: (e as Error).message });
    }
    seen.push(thrown);

    seen.push(JSON.stringify(h.storage.all()));
    seen.push(JSON.stringify(await collect(h.cbms.auditLog())));
    seen.push(JSON.stringify(await h.cbms.status()));

    const everything = seen.join('\n');
    expect(seen.length).toBeGreaterThan(20);
    expect(everything).not.toContain(GOOD);
    expect(everything).not.toContain(BAD);
    expect(everything).not.toContain('shop1-login');
    // The mock really did receive the credentials, so the test is meaningful.
    expect(JSON.stringify(server.requests)).toContain(GOOD);
    expect(everything).toContain('[REDACTED]');
  });

  it('Redactor masks secret keys at any depth and known secrets inside text', () => {
    const r = new Redactor();
    r.add('hunter22');
    expect(r.redact({ a: { password: 'x', Username: 'y', note: 'pw hunter22 here' }, list: [new Error('hunter22')] })).toEqual({
      a: { password: '[REDACTED]', Username: '[REDACTED]', note: 'pw [REDACTED] here' },
      list: [{ name: 'Error', message: '[REDACTED]', code: undefined, irdCode: undefined, reason: undefined }],
    });
  });
});
