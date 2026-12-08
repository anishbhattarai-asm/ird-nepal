import type { CbmsClient } from '@cbms-local/cbms-client';
import type {
  BsCalendar,
  CbmsStorage,
  Credentials,
  CredentialsResolver,
  ExtraBsYears,
  PayloadOptions,
  RateTable,
  ValidationPolicy,
} from '@cbms-local/cbms-core';
import type { Logger } from './logger.js';

export interface SyncOptions {
  /**
   * inline: send during issue* (the outbox write still happens first); the background worker
   * also runs, for bills that could not be sent then.
   * background (default): a timer in this process.
   * external: call `cbms.syncOnce()` from your own cron or queue.
   */
  mode?: 'inline' | 'background' | 'external';
  /** Background tick interval. Default 5000. */
  intervalMs?: number;
  /** Transient failures before a record becomes FAILED. Default 50 (about a day). */
  maxAttempts?: number;
  /** Requests in flight per tenant. Default 2. */
  concurrencyPerTenant?: number;
  /** Tenants served in parallel within a tick. Default 4. */
  parallelTenants?: number;
  /** Most records sent per tenant per tick, so a backlog drains in steps. Default 100. */
  maxPerTenantPerTick?: number;
  /** isrealtime is true when sent within this long of issue. Default 300000 (5 min). */
  realtimeWindowMs?: number;
  /** How long a worker holds a record while sending. Default 60000. */
  leaseMs?: number;
  /** Delay before attempt n+1, by n. The last entry repeats. Jitter of +/-20% is added. */
  backoffMs?: readonly number[];
  /** Emit `backlog` above this many unsynced records. Default 100. */
  backlogThreshold?: number;
  /**
   * Emit `backlog` when the oldest unsynced bill was issued longer ago than this. Default 1800000 (30 min).
   * This is what catches bills stuck offline, since a send with no response is not counted as an attempt.
   */
  backlogAgeMs?: number;
  /** How often to look at a paused tenant's credentials for a change. Default 60000. */
  credentialsCheckMs?: number;
}

export interface CbmsConfig {
  env: 'sandbox' | 'live';
  /** Required for 'sandbox'. Points at the mock server in tests. */
  baseUrl?: string;
  storage: CbmsStorage;
  /** One login, or a function that looks up each tenant's login (e.g. from your vault). */
  credentials: Credentials | CredentialsResolver;
  /** Tenant for inputs that name none. Default 'default'. */
  defaultTenantId?: string;
  rates?: RateTable;
  /**
   * The BS calendar. Leave out for the bundled one (BS 2000 to 2083). To add a year as soon as the
   * official calendar is published, without an SDK release: `{ extraYears: { 2084: [31, 31, ...] } }`.
   */
  calendar?: BsCalendar | { extraYears: ExtraBsYears };
  /** Start warning (`calendarExpiring` event and a log line) this many days before the calendar ends. Default 60. */
  calendarWarningDays?: number;
  /** Bill numbers from `numbering.next()` and `issueInvoice(input, { series })`. */
  numbering?: { format?: (parts: NumberParts) => string };
  policy?: ValidationPolicy;
  payload?: PayloadOptions;
  /** See CbmsClientOptions.returnCode101. */
  returnCode101?: 'needsOriginal' | 'duplicate';
  sync?: SyncOptions;
  http?: { timeoutMs?: number; fetch?: typeof fetch };
  logger?: Logger;
  /** Replace the HTTP client (tests, custom transports). */
  client?: CbmsClient;
  /** Clock and randomness, for tests. */
  now?: () => Date;
  random?: () => number;
}

export interface TenantStatus {
  tenantId: string;
  pending: number;
  retrying: number;
  waitingOriginal: number;
  pausedAuth: number;
  synced: number;
  failed: number;
  rejected: number;
  /** pending + retrying + waitingOriginal + pausedAuth. */
  unsynced: number;
  oldestUnsyncedAt?: Date;
  lastSyncAt?: Date;
  /** This process last got no response from CBMS. */
  offline: boolean;
}

export type Health = 'ok' | 'degraded' | 'down';

export interface SyncReport {
  attempted: number;
  synced: number;
  retrying: number;
  failed: number;
  rejected: number;
  waiting: number;
  paused: number;
  /** The tick stopped early because CBMS did not respond. */
  offline: boolean;
}

export interface PrintResult {
  printCount: number;
  /** null on the first print; "Copy of original - n" on reprints. */
  label: string | null;
}

export interface NumberParts {
  series: string;
  fiscalYear: string;
  /** 1, 2, 3, ... per tenant, series and fiscal year. */
  sequence: number;
}

export interface IssueOptions {
  /**
   * Number the bill from this series (e.g. "INV") instead of passing invoiceNumber /
   * creditNoteNumber. The number is taken only after the bill passes validation.
   */
  series?: string;
}
