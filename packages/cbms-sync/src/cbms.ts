import { createCbmsClient, type CbmsClient, type SendResult } from '@cbms-local/cbms-client';
import {
  AuthError,
  CbmsError,
  ConfigError,
  DataError,
  NotFoundError,
  TransientError,
  ValidationError,
  VersionConflictError,
  checkRateTable,
  createUlid,
  fiscalYearOf,
  bsDateOf,
  calendarStatus,
  defaultCalendar,
  fiscalYearStart,
  sha256Hex,
  extendCalendar,
  formatBsDate,
  hashPayload,
  isReturnPayload,
  parseCreditNoteInput,
  parseInvoiceInput,
  prepareCreditNote,
  prepareInvoice,
  subtractReturned,
  toWireBill,
  toWireReturn,
  DEFAULT_RATES,
  type AuditAction,
  type AuditEntry,
  type BsCalendar,
  type CalendarStatus,
  type CbmsStorage,
  type Computation,
  type Credentials,
  type CredentialsResolver,
  type OriginalBill,
  type OutboxRecord,
  type PrepareContext,
  type RecordPatch,
} from '@cbms-local/cbms-core';
import { Emitter, type BacklogReason, type CbmsEvents } from './events.js';
import { Redactor, redactingLogger, silentLogger, type Logger } from './logger.js';
import type { CbmsConfig, Health, IssueOptions, NumberParts, PrintResult, SyncOptions, SyncReport, TenantStatus } from './types.js';

type Outcome = 'synced' | 'retrying' | 'failed' | 'rejected' | 'waiting' | 'paused' | 'offline' | 'skipped';

const DEFAULT_BACKOFF = [5_000, 15_000, 60_000, 300_000, 900_000, 1_800_000] as const;
const RESERVE_RETRIES = 20;
const DAY_MS = 86_400_000;
/** Calendar end dates this process already printed a Node warning for. */
const warnedCalendarEnds = new Set<string>();

type ResolvedSync = Required<SyncOptions>;

function resolveSync(options: SyncOptions = {}): ResolvedSync {
  const sync: ResolvedSync = {
    mode: options.mode ?? 'background',
    intervalMs: options.intervalMs ?? 5_000,
    maxAttempts: options.maxAttempts ?? 50,
    concurrencyPerTenant: options.concurrencyPerTenant ?? 2,
    parallelTenants: options.parallelTenants ?? 4,
    maxPerTenantPerTick: options.maxPerTenantPerTick ?? 100,
    realtimeWindowMs: options.realtimeWindowMs ?? 300_000,
    leaseMs: options.leaseMs ?? 60_000,
    backoffMs: options.backoffMs ?? DEFAULT_BACKOFF,
    backlogThreshold: options.backlogThreshold ?? 100,
    backlogAgeMs: options.backlogAgeMs ?? 1_800_000,
    credentialsCheckMs: options.credentialsCheckMs ?? 60_000,
  };
  for (const key of ['intervalMs', 'maxAttempts', 'concurrencyPerTenant', 'parallelTenants', 'maxPerTenantPerTick', 'leaseMs', 'credentialsCheckMs'] as const) {
    if (!Number.isInteger(sync[key]) || sync[key] < 1) throw new ConfigError(`sync.${key} must be a positive integer`);
  }
  if (sync.backoffMs.length === 0 || sync.backoffMs.some((ms) => !(ms >= 0))) {
    throw new ConfigError('sync.backoffMs must be a non-empty list of delays');
  }
  if (!['inline', 'background', 'external'].includes(sync.mode)) throw new ConfigError(`Unknown sync.mode ${sync.mode}`);
  return sync;
}

/**
 * The SDK entry point. Every bill is validated, frozen and written to storage first
 * (issue* returns as soon as it is stored); a worker then sends it to the IRD.
 */
export class Cbms {
  readonly #storage: CbmsStorage;
  readonly #client: CbmsClient;
  readonly #resolveCredentials: CredentialsResolver;
  readonly #sync: ResolvedSync;
  readonly #config: CbmsConfig;
  readonly #redactor = new Redactor();
  readonly #log: Logger;
  readonly #events: Emitter<CbmsEvents>;
  readonly #now: () => Date;
  readonly #random: () => number;
  readonly #ulid: () => string;
  readonly #defaultTenant: string;
  readonly #paused = new Set<string>();
  /** Per tenant, hashes of the credentials last resolved, kept in memory only, to notice changes. */
  readonly #credentialPrints = new Map<string, { username: string; password: string; sellerPan: string }>();
  readonly #credentialsCheckedAt = new Map<string, number>();
  readonly #backlogNotifiedAt = new Map<string, number>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #running: Promise<SyncReport> | undefined;
  #closed = false;
  #offlineSince: Date | undefined;
  #tenantCursor = 0;
  readonly #calendar: BsCalendar;
  readonly #calendarWarningDays: number;
  #calendarWarnedAt: number | undefined;

  /**
   * Sequential numbers per tenant, series and fiscal year, from a counter in storage:
   * `await cbms.numbering.next('default', 'INV')` gives "INV-83/84-000001", then "...000002".
   * The fiscal year is the one `at` (default now) falls in. Prefer `issueInvoice(input, { series })`,
   * which takes a number only once the bill has passed validation, so a rejected bill leaves no gap.
   */
  readonly numbering: { next(tenantId: string, series: string, at?: Date): Promise<string> };

