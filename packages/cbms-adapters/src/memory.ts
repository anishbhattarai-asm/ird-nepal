import {
  DuplicateNumberError,
  LEASABLE_STATES,
  NotFoundError,
  UNSYNCED_STATES,
  VersionConflictError,
  assertPatchable,
  emptyCounts,
  fiscalYearStart,
  inFiscalMonth,
  type AuditEntry,
  type CbmsStorage,
  type OutboxRecord,
  type RecordKind,
  type TenantStats,
} from '@cbms-local/cbms-core';

export interface MemoryStorage extends CbmsStorage {
  /** Copies of every record, oldest first. For tests and demos. */
  all(): OutboxRecord[];
}

const byId = (a: OutboxRecord, b: OutboxRecord) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Keeps everything in this process. For tests and demos only: a restart loses every bill.
 * Every method finishes without awaiting in the middle, so each call is atomic.
 */
export function memoryAdapter(): MemoryStorage {
  const records = new Map<string, OutboxRecord>();
  const numbers = new Set<string>();
  const audit: AuditEntry[] = [];
  const counters = new Map<string, number>();

  const uniqueKey = (r: Pick<OutboxRecord, 'tenantId' | 'kind' | 'fiscalYear' | 'number'>) =>
    JSON.stringify([r.tenantId, r.kind, r.fiscalYear, r.number]);
  const sorted = () => [...records.values()].sort(byId);
  const copy = <T>(value: T): T => structuredClone(value);

  return {
    async insert(record) {
      if (records.has(record.id)) throw new Error(`Record ${record.id} already exists`);
      const key = uniqueKey(record);
      if (numbers.has(key)) throw new DuplicateNumberError(record.kind, record.number, record.fiscalYear);
      numbers.add(key);
      // Like a database, keep no keys whose value is undefined.
      const stored = copy(record) as unknown as Record<string, unknown>;
      for (const k of Object.keys(stored)) if (stored[k] === undefined) delete stored[k];
      records.set(record.id, stored as unknown as OutboxRecord);
    },

    async get(id) {
      const r = records.get(id);
      return r ? copy(r) : null;
    },

    async findByNumber(tenantId: string, kind: RecordKind, number: string, fiscalYear?: string) {
      return sorted()
        .filter((r) => r.tenantId === tenantId && r.kind === kind && r.number === number)
        .filter((r) => fiscalYear === undefined || r.fiscalYear === fiscalYear)
        .map(copy);
    },

    async leaseNext(tenantId, now, leaseMs, limit) {
      const t = now.getTime();
      const out: OutboxRecord[] = [];
      for (const r of sorted()) {
        if (out.length >= limit) break;
        if (r.tenantId !== tenantId || !LEASABLE_STATES.includes(r.state)) continue;
        if (r.nextAttemptAt.getTime() > t) continue;
        if (r.leaseUntil && r.leaseUntil.getTime() > t) continue;
        r.leaseUntil = new Date(t + leaseMs);
        r.version++;
        out.push(copy(r));
      }
      return out;
    },

    async update(id, patch, expectedVersion) {
      assertPatchable(patch);
      const r = records.get(id);
      if (!r) throw new NotFoundError(`Record ${id} not found`);
      if (r.version !== expectedVersion) throw new VersionConflictError(id, expectedVersion);
      const target = r as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(copy(patch))) {
        if (value === undefined) delete target[key];
        else target[key] = value;
      }
      r.version++;
      return copy(r);
    },

    async findByState(tenantId, state, limit) {
      return sorted()
        .filter((r) => r.tenantId === tenantId && r.state === state)
        .slice(0, limit)
        .map(copy);
    },

    async findReturnsOf(tenantId, originalId) {
      return sorted()
        .filter((r) => r.tenantId === tenantId && r.refId === originalId)
        .map(copy);
    },

    async stats(tenantId) {
      const stats: TenantStats = { counts: emptyCounts() };
      for (const r of records.values()) {
        if (r.tenantId !== tenantId) continue;
        stats.counts[r.state]++;
        if (UNSYNCED_STATES.includes(r.state) && (!stats.oldestUnsyncedAt || r.issuedAt < stats.oldestUnsyncedAt)) {
          stats.oldestUnsyncedAt = new Date(r.issuedAt);
        }
        if (r.syncedAt && (!stats.lastSyncedAt || r.syncedAt > stats.lastSyncedAt)) {
          stats.lastSyncedAt = new Date(r.syncedAt);
        }
      }
      return stats;
    },

    async activeTenants() {
      const tenants = new Set<string>();
      for (const r of records.values()) if (LEASABLE_STATES.includes(r.state)) tenants.add(r.tenantId);
      return [...tenants].sort();
    },

    async *listForReport(tenantId, fiscalYear, month) {
      const start = fiscalYearStart(fiscalYear);
      const rows = sorted()
        .filter((r) => r.tenantId === tenantId && r.fiscalYear === fiscalYear)
        .filter((r) => month === undefined || inFiscalMonth(r.bsDate, start, month))
        .sort((a, b) => a.issuedAt.getTime() - b.issuedAt.getTime() || byId(a, b));
      for (const r of rows) yield copy(r);
    },

    async appendAudit(entry) {
      audit.push(copy(entry));
    },

    async *listAudit(tenantId, recordId) {
      const rows = audit
        .filter((e) => e.tenantId === tenantId && (recordId === undefined || e.recordId === recordId))
        .sort((a, b) => a.at.getTime() - b.at.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      for (const e of rows) yield copy(e);
    },

    async nextSequence(tenantId, key) {
      const id = JSON.stringify([tenantId, key]);
      const value = (counters.get(id) ?? 0) + 1;
      counters.set(id, value);
      return value;
    },

    all() {
      return sorted().map(copy);
    },
  };
}
