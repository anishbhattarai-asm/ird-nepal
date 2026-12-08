import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  allocate,
  divRound,
  formatRupees,
  multiplyRound,
  paisaToRupees,
  qtyToMicro,
  rupeesToPaisa,
  toRatio,
} from '../src/money.js';

describe('toRatio', () => {
  it('reads the decimal a person wrote, not the binary float', () => {
    expect(toRatio(0.13)).toEqual({ num: 13n, den: 100n });
    expect(toRatio(1.5)).toEqual({ num: 15n, den: 10n });
    expect(toRatio(2)).toEqual({ num: 2n, den: 1n });
    expect(toRatio(-0.05)).toEqual({ num: -5n, den: 100n });
    expect(toRatio(1e21)).toEqual({ num: 10n ** 21n, den: 1n });
    expect(toRatio(1e-7, 9)).toEqual({ num: 1n, den: 10n ** 7n });
  });

  it('refuses NaN, Infinity and too many decimals', () => {
    expect(() => toRatio(Number.NaN)).toThrow(RangeError);
    expect(() => toRatio(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => toRatio(0.1234567, 6)).toThrow(/more than 6/);
  });
});

describe('divRound', () => {
  it('rounds half away from zero', () => {
    expect(divRound(5n, 2n)).toBe(3n);
    expect(divRound(7n, 2n)).toBe(4n);
    expect(divRound(1n, 3n)).toBe(0n);
    expect(divRound(2n, 3n)).toBe(1n);
    expect(divRound(-5n, 2n)).toBe(-3n);
  });
});

describe('multiplyRound', () => {
  it('rounds tax half-up to the paisa', () => {
    expect(multiplyRound(1150, 0.13)).toBe(150); // 149.5
    expect(multiplyRound(1149, 0.13)).toBe(149); // 149.37
    expect(multiplyRound(490566, 0.13)).toBe(63774); // 63773.58
  });

  it('stays exact on amounts far past where floats lose paisa', () => {
    // Rs 90 billion; amount * 0.13 as floats would already be off.
    expect(multiplyRound(9_000_000_000_000, 0.13)).toBe(1_170_000_000_000);
    expect(multiplyRound(9_007_199_254_740, 0.13)).toBe(1_170_935_903_116);
  });

  it('matches exact rational rounding for any amount and 2-decimal rate', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 2 ** 40 }), fc.integer({ min: 0, max: 99 }), (amount, pct) => {
        const got = multiplyRound(amount, pct / 100);
        const exact = (BigInt(amount) * BigInt(pct) * 2n + 100n) / 200n;
        return BigInt(got) === exact;
      }),
    );
  });
});

describe('rupees', () => {
  it('converts without float drift', () => {
    expect(rupeesToPaisa(0.29)).toBe(29); // 0.29 * 100 is 28.999999999999996 in floats
    expect(rupeesToPaisa(5837.74)).toBe(583774);
    expect(() => rupeesToPaisa(1.005)).toThrow(RangeError);
    expect(paisaToRupees(583774)).toBe(5837.74);
    expect(formatRupees(583774)).toBe('5837.74');
    expect(formatRupees(5)).toBe('0.05');
    expect(formatRupees(-150)).toBe('-1.50');
  });

  it('round-trips every paisa amount', () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 2 ** 50 }), (p) => rupeesToPaisa(paisaToRupees(p)) === p));
  });
});

describe('allocate', () => {
  it('spreads by value and the last line takes the remainder', () => {
    expect(allocate(10000, [500000, 30000])).toEqual([9434, 566]);
    expect(allocate(100, [1, 1, 1])).toEqual([33, 33, 34]);
    expect(allocate(0, [5, 5])).toEqual([0, 0]);
  });

  it('refuses to spread over nothing', () => {
    expect(() => allocate(10, [])).toThrow(RangeError);
    expect(() => allocate(10, [0, 0])).toThrow(RangeError);
  });

  it('always adds up exactly and never goes below zero when the discount fits', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 10_000_000 }), { minLength: 1, maxLength: 30 }), fc.double({ min: 0, max: 1, noNaN: true }), (weights, frac) => {
        const sum = weights.reduce((a, b) => a + b, 0);
        if (sum === 0) return true;
        const total = Math.floor(sum * frac);
        const shares = allocate(total, weights);
        expect(shares.reduce((a, b) => a + b, 0)).toBe(total);
        shares.slice(0, -1).forEach((s, i) => expect(s).toBeLessThanOrEqual(weights[i]!));
        shares.slice(0, -1).forEach((s) => expect(s).toBeGreaterThanOrEqual(0));
        return true;
      }),
    );
  });
});

describe('qtyToMicro', () => {
  it('turns quantities into exact integers', () => {
    expect(qtyToMicro(1.5)).toBe(1_500_000);
    expect(qtyToMicro(0.1) + qtyToMicro(0.2)).toBe(qtyToMicro(0.3));
    expect(() => qtyToMicro(0.0000001)).toThrow(RangeError);
  });
});
