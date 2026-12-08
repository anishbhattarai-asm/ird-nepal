import type { Collection, Db, Document, Filter } from 'mongodb';
import {
  DuplicateNumberError,
  LEASABLE_STATES,
  NotFoundError,
  UNSYNCED_STATES,
  VersionConflictError,
  assertPatchable,
  emptyCounts,
  fiscalYearStart,
  type AuditEntry,
  type CbmsStorage,
  type OutboxRecord,
  type SyncState,
  type TenantStats,
} from '@cbms-local/cbms-core';

export interface MongoAdapterOptions {
  db: Db;
  /** Collection name prefix. Default `cbms_` (collections `cbms_outbox` and `cbms_audit`). */
  prefix?: string;
}

export interface MongoStorage extends CbmsStorage {
  /** Creates the indexes, including the unique one. Runs once on first use; call it at startup to fail fast. */
  ensureIndexes(): Promise<void>;
}

/** Drops undefined keys (the driver would store them as null). */
function defined(doc: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(doc).filter(([, v]) => v !== undefined));
}

function toRecord(doc: Document): OutboxRecord {
  const { _id, ...rest } = doc;
  const out: Record<string, unknown> = { id: _id };
  for (const [key, value] of Object.entries(rest)) if (value !== null) out[key] = value;
  return out as unknown as OutboxRecord;
}

function toAudit(doc: Document): AuditEntry {
  const { _id, ...rest } = doc;
  const out: Record<string, unknown> = { id: _id };
  for (const [key, value] of Object.entries(rest)) if (value !== null) out[key] = value;
  return out as unknown as AuditEntry;
}

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * MongoDB storage. One record per bill in `<prefix>outbox`, append-only `<prefix>audit`.
 * Uniqueness comes from a unique compound index, and leases from atomic findOneAndUpdate,
 * so several app instances can share one database safely.
 */
