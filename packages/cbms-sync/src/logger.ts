/** pino-compatible: `logger.info({ tenantId }, 'message')`. */
export interface Logger {
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

const noop = () => {};
export const silentLogger: Logger = { debug: noop, info: noop, warn: noop, error: noop };

const SECRET_KEYS = new Set(['password', 'username']);
const MASK = '[REDACTED]';

/**
 * Strips credentials from anything on its way to a log line: `password` and `username` keys
 * at any depth, and any known password text inside strings (e.g. an error message).
 */
export class Redactor {
  readonly #secrets = new Set<string>();

  /** Remembers a secret so it is masked wherever it appears. Ignores very short values. */
  add(secret: string | undefined): void {
    if (secret && secret.length >= 4) this.#secrets.add(secret);
  }

  redact(value: unknown, depth = 0): unknown {
    if (depth > 8) return '[DEPTH]';
    if (typeof value === 'string') return this.#maskText(value);
    if (value instanceof Date || value === null || typeof value !== 'object') return value;
    if (value instanceof Error) {
      const e = value as Error & { code?: unknown; irdCode?: unknown; reason?: unknown };
      return this.redact({ name: e.name, message: e.message, code: e.code, irdCode: e.irdCode, reason: e.reason }, depth + 1);
    }
    if (Array.isArray(value)) return value.map((v) => this.redact(v, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      out[key] = SECRET_KEYS.has(key.toLowerCase()) ? MASK : this.redact(v, depth + 1);
    }
    return out;
  }

  #maskText(text: string): string {
    let out = text;
    for (const secret of this.#secrets) if (out.includes(secret)) out = out.split(secret).join(MASK);
    return out;
  }
}

export function redactingLogger(inner: Logger, redactor: Redactor): Logger {
  const wrap =
    (level: keyof Logger) =>
    (obj: object, msg?: string): void => {
      try {
        inner[level](redactor.redact(obj) as object, msg === undefined ? undefined : (redactor.redact(msg) as string));
      } catch {
        // A broken logger must never break billing.
      }
    };
  return { debug: wrap('debug'), info: wrap('info'), warn: wrap('warn'), error: wrap('error') };
}
