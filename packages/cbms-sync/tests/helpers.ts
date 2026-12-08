import { memoryAdapter, type MemoryStorage } from '@cbms-local/cbms-adapters/memory';
import type { CbmsClient } from '@cbms-local/cbms-client';
import { TransientError, type CbmsStorage, type Credentials } from '@cbms-local/cbms-core';
import { SPEC_TEST_USER, type MockServer } from '@cbms-local/cbms-mock-server';
import { Cbms } from '../src/cbms.js';
import type { CbmsConfig } from '../src/types.js';

export const START = new Date('2026-12-08T04:00:00Z').getTime(); // 09:45 Nepal, BS 2083-08-22

export interface Harness {
  cbms: Cbms;
  storage: MemoryStorage;
  clock: { t: number };
  advance(ms: number): void;
  now(): Date;
}

export function harness(
  server: MockServer,
  overrides: Partial<CbmsConfig> = {},
  shared: { storage?: MemoryStorage; clock?: { t: number } } = {},
): Harness {
  const storage = shared.storage ?? memoryAdapter();
  const clock = shared.clock ?? { t: START };
  const cbms = new Cbms({
    env: 'sandbox',
    baseUrl: server.url,
    storage: storage as CbmsStorage,
    credentials: SPEC_TEST_USER as Credentials,
    now: () => new Date(clock.t),
    random: () => 0.5,
    http: { timeoutMs: 2000 },
    ...overrides,
    sync: { mode: 'external', ...overrides.sync },
  });
  return { cbms, storage, clock, advance: (ms) => (clock.t += ms), now: () => new Date(clock.t) };
}

export function invoice(number: string, at: Date, extra: Record<string, unknown> = {}) {
  return {
    invoiceNumber: number,
    issuedAt: at,
    buyer: { name: 'Ram Traders', pan: '987654321' },
    lines: [
      { name: 'Rice 25kg', qty: 2, unitPrice: 250000, tax: 'VAT' },
      { name: 'Vegetables', qty: 1, unitPrice: 30000, tax: 'EXEMPT' },
    ],
    ...extra,
  };
}

export function creditNote(number: string, ref: string, at: Date, qty = 1, extra: Record<string, unknown> = {}) {
  return {
    creditNoteNumber: number,
    refInvoiceNumber: ref,
    reason: 'Damaged item',
    issuedAt: at,
    lines: [{ name: 'Rice 25kg', qty, unitPrice: 250000, tax: 'VAT' }],
    ...extra,
  };
}

export async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

export async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

/** A client that answers like an unplugged network cable while `state.online` is false. */
export function switchableClient(real: CbmsClient, state: { online: boolean }): CbmsClient {
  const down = async () => ({ ok: false as const, error: new TransientError('network', 'Could not reach CBMS: ENOTFOUND') });
  return {
    baseUrl: real.baseUrl,
    sendBill: (b) => (state.online ? real.sendBill(b) : down()),
    sendReturn: (b) => (state.online ? real.sendReturn(b) : down()),
  };
}
