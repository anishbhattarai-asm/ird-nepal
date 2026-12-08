export type CbmsErrorCode =
  | 'VALIDATION'
  | 'INVALID_PAN'
  | 'DUPLICATE_NUMBER'
  | 'RETURN_EXCEEDS_ORIGINAL'
  | 'BS_OUT_OF_RANGE'
  | 'AUTH'
  | 'DATA'
  | 'NEEDS_ORIGINAL'
  | 'TRANSIENT'
  | 'CONFIG'
  | 'VERSION_CONFLICT'
  | 'NOT_FOUND';

export interface ValidationIssue {
  /** Dotted path into the input, e.g. `lines.0.qty`. Empty for whole-input problems. */
  path: string;
  message: string;
}

interface ErrorOptions {
  retryable?: boolean;
  irdCode?: number;
  cause?: unknown;
}

/** Base class of every error the SDK throws or reports. */
export class CbmsError extends Error {
  readonly code: CbmsErrorCode;
  /** True when trying again later can succeed without anyone changing anything. */
  readonly retryable: boolean;
  /** The IRD response code (100 to 105) when the IRD sent one. */
  readonly irdCode?: number;

  constructor(code: CbmsErrorCode, message: string, options: ErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.code = code;
    this.retryable = options.retryable ?? false;
    if (options.irdCode !== undefined) this.irdCode = options.irdCode;
  }
}

/** Input rejected before anything is stored. Thrown synchronously by issue calls, never queued. */
export class ValidationError extends CbmsError {
  readonly issues: ValidationIssue[];

  constructor(message: string, issues: ValidationIssue[] = [], code: CbmsErrorCode = 'VALIDATION') {
    super(code, message);
    this.issues = issues;
  }
}

export class InvalidPanError extends ValidationError {
  constructor(message: string, issues: ValidationIssue[] = []) {
    super(message, issues, 'INVALID_PAN');
  }
}

export class DuplicateNumberError extends ValidationError {
  constructor(kind: 'BILL' | 'RETURN', number: string, fiscalYear: string) {
    const what = kind === 'BILL' ? 'Invoice' : 'Credit note';
    super(`${what} number ${number} already exists in fiscal year ${fiscalYear}`, [], 'DUPLICATE_NUMBER');
  }
}

export class ReturnExceedsOriginalError extends ValidationError {
  constructor(message: string, issues: ValidationIssue[] = []) {
    super(message, issues, 'RETURN_EXCEEDS_ORIGINAL');
  }
}

export class BsOutOfRangeError extends ValidationError {
  constructor(message: string) {
    super(message, [], 'BS_OUT_OF_RANGE');
  }
}

/** IRD code 100: username, password or PAN rejected. The tenant is paused until credentials change. */
export class AuthError extends CbmsError {
  constructor(message = 'IRD rejected the credentials (code 100)', options: ErrorOptions = {}) {
    super('AUTH', message, { irdCode: 100, ...options, retryable: false });
  }
}

/** IRD codes 102 and 104: the IRD will not take this bill as it is. Needs a person to look at it. */
export class DataError extends CbmsError {
  constructor(message: string, options: ErrorOptions = {}) {
    super('DATA', message, { ...options, retryable: false });
  }
}

/** A return the IRD cannot match to its original bill (code 105, and 101 on the return endpoint). */
export class NeedsOriginalError extends CbmsError {
  constructor(message: string, options: ErrorOptions = {}) {
    super('NEEDS_ORIGINAL', message, { ...options, retryable: true });
  }
}

export type TransientReason = 'network' | 'timeout' | 'http' | 'ird' | 'unexpected-response';

/** Network failure, timeout, HTTP 5xx or IRD code 103. Safe to retry. */
export class TransientError extends CbmsError {
  readonly reason: TransientReason;

  constructor(reason: TransientReason, message: string, options: ErrorOptions = {}) {
    super('TRANSIENT', message, { ...options, retryable: true });
    this.reason = reason;
  }

  /** True when no HTTP response arrived, which usually means the device is offline. */
  get noResponse(): boolean {
    return this.reason === 'network' || this.reason === 'timeout';
  }
}

export class ConfigError extends CbmsError {
  constructor(message: string, options: ErrorOptions = {}) {
    super('CONFIG', message, { ...options, retryable: false });
  }
}

/** Optimistic lock failed: someone else changed the record first. Read it again and retry. */
export class VersionConflictError extends CbmsError {
  constructor(id: string, expected: number) {
    super('VERSION_CONFLICT', `Record ${id} changed (expected version ${expected})`, { retryable: true });
  }
}

export class NotFoundError extends CbmsError {
  constructor(message: string) {
    super('NOT_FOUND', message);
  }
}

export function isCbmsError(value: unknown): value is CbmsError {
  return value instanceof CbmsError;
}
