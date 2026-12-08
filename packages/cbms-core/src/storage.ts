import type { ComputedLine } from './buckets.js';
import type { CbmsPayload } from './mapper.js';
import type { Paisa } from './money.js';

export const SYNC_STATES = [
  'PENDING',
  'RETRYING',
  'WAITING_ORIGINAL',
  'PAUSED_AUTH',
  'SYNCED',
  'FAILED',
  'REJECTED',
] as const;

/**
 * PENDING: waiting to be sent. RETRYING: a send failed, the next try is scheduled.
 * WAITING_ORIGINAL: a return whose original bill is not synced yet.
 * PAUSED_AUTH: the IRD rejected the tenant's credentials. SYNCED: in CBMS (terminal).
 * FAILED: gave up after max attempts. REJECTED: the IRD refused the data (102, 104).
 */
export type SyncState = (typeof SYNC_STATES)[number];

/** States the worker picks up. */
export const LEASABLE_STATES: readonly SyncState[] = ['PENDING', 'RETRYING'];

/** States that are expected to reach SYNCED on their own. */
export const UNSYNCED_STATES: readonly SyncState[] = ['PENDING', 'RETRYING', 'WAITING_ORIGINAL', 'PAUSED_AUTH'];

export type RecordKind = 'BILL' | 'RETURN';

/** How much of a bill has been returned so far, kept on the bill so concurrent returns cannot overshoot. */
export interface ReturnedSoFar {
  total: Paisa;
  /** Returned quantity per line key (`TAX|name`), in millionths. An array so no DB sees dots in keys. */
  lines: { key: string; qtyMicro: number }[];
}

export interface OutboxRecord {
  /** ULID: sorts by issue time. */
  id: string;
  tenantId: string;
  kind: RecordKind;
  /** Invoice number, or credit note number for a RETURN. */
  number: string;
  fiscalYear: string;
  /** BS date, `YYYY.MM.DD`. */
  bsDate: string;
  /** RETURN only: id and number of the original bill. */
  refId?: string;
  refNumber?: string;
  /** Frozen at issue time and never rebuilt, so a rate or code change cannot alter an issued bill. */
  payload: CbmsPayload;
  /** sha256 of the canonical payload. Checked before every send. */
  payloadHash: string;
  /** The computed lines, kept for returns and reports. */
  lines: ComputedLine[];
  grandTotal: Paisa;
  /** BILL only. */
  returned?: ReturnedSoFar;
  state: SyncState;
  attempts: number;
  nextAttemptAt: Date;
  /** A worker holds the record until then. */
  leaseUntil?: Date;
  lastAttemptAt?: Date;
  lastResponseCode?: number;
  lastError?: string;
  issuedAt: Date;
  syncedAt?: Date;
  /** How many times it has been printed. Reprints say "Copy of original". */
  printCount: number;
  /** Bumped on every update, for optimistic locking. */
  version: number;
}

/** Fields that may change after insert. Identity, payload, hash and lines never change. */
export type RecordPatch = Partial<
  Omit<
    OutboxRecord,
    'id' | 'tenantId' | 'kind' | 'number' | 'fiscalYear' | 'bsDate' | 'refId' | 'refNumber' | 'payload' | 'payloadHash' | 'lines' | 'grandTotal' | 'issuedAt' | 'version'
  >
>;

export type AuditAction =
  | 'issue'
  | 'sync'
  | 'reject'
  | 'fail'
  | 'auth-failed'
  | 'retry'
  | 'resume'
  | 'print'
  | 'tamper'
  | 'credentials-changed';

/** Append-only. Never updated or deleted. */
export interface AuditEntry {
  id: string;
  at: Date;
  tenantId: string;
  recordId?: string;
  action: AuditAction;
  actor?: string;
  detail?: Record<string, string | number | boolean | null>;
}