export function mongoAdapter(options: MongoAdapterOptions): MongoStorage {
  const prefix = options.prefix ?? 'cbms_';
  const outbox: Collection<Document> = options.db.collection(`${prefix}outbox`);
  const audit: Collection<Document> = options.db.collection(`${prefix}audit`);
  const counters: Collection<Document> = options.db.collection(`${prefix}counters`);
  let ready: Promise<void> | undefined;

  function ensureIndexes(): Promise<void> {
    ready ??= Promise.all([
      outbox.createIndex({ tenantId: 1, kind: 1, fiscalYear: 1, number: 1 }, { unique: true, name: 'cbms_unique_number' }),
      outbox.createIndex({ tenantId: 1, state: 1, nextAttemptAt: 1, _id: 1 }, { name: 'cbms_lease' }),
      outbox.createIndex({ state: 1, tenantId: 1 }, { name: 'cbms_active' }),
      outbox.createIndex({ tenantId: 1, refId: 1 }, { name: 'cbms_returns' }),
      outbox.createIndex({ tenantId: 1, fiscalYear: 1, issuedAt: 1, _id: 1 }, { name: 'cbms_report' }),
      audit.createIndex({ tenantId: 1, recordId: 1, at: 1, _id: 1 }, { name: 'cbms_audit' }),
    ]).then(
      () => undefined,
      (error: unknown) => {
        ready = undefined;
        throw error;
      },
    );
    return ready;
  }

  const sortById = { _id: 1 } as const;

  return {
    ensureIndexes,

    async insert(record) {
      await ensureIndexes();
      const { id, ...rest } = record;
      try {
        await outbox.insertOne({ _id: id as never, ...defined(rest) });
      } catch (error) {
        const e = error as { code?: number; keyPattern?: Record<string, unknown> };
        if (e.code === 11000 && e.keyPattern && 'number' in e.keyPattern) {
          throw new DuplicateNumberError(record.kind, record.number, record.fiscalYear);
        }
        throw error;
      }
    },

    async get(id) {
      await ensureIndexes();
      const doc = await outbox.findOne({ _id: id as never });
      return doc ? toRecord(doc) : null;
    },

    async findByNumber(tenantId, kind, number, fiscalYear) {
      await ensureIndexes();
      const filter: Filter<Document> = { tenantId, kind, number };
      if (fiscalYear !== undefined) filter.fiscalYear = fiscalYear;
      return (await outbox.find(filter).sort(sortById).toArray()).map(toRecord);
    },

    async leaseNext(tenantId, now, leaseMs, limit) {
      await ensureIndexes();
      const out: OutboxRecord[] = [];
      for (let i = 0; i < limit; i++) {
        const doc = await outbox.findOneAndUpdate(
          {
            tenantId,
            state: { $in: [...LEASABLE_STATES] },
            nextAttemptAt: { $lte: now },
            $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: null }, { leaseUntil: { $lte: now } }],
          },
          { $set: { leaseUntil: new Date(now.getTime() + leaseMs) }, $inc: { version: 1 } },
          { sort: sortById, returnDocument: 'after' },
        );
        if (!doc) break;
        out.push(toRecord(doc));
      }
      return out;
    },

    async update(id, patch, expectedVersion) {
      assertPatchable(patch);
      await ensureIndexes();
      const set: Record<string, unknown> = {};
      const unset: Record<string, ''> = {};
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) unset[key] = '';
        else set[key] = value;
      }
      const update: Document = { $inc: { version: 1 } };
      if (Object.keys(set).length > 0) update.$set = set;
      if (Object.keys(unset).length > 0) update.$unset = unset;
      const doc = await outbox.findOneAndUpdate({ _id: id as never, version: expectedVersion }, update, {
        returnDocument: 'after',
      });
      if (doc) return toRecord(doc);
      const exists = await outbox.countDocuments({ _id: id as never }, { limit: 1 });
      throw exists ? new VersionConflictError(id, expectedVersion) : new NotFoundError(`Record ${id} not found`);
    },

    async findByState(tenantId, state, limit) {
      await ensureIndexes();
      return (await outbox.find({ tenantId, state }).sort(sortById).limit(limit).toArray()).map(toRecord);
    },

    async findReturnsOf(tenantId, originalId) {
      await ensureIndexes();
      return (await outbox.find({ tenantId, refId: originalId }).sort(sortById).toArray()).map(toRecord);
    },

    async stats(tenantId) {
      await ensureIndexes();
      const stats: TenantStats = { counts: emptyCounts() };
      const groups = await outbox.aggregate([{ $match: { tenantId } }, { $group: { _id: '$state', n: { $sum: 1 } } }]).toArray();
      for (const g of groups) stats.counts[g._id as SyncState] = g.n as number;
      const oldest = await outbox.findOne(
        { tenantId, state: { $in: [...UNSYNCED_STATES] } },
        { sort: { issuedAt: 1 }, projection: { issuedAt: 1 } },
      );
      if (oldest) stats.oldestUnsyncedAt = oldest.issuedAt as Date;
      const last = await outbox.findOne(
        { tenantId, syncedAt: { $exists: true, $ne: null } },
        { sort: { syncedAt: -1 }, projection: { syncedAt: 1 } },
      );
      if (last) stats.lastSyncedAt = last.syncedAt as Date;
      return stats;
    },

    async activeTenants() {
      await ensureIndexes();
      const tenants = (await outbox.distinct('tenantId', { state: { $in: [...LEASABLE_STATES] } })) as string[];
      return tenants.sort();
    },

    async *listForReport(tenantId, fiscalYear, month) {
      await ensureIndexes();
      const filter: Filter<Document> = { tenantId, fiscalYear };
      if (month !== undefined) {
        const year = month >= 4 ? fiscalYearStart(fiscalYear) : fiscalYearStart(fiscalYear) + 1;
        filter.bsDate = { $regex: `^${year}\\.${pad(month)}\\.` };
      }
      for await (const doc of outbox.find(filter).sort({ issuedAt: 1, _id: 1 })) yield toRecord(doc);
    },

    async appendAudit(entry) {
      await ensureIndexes();
      const { id, ...rest } = entry;
      await audit.insertOne({ _id: id as never, ...defined(rest) });
    },

    async nextSequence(tenantId, key) {
      await ensureIndexes();
      // Two first-ever upserts on one counter can race; the loser gets a duplicate key and retries.
      for (let attempt = 0; ; attempt++) {
        try {
          const doc = await counters.findOneAndUpdate(
            { _id: { tenantId, key } as never },
            { $inc: { value: 1 } },
            { upsert: true, returnDocument: 'after' },
          );
          return doc!.value as number;
        } catch (error) {
          if ((error as { code?: number }).code !== 11000 || attempt >= 3) throw error;
        }
      }
    },

    async *listAudit(tenantId, recordId) {
      await ensureIndexes();
      const filter: Filter<Document> = { tenantId };
      if (recordId !== undefined) filter.recordId = recordId;
      for await (const doc of audit.find(filter).sort({ at: 1, _id: 1 })) yield toAudit(doc);
    },
  };
}