  constructor(config: CbmsConfig) {
    if (!config.storage) throw new ConfigError('config.storage is required');
    if (!config.credentials) throw new ConfigError('config.credentials is required');
    if (config.env !== 'sandbox' && config.env !== 'live') throw new ConfigError('config.env must be "sandbox" or "live"');
    checkRateTable(config.rates ?? DEFAULT_RATES);
    this.#calendar = resolveCalendar(config.calendar);
    this.numbering = {
      next: (tenantId, series, at) =>
        this.#reserveNumber(tenantId, series, fiscalYearOfDate(at ?? this.#now(), this.#calendar)),
    };
    this.#calendarWarningDays = config.calendarWarningDays ?? 60;
    if (!Number.isInteger(this.#calendarWarningDays) || this.#calendarWarningDays < 0) {
      throw new ConfigError('calendarWarningDays must be a whole number of days, 0 or more');
    }
    this.#config = config;
    this.#storage = config.storage;
    this.#sync = resolveSync(config.sync);
    this.#now = config.now ?? (() => new Date());
    this.#random = config.random ?? Math.random;
    this.#ulid = createUlid(() => this.#now().getTime());
    this.#defaultTenant = config.defaultTenantId ?? 'default';
    this.#log = redactingLogger(config.logger ?? silentLogger, this.#redactor);
    this.#events = new Emitter<CbmsEvents>((error) => this.#log.error({ err: error }, 'event listener threw'));
    const credentials = config.credentials;
    if (typeof credentials === 'function') {
      this.#resolveCredentials = credentials;
    } else {
      this.#redactor.add(credentials.password);
      this.#resolveCredentials = () => credentials;
    }
    this.#client =
      config.client ??
      createCbmsClient({
        env: config.env,
        ...(config.baseUrl === undefined ? {} : { baseUrl: config.baseUrl }),
        ...(config.http?.timeoutMs === undefined ? {} : { timeoutMs: config.http.timeoutMs }),
        ...(config.http?.fetch === undefined ? {} : { fetch: config.http.fetch }),
        ...(config.returnCode101 === undefined ? {} : { returnCode101: config.returnCode101 }),
      });
    // inline mode also runs the worker, for bills that could not be sent during issue.
    if (this.#sync.mode !== 'external') this.start();
    // Deferred so listeners attached right after construction still get it.
    const startup = setTimeout(() => this.#checkCalendar(true), 0);
    startup.unref?.();
  }

  on<K extends keyof CbmsEvents>(event: K, listener: (...args: CbmsEvents[K]) => void): () => void {
    return this.#events.on(event, listener);
  }

  off<K extends keyof CbmsEvents>(event: K, listener: (...args: CbmsEvents[K]) => void): void {
    this.#events.off(event, listener);
  }

  // Issuing

  /**
   * Validates, freezes and stores a sales invoice. Throws ValidationError (nothing stored) on bad input
   * and DuplicateNumberError if the number is taken. Returns once stored; in inline mode, after one send attempt.
   */
  async issueInvoice(input: unknown, options: IssueOptions = {}): Promise<OutboxRecord> {
    this.#assertOpen();
    this.#checkCalendar(false);
    const parsed = parseInvoiceInput(withPlaceholder(input, 'invoiceNumber', options.series), this.#config.policy);
    const tenantId = parsed.tenantId ?? this.#defaultTenant;
    const credentials = await this.#credentials(tenantId);
    const now = this.#now();
    const ctx = this.#prepareContext(credentials.sellerPan, now);
    let prepared = prepareInvoice(parsed, ctx);
    if (options.series) {
      // Everything has been checked: only now take the next number, from the bill's fiscal year.
      const invoiceNumber = await this.#reserveNumber(tenantId, options.series, prepared.fiscalYear);
      prepared = prepareInvoice({ ...parsed, invoiceNumber }, ctx);
    }
    const record: OutboxRecord = {
      id: this.#ulid(),
      tenantId,
      kind: 'BILL',
      number: prepared.input.invoiceNumber,
      fiscalYear: prepared.fiscalYear,
      bsDate: formatBsDate(prepared.issueDate.bs),
      payload: prepared.payload,
      payloadHash: await hashPayload(prepared.payload),
      lines: prepared.computation.lines,
      grandTotal: prepared.computation.grandTotal,
      returned: { total: 0, lines: [] },
      state: 'PENDING',
      attempts: 0,
      nextAttemptAt: now,
      issuedAt: prepared.input.issuedAt,
      printCount: 0,
      version: 0,
    };
    await this.#storage.insert(record);
    await this.#issued(record, parsed.actor);
    return this.#sync.mode === 'inline' ? this.#sendNow(record) : record;
  }

  /**
   * Validates and stores a credit note against a stored invoice. The returned quantities and amount are
   * reserved on the original first, so two counters cannot return the same item twice.
   */
  async issueCreditNote(input: unknown, options: IssueOptions = {}): Promise<OutboxRecord> {
    this.#assertOpen();
    this.#checkCalendar(false);
    const parsed = parseCreditNoteInput(withPlaceholder(input, 'creditNoteNumber', options.series), this.#config.policy);
    let creditNoteNumber = options.series ? undefined : parsed.creditNoteNumber;
    const tenantId = parsed.tenantId ?? this.#defaultTenant;
    const credentials = await this.#credentials(tenantId);

    let original: OutboxRecord | undefined;
    let computation: Computation | undefined;
    let record: OutboxRecord | undefined;
    for (let attempt = 0; !record; attempt++) {
      const candidates = await this.#storage.findByNumber(tenantId, 'BILL', parsed.refInvoiceNumber, parsed.refFiscalYear);
      if (candidates.length === 0) {
        throw new ValidationError(`Invoice ${parsed.refInvoiceNumber} not found`, [
          { path: 'refInvoiceNumber', message: 'No stored invoice with this number' },
        ]);
      }
      if (candidates.length > 1) {
        throw new ValidationError(`Invoice ${parsed.refInvoiceNumber} exists in more than one fiscal year`, [
          { path: 'refFiscalYear', message: `Pass one of ${candidates.map((c) => c.fiscalYear).join(', ')}` },
        ]);
      }
      original = candidates[0]!;
      const now = this.#now();
      const ctx = this.#prepareContext(credentials.sellerPan, now);
      let prepared = prepareCreditNote({ ...parsed, creditNoteNumber: creditNoteNumber ?? parsed.creditNoteNumber }, toOriginalBill(original), ctx);
      if (creditNoteNumber === undefined) {
        creditNoteNumber = await this.#reserveNumber(tenantId, options.series!, prepared.fiscalYear);
        prepared = prepareCreditNote({ ...parsed, creditNoteNumber }, toOriginalBill(original), ctx);
      }
      try {
        await this.#storage.update(original.id, { returned: prepared.returnedAfter }, original.version);
      } catch (error) {
        if (error instanceof VersionConflictError && attempt < RESERVE_RETRIES) continue;
        throw error;
      }
      computation = prepared.computation;
      record = {
        id: this.#ulid(),
        tenantId,
        kind: 'RETURN',
        number: prepared.input.creditNoteNumber,
        fiscalYear: prepared.fiscalYear,
        bsDate: formatBsDate(prepared.issueDate.bs),
        refId: original.id,
        refNumber: original.number,
        payload: prepared.payload,
        payloadHash: await hashPayload(prepared.payload),
        lines: prepared.computation.lines,
        grandTotal: prepared.computation.grandTotal,
        state: 'PENDING',
        attempts: 0,
        nextAttemptAt: now,
        issuedAt: prepared.input.issuedAt,
        printCount: 0,
        version: 0,
      };
    }

    try {
      await this.#storage.insert(record);
    } catch (error) {
      await this.#releaseReservation(original!.id, computation!);
      throw error;
    }
    await this.#issued(record, parsed.actor);
    return this.#sync.mode === 'inline' ? this.#sendNow(record) : record;
  }

  // Worker

  /** Starts the background timer. Called automatically in background mode. */
  start(): void {
    this.#assertOpen();
    if (this.#timer) return;
    const loop = async () => {
      try {
        await this.syncOnce();
      } catch (error) {
        this.#workerError(error);
      }
      if (!this.#closed && this.#timer) {
        this.#timer = setTimeout(loop, this.#sync.intervalMs);
        this.#timer.unref?.();
      }
    };
    this.#timer = setTimeout(loop, 0);
    this.#timer.unref?.();
  }

  /** Stops the background timer. A send already in flight finishes. */
  stop(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** Stops the worker and waits for the current pass to finish. */
  async close(): Promise<void> {
    this.stop();
    this.#closed = true;
    await this.#running?.catch(() => undefined);
  }

  /**
   * One pass over every tenant with work: sends due records in issue order, round-robin between
   * tenants. A call while a pass is running joins it instead of starting another.
   */
  syncOnce(): Promise<SyncReport> {
    this.#running ??= this.#tick().finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  async #tick(): Promise<SyncReport> {
    this.#checkCalendar(false);
    const report: SyncReport = { attempted: 0, synced: 0, retrying: 0, failed: 0, rejected: 0, waiting: 0, paused: 0, offline: false };
    await this.#recheckPausedCredentials();
    const tenants = await this.#storage.activeTenants();
    if (tenants.length === 0) return report;
    const shift = this.#tenantCursor++ % tenants.length;
    const ordered = [...tenants.slice(shift), ...tenants.slice(0, shift)];

    const budget = new Map<string, number>();
    for (const tenantId of ordered) {
      if (!(await this.#isPaused(tenantId))) budget.set(tenantId, this.#sync.maxPerTenantPerTick);
    }

    // Each round gives every tenant one batch, so a big backlog cannot starve the others.
    while (budget.size > 0 && !report.offline) {
      const round = [...budget.keys()];
      for (let i = 0; i < round.length && !report.offline; i += this.#sync.parallelTenants) {
        const group = round.slice(i, i + this.#sync.parallelTenants);
        await Promise.all(
          group.map(async (tenantId) => {
            const left = budget.get(tenantId) ?? 0;
            const batch = await this.#storage.leaseNext(
              tenantId,
              this.#now(),
              this.#sync.leaseMs,
              Math.min(this.#sync.concurrencyPerTenant, left),
            );
            if (batch.length === 0 || left - batch.length <= 0) budget.delete(tenantId);
            else budget.set(tenantId, left - batch.length);
            const outcomes = await Promise.all(batch.map((r) => this.#process(r)));
            for (const outcome of outcomes) {
              report.attempted += outcome === 'skipped' ? 0 : 1;
              if (outcome === 'synced') report.synced++;
              else if (outcome === 'retrying') report.retrying++;
              else if (outcome === 'failed') report.failed++;
              else if (outcome === 'rejected') report.rejected++;
              else if (outcome === 'waiting') report.waiting++;
              else if (outcome === 'paused') {
                report.paused++;
                budget.delete(tenantId);
              } else if (outcome === 'offline') report.offline = true;
            }
          }),
        );
      }
    }

    for (const tenantId of tenants) {
      await this.#promoteOrphanedReturns(tenantId);
      await this.#checkBacklog(tenantId);
    }
    return report;
  }

  /** Sends one leased record and records the outcome. Never throws. */
  async #process(record: OutboxRecord): Promise<Outcome> {
    const ctx = { tenantId: record.tenantId, recordId: record.id, number: record.number, attempt: record.attempts + 1 };
    try {
      if ((await hashPayload(record.payload)) !== record.payloadHash) {
        const error = new DataError('Stored bill does not match its hash: it was edited after issue');
        const updated = await this.#update(record, { state: 'REJECTED', lastError: error.message, leaseUntil: undefined });
        await this.#audit(record.tenantId, record.id, 'tamper', undefined, { number: record.number });
        this.#log.error({ ...ctx }, error.message);
        if (updated) this.#events.emit('rejected', updated, error);
        return 'rejected';
      }

      if (record.kind === 'RETURN') {
        const original = record.refId ? await this.#storage.get(record.refId) : null;
        if (original?.state !== 'SYNCED') {
          await this.#park(record);
          return 'waiting';
        }
      }

      let credentials: Credentials;
      try {
        credentials = await this.#credentials(record.tenantId);
      } catch (error) {
        // The resolver is host code and its error may quote a secret: pass on a masked copy only.
        const reason = error instanceof Error ? error.message : String(error);
        const safe = new ConfigError(
          `Could not resolve IRD credentials for tenant ${record.tenantId}: ${this.#redactor.redact(reason) as string}`,
        );
        this.#log.error({ ...ctx, err: safe }, 'could not resolve credentials');
        await this.#update(record, {
          leaseUntil: undefined,
          nextAttemptAt: new Date(this.#now().getTime() + this.#sync.intervalMs),
          lastError: 'Could not resolve credentials',
        });
        this.#workerError(safe);
        return 'skipped';
      }

      const sentAt = this.#now();
      const sendCtx = { sentAt, isRealtime: sentAt.getTime() - record.issuedAt.getTime() <= this.#sync.realtimeWindowMs };
      const payload = record.payload;
      this.#log.debug(ctx, 'sending');
      const result: SendResult = isReturnPayload(payload)
        ? await this.#client.sendReturn(toWireReturn(payload, credentials, sendCtx))
        : await this.#client.sendBill(toWireBill(payload, credentials, sendCtx));
      return await this.#settle(record, result, sentAt, ctx);
    } catch (error) {
      // Storage failed mid-way. The lease expires and another pass picks the record up.
      this.#log.error({ ...ctx, err: error }, 'worker error');
      this.#workerError(error);
      return 'skipped';
    }
  }

  async #settle(record: OutboxRecord, result: SendResult, sentAt: Date, ctx: object): Promise<Outcome> {
    const base: RecordPatch = { leaseUntil: undefined, lastAttemptAt: sentAt };

    if (result.ok) {
      const updated = await this.#update(record, {
        ...base,
        state: 'SYNCED',
        syncedAt: this.#now(),
        attempts: record.attempts + 1,
        lastResponseCode: result.irdCode,
        lastError: undefined,
      });
      this.#markOnline();
      if (!updated) return 'skipped';
      this.#log.info({ ...ctx, irdCode: result.irdCode, duplicate: result.duplicate }, 'synced');
      await this.#audit(record.tenantId, record.id, 'sync', undefined, { irdCode: result.irdCode, duplicate: result.duplicate });
      this.#events.emit('synced', updated);
      if (record.kind === 'BILL') await this.#wakeReturns(record.tenantId, record.id);
      return 'synced';
    }

    const error = result.error;
    if (error instanceof TransientError && error.noResponse) {
      // Probably offline. Not counted as an attempt: the record keeps its place in line.
      await this.#update(record, { ...base, lastError: error.message });
      this.#markOffline(error);
      this.#log.warn({ ...ctx, reason: error.reason }, 'no response from CBMS');
      return 'offline';
    }
    this.#markOnline();
    const irdCode = error.irdCode === undefined ? {} : { lastResponseCode: error.irdCode };

    if (error instanceof AuthError) {
      const updated = await this.#update(record, {
        ...base,
        ...irdCode,
        state: 'PAUSED_AUTH',
        attempts: record.attempts + 1,
        lastError: error.message,
      });
      const first = !this.#paused.has(record.tenantId);
      this.#paused.add(record.tenantId);
      if (first) {
        this.#log.error({ ...ctx }, 'IRD rejected the credentials; tenant paused');
        await this.#audit(record.tenantId, record.id, 'auth-failed');
        this.#events.emit('authFailed', record.tenantId, error);
      }
      return updated ? 'paused' : 'skipped';
    }

    if (error instanceof DataError) {
      const updated = await this.#update(record, {
        ...base,
        ...irdCode,
        state: 'REJECTED',
        attempts: record.attempts + 1,
        lastError: error.message,
      });
      this.#log.error({ ...ctx, irdCode: error.irdCode }, 'rejected by CBMS');
      await this.#audit(record.tenantId, record.id, 'reject', undefined, { irdCode: error.irdCode ?? null });
      if (updated) this.#events.emit('rejected', updated, error);
      return 'rejected';
    }

    // TransientError with a response (103, 5xx, odd reply) or NeedsOriginal although the original
    // is synced here: count it and back off.
    const attempts = record.attempts + 1;
    if (attempts >= this.#sync.maxAttempts) {
      const updated = await this.#update(record, { ...base, ...irdCode, state: 'FAILED', attempts, lastError: error.message });
      this.#log.error({ ...ctx, irdCode: error.irdCode }, 'giving up after max attempts');
      await this.#audit(record.tenantId, record.id, 'fail', undefined, { attempts });
      if (updated) this.#events.emit('failed', updated, error as CbmsError);
      return 'failed';
    }
    const nextAttemptAt = new Date(this.#now().getTime() + this.#backoff(attempts));
    const updated = await this.#update(record, {
      ...base,
      ...irdCode,
      state: 'RETRYING',
      attempts,
      nextAttemptAt,
      lastError: error.message,
    });
    this.#log.warn({ ...ctx, irdCode: error.irdCode, nextAttemptAt }, 'will retry');
    if (updated) this.#events.emit('retrying', updated, error as CbmsError, nextAttemptAt);
    return 'retrying';
  }

  #backoff(attempts: number): number {
    const schedule = this.#sync.backoffMs;
    const base = schedule[Math.min(attempts - 1, schedule.length - 1)]!;
    return Math.round(base * (0.8 + 0.4 * this.#random()));
  }

  /** Updates a record the worker leased. Returns null if someone else changed it first. */
  async #update(record: OutboxRecord, patch: RecordPatch): Promise<OutboxRecord | null> {
    try {
      return await this.#storage.update(record.id, patch, record.version);
    } catch (error) {
      if (error instanceof VersionConflictError) {
        this.#log.warn({ tenantId: record.tenantId, recordId: record.id }, 'record changed by another worker; skipping');
        return null;
      }
      throw error;
    }
  }

  /** Parks a return until its original syncs, then re-checks so a sync in between is not missed. */
  async #park(record: OutboxRecord): Promise<void> {
    const parked = await this.#update(record, { state: 'WAITING_ORIGINAL', leaseUntil: undefined });
    if (!parked) return;
    this.#events.emit('waitingOriginal', parked);
    const original = parked.refId ? await this.#storage.get(parked.refId) : null;
    if (original?.state === 'SYNCED') await this.#promote(parked);
  }

  async #promote(record: OutboxRecord): Promise<void> {
    if (record.state !== 'WAITING_ORIGINAL') return;
    try {
      await this.#storage.update(record.id, { state: 'PENDING', nextAttemptAt: this.#now() }, record.version);
    } catch (error) {
      if (!(error instanceof VersionConflictError)) throw error;
    }
  }

  async #wakeReturns(tenantId: string, originalId: string): Promise<void> {
    for (const r of await this.#storage.findReturnsOf(tenantId, originalId)) await this.#promote(r);
  }

  /** Safety net: returns still waiting although their original is synced. */
  async #promoteOrphanedReturns(tenantId: string): Promise<void> {
    try {
      for (const r of await this.#storage.findByState(tenantId, 'WAITING_ORIGINAL', 100)) {
        const original = r.refId ? await this.#storage.get(r.refId) : null;
        if (original?.state === 'SYNCED') await this.#promote(r);
      }
    } catch (error) {
      this.#workerError(error);
    }
  }