export interface TenantStats {
  counts: Record<SyncState, number>;
  /** issuedAt of the oldest record in an UNSYNCED_STATES state. */
  oldestUnsyncedAt?: Date;
  lastSyncedAt?: Date;
}

/**
 * Where bills live. Implementations must pass the conformance suite in
 * `@cbms-local/cbms-adapters/conformance`. There is no delete on purpose: bills are never deleted.
 */
export interface CbmsStorage {
  /** Must enforce one record per (tenantId, kind, fiscalYear, number); throw DuplicateNumberError otherwise. */
  insert(record: OutboxRecord): Promise<void>;
  get(id: string): Promise<OutboxRecord | null>;
  /** Every fiscal year when `fiscalYear` is left out. */
  findByNumber(tenantId: string, kind: RecordKind, number: string, fiscalYear?: string): Promise<OutboxRecord[]>;
  /**
   * Atomically claims up to `limit` records in a LEASABLE state whose nextAttemptAt has passed and
   * whose lease is free or expired, oldest id first. Sets leaseUntil = now + leaseMs and bumps version.
   */
  leaseNext(tenantId: string, now: Date, leaseMs: number, limit: number): Promise<OutboxRecord[]>;
  /**
   * Applies `patch` if the stored version equals `expectedVersion`, bumps version, returns the result.
   * A key set to `undefined` is removed. Throws VersionConflictError or NotFoundError.
   */
  update(id: string, patch: RecordPatch, expectedVersion: number): Promise<OutboxRecord>;
  findByState(tenantId: string, state: SyncState, limit: number): Promise<OutboxRecord[]>;
  findReturnsOf(tenantId: string, originalId: string): Promise<OutboxRecord[]>;
  stats(tenantId: string): Promise<TenantStats>;
  /** Tenants with at least one PENDING or RETRYING record. */
  activeTenants(): Promise<string[]>;
  /** By issue time. `month` is the BS month (1 to 12) inside the fiscal year. */
  listForReport(tenantId: string, fiscalYear: string, month?: number): AsyncIterable<OutboxRecord>;
  appendAudit(entry: AuditEntry): Promise<void>;
  listAudit(tenantId: string, recordId?: string): AsyncIterable<AuditEntry>;
  /**
   * Atomically adds one to the counter (tenantId, key) and returns the new value; a new counter
   * starts at 1. Concurrent calls never get the same value. Used for bill numbering.
   */
  nextSequence(tenantId: string, key: string): Promise<number>;
}

/** Fields an adapter must refuse to change, even when a plain JS caller passes them in a patch. */
export const IMMUTABLE_FIELDS = [
  'id',
  'tenantId',
  'kind',
  'number',
  'fiscalYear',
  'bsDate',
  'refId',
  'refNumber',
  'payload',
  'payloadHash',
  'lines',
  'grandTotal',
  'issuedAt',
  'version',
] as const;

/** Throws if a patch touches an immutable field. Adapters call this at the top of update(). */
export function assertPatchable(patch: object): void {
  for (const key of Object.keys(patch)) {
    if ((IMMUTABLE_FIELDS as readonly string[]).includes(key)) {
      throw new TypeError(`Field "${key}" cannot change after a record is stored`);
    }
  }
}

export function emptyCounts(): Record<SyncState, number> {
  return Object.fromEntries(SYNC_STATES.map((s) => [s, 0])) as Record<SyncState, number>;
}

/** BS year and month of a record date `YYYY.MM.DD`. */
export function bsYearMonth(bsDate: string): { y: number; m: number } {
  return { y: Number(bsDate.slice(0, 4)), m: Number(bsDate.slice(5, 7)) };
}

/** True when `bsDate` falls in `month` of the fiscal year starting in BS year `fyStart`. */
export function inFiscalMonth(bsDate: string, fyStart: number, month: number): boolean {
  const { y, m } = bsYearMonth(bsDate);
  return m === month && y === (month >= 4 ? fyStart : fyStart + 1);
}
