/** An amount in paisa (100 paisa = 1 rupee). Always a safe integer, never a float. */
export type Paisa = number;

/** An exact fraction. Used so that 0.13 means 13/100, not the nearest binary float. */
export interface Ratio {
  readonly num: bigint;
  readonly den: bigint;
}

const DECIMAL = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i;

/**
 * The exact value of a number as written in its shortest decimal form:
 * `toRatio(0.13)` is 13/100 and `toRatio(1.5)` is 15/10.
 * Throws a RangeError for NaN, Infinity, or more than `maxDecimals` decimal places.
 */
export function toRatio(value: number, maxDecimals = 9): Ratio {
  if (!Number.isFinite(value)) throw new RangeError(`Not a finite number: ${value}`);
  const match = DECIMAL.exec(String(value));
  if (!match) throw new RangeError(`Cannot read number: ${value}`);
  const [, sign, int = '0', frac = '', exp = '0'] = match;
  let digits = int + frac;
  let scale = frac.length - Number(exp);
  if (scale < 0) {
    digits += '0'.repeat(-scale);
    scale = 0;
  }
  // Drop trailing zeros so 1.50 and 1.5 read the same.
  while (scale > 0 && digits.endsWith('0')) {
    digits = digits.slice(0, -1);
    scale--;
  }
  if (scale > maxDecimals) throw new RangeError(`${value} has more than ${maxDecimals} decimal places`);
  const num = BigInt(digits) * (sign === '-' ? -1n : 1n);
  return { num, den: 10n ** BigInt(scale) };
}

/** num / den rounded half away from zero (half-up for positive amounts). */
export function divRound(num: bigint, den: bigint): bigint {
  if (den <= 0n) throw new RangeError('Denominator must be positive');
  if (num < 0n) return -divRound(-num, den);
  return (2n * num + den) / (2n * den);
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function toSafe(value: bigint): Paisa {
  if (value > MAX_SAFE || value < -MAX_SAFE) throw new RangeError('Amount is too large');
  return Number(value);
}

export function isPaisa(value: unknown): value is Paisa {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

export function assertPaisa(value: number, field = 'amount'): asserts value is Paisa {
  if (!isPaisa(value)) throw new RangeError(`${field} must be a whole number of paisa, got ${value}`);
}

/** amount x factor, rounded half-up to the paisa. `multiplyRound(1150, 0.13)` is 150 (149.5 rounds up). */
export function multiplyRound(amount: Paisa, factor: number): Paisa {
  assertPaisa(amount);
  const r = toRatio(factor);
  return toSafe(divRound(BigInt(amount) * r.num, r.den));
}

/** Rupees as a JS number with at most 2 decimals, for the IRD payload. */
export function paisaToRupees(amount: Paisa): number {
  assertPaisa(amount);
  return amount / 100;
}

/** `rupeesToPaisa(12.5)` is 1250. Throws if the value has more than 2 decimal places. */
export function rupeesToPaisa(rupees: number): Paisa {
  const r = toRatio(rupees, 2);
  return toSafe((r.num * 100n) / r.den);
}

/** `formatRupees(123450)` is "1234.50". */
export function formatRupees(amount: Paisa): string {
  assertPaisa(amount);
  const sign = amount < 0 ? '-' : '';
  const abs = Math.abs(amount);
  return `${sign}${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/**
 * Splits `total` across `weights` in proportion, rounding each share half-up.
 * The last share absorbs the rounding remainder, so the shares always add up to `total` exactly.
 */
export function allocate(total: Paisa, weights: readonly Paisa[]): Paisa[] {
  assertPaisa(total, 'total');
  if (total === 0) return weights.map(() => 0);
  if (weights.length === 0) throw new RangeError('Nothing to allocate to');
  let sum = 0n;
  for (const w of weights) {
    assertPaisa(w, 'weight');
    if (w < 0) throw new RangeError('Weights must not be negative');
    sum += BigInt(w);
  }
  if (sum === 0n) throw new RangeError('Cannot allocate across lines worth zero');
  const shares: Paisa[] = [];
  let used = 0n;
  for (let i = 0; i < weights.length - 1; i++) {
    const share = divRound(BigInt(total) * BigInt(weights[i]!), sum);
    shares.push(toSafe(share));
    used += share;
  }
  shares.push(toSafe(BigInt(total) - used));
  return shares;
}

const QTY_SCALE = 1_000_000n;

/** Quantity in millionths, so quantities can be added and compared exactly. Max 6 decimal places. */
export function qtyToMicro(qty: number): number {
  const r = toRatio(qty, 6);
  return toSafe((r.num * QTY_SCALE) / r.den);
}

export function microToQty(micro: number): number {
  return micro / Number(QTY_SCALE);
}