  /**
   * Storage is the source of truth, so a pause set by another instance (or before a restart) is
   * honoured, and a resume done elsewhere is noticed. #paused only stops authFailed firing twice.
   */
  async #isPaused(tenantId: string): Promise<boolean> {
    const paused = (await this.#storage.findByState(tenantId, 'PAUSED_AUTH', 1)).length > 0;
    if (!paused) this.#paused.delete(tenantId);
    return paused;
  }

  async #checkBacklog(tenantId: string): Promise<void> {
    try {
      const status = await this.status(tenantId);
      const now = this.#now().getTime();
      const reasons: BacklogReason[] = [];
      if (status.oldestUnsyncedAt !== undefined && now - status.oldestUnsyncedAt.getTime() > this.#sync.backlogAgeMs) {
        reasons.push('age');
      }
      if (status.unsynced > this.#sync.backlogThreshold) reasons.push('count');
      if (reasons.length === 0) {
        this.#backlogNotifiedAt.delete(tenantId);
        return;
      }
      const last = this.#backlogNotifiedAt.get(tenantId);
      if (last !== undefined && now - last < this.#sync.backlogAgeMs) return;
      this.#backlogNotifiedAt.set(tenantId, now);
      this.#log.warn({ tenantId, reasons, unsynced: status.unsynced, oldestUnsyncedAt: status.oldestUnsyncedAt }, 'sync backlog');
      this.#events.emit('backlog', tenantId, status, reasons);
    } catch (error) {
      this.#workerError(error);
    }
  }

  async #sendNow(record: OutboxRecord): Promise<OutboxRecord> {
    let leased: OutboxRecord | null = null;
    try {
      leased = await this.#update(record, { leaseUntil: new Date(this.#now().getTime() + this.#sync.leaseMs) });
    } catch (error) {
      this.#workerError(error);
    }
    if (leased) await this.#process(leased);
    return (await this.#storage.get(record.id)) ?? record;
  }

  #markOffline(error: TransientError): void {
    if (this.#offlineSince) return;
    this.#offlineSince = this.#now();
    this.#events.emit('offline', error);
  }

  #markOnline(): void {
    if (!this.#offlineSince) return;
    this.#offlineSince = undefined;
    this.#events.emit('online');
  }

  /** When the BS calendar runs out. Bills dated after lastSupportedBs are refused. */
  calendarStatus(): CalendarStatus {
    return calendarStatus(this.#calendar, this.#now());
  }

  /**
   * Warns once at startup and then at most once a day while the calendar has calendarWarningDays
   * or fewer days left. Goes to the configured logger, or to a Node process warning without one.
   */
  #checkCalendar(startup: boolean): void {
    let status: CalendarStatus;
    try {
      status = this.calendarStatus();
    } catch (error) {
      this.#workerError(error);
      return;
    }
    if (status.daysLeft > this.#calendarWarningDays) return;
    const now = this.#now().getTime();
    if (!startup && this.#calendarWarnedAt !== undefined && now - this.#calendarWarnedAt < DAY_MS) return;
    this.#calendarWarnedAt = now;
    const message =
      status.daysLeft === 0
        ? `The BS calendar ended on ${status.lastSupportedBs} (${status.lastSupportedAd} AD): new bills are refused. Add the next year's month lengths with config.calendar.`
        : `The BS calendar ends on ${status.lastSupportedBs} (${status.lastSupportedAd} AD), ${status.daysLeft} day(s) left. After that, bills are refused until the next year's month lengths are added with config.calendar.`;
    if (this.#config.logger) {
      this.#log.warn({ ...status }, message);
    } else if (startup && !warnedCalendarEnds.has(status.lastSupportedAd)) {
      warnedCalendarEnds.add(status.lastSupportedAd);
      globalThis.process?.emitWarning?.(message, { code: 'CBMS_CALENDAR_EXPIRING' });
    }
    this.#events.emit('calendarExpiring', status);
  }

  // Operations

  /** Sends a FAILED or REJECTED record again, from attempt zero. */
  async retry(id: string, actor?: string): Promise<OutboxRecord> {
    for (let attempt = 0; ; attempt++) {
      const record = await this.#storage.get(id);
      if (!record) throw new NotFoundError(`Record ${id} not found`);
      if (record.state !== 'FAILED' && record.state !== 'REJECTED') {
        throw new ValidationError(`Only FAILED or REJECTED records can be retried; ${record.number} is ${record.state}`);
      }
      try {
        const updated = await this.#storage.update(
          id,
          { state: 'PENDING', attempts: 0, nextAttemptAt: this.#now(), lastError: undefined, leaseUntil: undefined },
          record.version,
        );
        await this.#audit(record.tenantId, id, 'retry', actor, { previousState: record.state });
        return updated;
      } catch (error) {
        if (!(error instanceof VersionConflictError) || attempt >= RESERVE_RETRIES) throw error;
      }
    }
  }

  /**
   * Call after the tenant's IRD credentials are fixed. Moves every PAUSED_AUTH record back to
   * PENDING and lets the worker send for this tenant again. Returns how many were resumed.
   */
  async resumeTenant(tenantId: string = this.#defaultTenant, actor?: string): Promise<number> {
    let resumed = 0;
    for (;;) {
      const batch = await this.#storage.findByState(tenantId, 'PAUSED_AUTH', 100);
      if (batch.length === 0) break;
      for (const r of batch) {
        try {
          await this.#storage.update(r.id, { state: 'PENDING', nextAttemptAt: this.#now(), lastError: undefined }, r.version);
          resumed++;
        } catch (error) {
          if (!(error instanceof VersionConflictError)) throw error;
        }
      }
    }
    this.#paused.delete(tenantId);
    await this.#audit(tenantId, undefined, 'resume', actor, { resumed });
    this.#log.info({ tenantId, resumed }, 'tenant resumed');
    return resumed;
  }

  /**
   * Tell the SDK the tenant's IRD credentials were changed (for example in your vault): writes an
   * audit entry and resumes the tenant if it was paused. Returns how many bills were resumed.
   * Changes the SDK notices by itself are audited too, but only while the process is running.
   */
  async credentialsChanged(tenantId: string = this.#defaultTenant, actor?: string): Promise<number> {
    this.#credentialPrints.delete(tenantId);
    await this.#audit(tenantId, undefined, 'credentials-changed', actor, { source: 'host' });
    this.#events.emit('credentialsChanged', tenantId, 'host');
    return this.#paused.has(tenantId) || (await this.#storage.findByState(tenantId, 'PAUSED_AUTH', 1)).length > 0
      ? this.resumeTenant(tenantId, actor)
      : 0;
  }

  /** Counts a print. The first print is the original; later ones must say "Copy of original - n". */
  async markPrinted(id: string, actor?: string): Promise<PrintResult> {
    for (let attempt = 0; ; attempt++) {
      const record = await this.#storage.get(id);
      if (!record) throw new NotFoundError(`Record ${id} not found`);
      const printCount = record.printCount + 1;
      try {
        await this.#storage.update(id, { printCount }, record.version);
      } catch (error) {
        if (!(error instanceof VersionConflictError) || attempt >= RESERVE_RETRIES) throw error;
        continue;
      }
      await this.#audit(record.tenantId, id, 'print', actor, { printCount });
      return { printCount, label: printCount === 1 ? null : `Copy of original - ${printCount - 1}` };
    }
  }

  get(id: string): Promise<OutboxRecord | null> {
    return this.#storage.get(id);
  }

  auditLog(tenantId: string = this.#defaultTenant, recordId?: string): AsyncIterable<AuditEntry> {
    return this.#storage.listAudit(tenantId, recordId);
  }

  async status(tenantId: string = this.#defaultTenant): Promise<TenantStatus> {
    const stats = await this.#storage.stats(tenantId);
    const c = stats.counts;
    const status: TenantStatus = {
      tenantId,
      pending: c.PENDING,
      retrying: c.RETRYING,
      waitingOriginal: c.WAITING_ORIGINAL,
      pausedAuth: c.PAUSED_AUTH,
      synced: c.SYNCED,
      failed: c.FAILED,
      rejected: c.REJECTED,
      unsynced: c.PENDING + c.RETRYING + c.WAITING_ORIGINAL + c.PAUSED_AUTH,
      offline: this.#offlineSince !== undefined,
    };
    if (stats.oldestUnsyncedAt) status.oldestUnsyncedAt = stats.oldestUnsyncedAt;
    if (stats.lastSyncedAt) status.lastSyncAt = stats.lastSyncedAt;
    return status;
  }

  /**
   * For a /health endpoint. down: credentials rejected, or offline longer than backlogAgeMs.
   * degraded: offline, failed or rejected bills, or a backlog. ok: none of those.
   */
  async health(tenantId: string = this.#defaultTenant): Promise<Health> {
    const s = await this.status(tenantId);
    const now = this.#now().getTime();
    const offlineFor = this.#offlineSince ? now - this.#offlineSince.getTime() : 0;
    if (s.pausedAuth > 0 || offlineFor > this.#sync.backlogAgeMs) return 'down';
    const old = s.oldestUnsyncedAt !== undefined && now - s.oldestUnsyncedAt.getTime() > this.#sync.backlogAgeMs;
    if (s.offline || s.failed > 0 || s.rejected > 0 || s.unsynced > this.#sync.backlogThreshold || old) return 'degraded';
    return 'ok';
  }

  // Helpers

  #prepareContext(sellerPan: string, now: Date): PrepareContext {
    const c = this.#config;
    return {
      sellerPan,
      now,
      calendar: this.#calendar,
      rates: c.rates ?? DEFAULT_RATES,
      ...(c.policy ? { policy: c.policy } : {}),
      ...(c.payload ? { payload: c.payload } : {}),
    };
  }

  async #credentials(tenantId: string): Promise<Credentials> {
    const credentials = await this.#resolveCredentials(tenantId);
    if (!credentials?.username || !credentials.password || !credentials.sellerPan) {
      throw new ConfigError(`Incomplete IRD credentials for tenant ${tenantId}`);
    }
    this.#redactor.add(credentials.password);
    await this.#noticeCredentialChange(tenantId, credentials);
    return credentials;
  }

  /**
   * Compares the credentials with those this process last saw for the tenant (hashes in memory,
   * never stored). On a change: an audit entry naming the changed fields, a credentialsChanged
   * event, and a paused tenant is resumed.
   */
  async #noticeCredentialChange(tenantId: string, credentials: Credentials): Promise<void> {
    const prints = {
      username: await sha256Hex(credentials.username),
      password: await sha256Hex(credentials.password),
      sellerPan: await sha256Hex(credentials.sellerPan),
    };
    const before = this.#credentialPrints.get(tenantId);
    this.#credentialPrints.set(tenantId, prints);
    if (!before) return;
    const fields = (['username', 'password', 'sellerPan'] as const).filter((k) => before[k] !== prints[k]);
    if (fields.length === 0) return;
    this.#log.info({ tenantId, fields: fields.join(',') }, 'IRD credentials changed');
    await this.#audit(tenantId, undefined, 'credentials-changed', undefined, { source: 'detected', fields: fields.join(',') });
    this.#events.emit('credentialsChanged', tenantId, 'detected');
    if (this.#paused.has(tenantId)) await this.resumeTenant(tenantId, 'sdk: credentials changed');
  }

  /** A paused tenant is not sent to, so look at its credentials every credentialsCheckMs instead. */
  async #recheckPausedCredentials(): Promise<void> {
    const now = this.#now().getTime();
    for (const tenantId of [...this.#paused]) {
      const last = this.#credentialsCheckedAt.get(tenantId) ?? 0;
      if (now - last < this.#sync.credentialsCheckMs) continue;
      this.#credentialsCheckedAt.set(tenantId, now);
      try {
        await this.#credentials(tenantId);
      } catch (error) {
        this.#workerError(error);
      }
    }
  }

  async #reserveNumber(tenantId: string, series: string, fiscalYear: string): Promise<string> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,19}$/.test(series)) {
      throw new ValidationError(`Not a numbering series: ${JSON.stringify(series)}`, [
        { path: 'series', message: 'Letters, digits, - and _, at most 20 characters' },
      ]);
    }
    const sequence = await this.#storage.nextSequence(tenantId, `${series}|${fiscalYear}`);
    return (this.#config.numbering?.format ?? defaultNumberFormat)({ series, fiscalYear, sequence });
  }

  async #issued(record: OutboxRecord, actor: string | undefined): Promise<void> {
    await this.#audit(record.tenantId, record.id, 'issue', actor, {
      kind: record.kind,
      number: record.number,
      fiscalYear: record.fiscalYear,
      grandTotal: record.grandTotal,
    });
    this.#log.info({ tenantId: record.tenantId, recordId: record.id, number: record.number }, 'issued');
    this.#events.emit('issued', record);
  }

