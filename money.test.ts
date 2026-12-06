import { describe, expect, it } from 'vitest';
import { fmt, toCents } from './money';

describe('toCents', () => {
  it('combines whole dollars and quarter selection', () => {
    expect(toCents('37', 50)).toBe(3750);
    expect(toCents('0', 0)).toBe(0);
    expect(toCents('20', 0)).toBe(2000);
  });
  it('rejects decimals, negatives, non-quarter cents and huge values', () => {
    expect(toCents('3.5', 0)).toBeNull();
    expect(toCents('-5', 0)).toBeNull();
    expect(toCents('5', 10)).toBeNull();
    expect(toCents('99999999', 0)).toBeNull();
    expect(toCents('', 0)).toBeNull();
  });
});

describe('fmt', () => {
  it('formats with two decimals and explicit signs', () => {
    expect(fmt(3750)).toBe('$37.50');
    expect(fmt(1)).toBe('$0.01');
    expect(fmt(-1875, { signed: true })).toBe('-$18.75');
    expect(fmt(123456789, { signed: true })).toBe('+$1,234,567.89');
    expect(fmt(0, { signed: true })).toBe('$0.00');
    expect(fmt('-50')).toBe('-$0.50');
  });
});
