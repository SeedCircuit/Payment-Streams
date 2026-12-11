import { describe, expect, it } from 'vitest';
import { loopAmountToMinor } from './loopWallet.js';

describe('loopAmountToMinor', () => {
  it('reads Loop amounts as whole tokens', () => {
    expect(loopAmountToMinor('2', 10)).toBe('20000000000');
    expect(loopAmountToMinor('2.5', 10)).toBe('25000000000');
    expect(loopAmountToMinor('0.0000000001', 10)).toBe('1');
    expect(loopAmountToMinor('159123.4567', 10)).toBe('1591234567000000');
  });

  it('handles empty, zero, negative and malformed values', () => {
    expect(loopAmountToMinor(undefined, 10)).toBe('0');
    expect(loopAmountToMinor('0', 10)).toBe('0');
    expect(loopAmountToMinor('-1.5', 2)).toBe('-150');
    expect(loopAmountToMinor('abc', 10)).toBe('0');
    expect(loopAmountToMinor('7', 0)).toBe('7');
  });
});