  /** Writes an audit entry. A failure is reported but never undoes or blocks a stored bill. */
  async #audit(
    tenantId: string,
    recordId: string | undefined,
    action: AuditAction,
    actor?: string,
    detail?: AuditEntry['detail'],
  ): Promise<void> {
    const entry: AuditEntry = { id: this.#ulid(), at: this.#now(), tenantId, action };
    if (recordId !== undefined) entry.recordId = recordId;
    if (actor !== undefined) entry.actor = actor;
    if (detail !== undefined) entry.detail = detail;
    try {
      await this.#storage.appendAudit(entry);
    } catch (error) {
      this.#log.error({ tenantId, recordId, action, err: error }, 'audit write failed');
      this.#workerError(error);
    }
  }

  /** Gives back a credit note's reservation on its original after the note failed to store. */
  async #releaseReservation(originalId: string, note: Computation): Promise<void> {
    for (let attempt = 0; attempt <= RESERVE_RETRIES; attempt++) {
      const original = await this.#storage.get(originalId);
      if (!original?.returned) return;
      try {
        await this.#storage.update(originalId, { returned: subtractReturned(original.returned, note) }, original.version);
        return;
      } catch (error) {
        if (!(error instanceof VersionConflictError)) throw error;
      }
    }
    this.#log.error({ recordId: originalId }, 'could not release a credit note reservation');
  }

  #workerError(error: unknown): void {
    this.#events.emit('workerError', error);
  }

  #assertOpen(): void {
    if (this.#closed) throw new ConfigError('This Cbms instance is closed');
  }
}

