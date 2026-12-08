import type { AuthError, CalendarStatus, CbmsError, OutboxRecord, TransientError } from '@cbms-local/cbms-core';
import type { TenantStatus } from './types.js';

export interface CbmsEvents {
  /** Written to the outbox. */
  issued: [record: OutboxRecord];
  /** In CBMS: code 200, or 101 duplicate on the bill endpoint. */
  synced: [record: OutboxRecord];
  /** A transient error; the next try is scheduled. */
  retrying: [record: OutboxRecord, error: CbmsError, nextAttemptAt: Date];
  /** Gave up after maxAttempts. Needs `cbms.retry(id)`. */
  failed: [record: OutboxRecord, error: CbmsError];
  /** The IRD refused the data (102, 104) or the stored bill was edited. */
  rejected: [record: OutboxRecord, error: CbmsError];
  /** A return parked until its original bill syncs. */
  waitingOriginal: [record: OutboxRecord];
  /** Code 100. The tenant is paused until `cbms.resumeTenant(tenantId)`. */
  authFailed: [tenantId: string, error: AuthError];
  /**
   * 'age': the oldest unsynced bill was issued more than backlogAgeMs ago. 'count': more than
   * backlogThreshold unsynced. Repeats every backlogAgeMs while it lasts.
   */
  backlog: [tenantId: string, status: TenantStatus, reasons: BacklogReason[]];
  /** The tenant's IRD credentials changed: noticed by the SDK, or reported with credentialsChanged(). */
  credentialsChanged: [tenantId: string, source: 'detected' | 'host'];
  /** The BS calendar ends within calendarWarningDays. At startup, then at most once a day. */
  calendarExpiring: [status: CalendarStatus];
  /** No response from CBMS. Bills stay pending; sending resumes by itself. */
  offline: [error: TransientError];
  online: [];
  /** Something unexpected in the worker (storage down, a listener threw, ...). */
  workerError: [error: unknown];
}

export type BacklogReason = 'age' | 'count';

type Listener<A extends unknown[]> = (...args: A) => void;

/** Tiny typed emitter. A throwing listener is reported, never allowed to break the caller. */
export class Emitter<E extends { [K in keyof E]: unknown[] }> {
  readonly #listeners = new Map<keyof E, Set<Listener<never>>>();
  readonly #onListenerError: (error: unknown) => void;

  constructor(onListenerError: (error: unknown) => void) {
    this.#onListenerError = onListenerError;
  }

  on<K extends keyof E>(event: K, listener: Listener<E[K]>): () => void {
    let set = this.#listeners.get(event);
    if (!set) this.#listeners.set(event, (set = new Set()));
    set.add(listener as Listener<never>);
    return () => this.off(event, listener);
  }

  off<K extends keyof E>(event: K, listener: Listener<E[K]>): void {
    this.#listeners.get(event)?.delete(listener as Listener<never>);
  }

  emit<K extends keyof E>(event: K, ...args: E[K]): void {
    for (const listener of [...(this.#listeners.get(event) ?? [])]) {
      try {
        (listener as Listener<E[K]>)(...args);
      } catch (error) {
        this.#onListenerError(error);
      }
    }
  }
}