/** "INV-83/84-000123": series, the fiscal year's two short years, a six-digit sequence. */
export function defaultNumberFormat({ series, fiscalYear, sequence }: NumberParts): string {
  const start = fiscalYearStart(fiscalYear);
  const short = (y: number) => String(y % 100).padStart(2, '0');
  return `${series}-${short(start)}/${short(start + 1)}-${String(sequence).padStart(6, '0')}`;
}

function fiscalYearOfDate(at: Date, calendar: BsCalendar): string {
  return fiscalYearOf(bsDateOf(at, calendar));
}

/**
 * With a series, the number comes later: validate the rest with a stand-in. Giving both a
 * number and a series is refused, since it is unclear which one is meant.
 */
function withPlaceholder(input: unknown, field: 'invoiceNumber' | 'creditNoteNumber', series: string | undefined): unknown {
  if (series === undefined || input === null || typeof input !== 'object') return input;
  if ((input as Record<string, unknown>)[field] !== undefined) {
    throw new ValidationError(`Give either ${field} or a numbering series, not both`, [{ path: field, message: 'Leave out when using a series' }]);
  }
  return { ...(input as object), [field]: '0' };
}

function resolveCalendar(option: CbmsConfig['calendar']): BsCalendar {
  if (option === undefined) return defaultCalendar;
  if ('extraYears' in option) return extendCalendar(option.extraYears);
  return option;
}

function toOriginalBill(record: OutboxRecord): OriginalBill {
  if (isReturnPayload(record.payload)) throw new DataError(`Record ${record.id} is not a bill`);
  const bill: OriginalBill = {
    number: record.number,
    issuedAt: record.issuedAt,
    buyerPan: record.payload.buyer_pan,
    buyerName: record.payload.buyer_name,
    lines: record.lines,
    grandTotal: record.grandTotal,
  };
  if (record.returned) bill.returned = record.returned;
  return bill;
}

