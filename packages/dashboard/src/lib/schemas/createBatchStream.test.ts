import { describe, expect, it } from 'vitest';
import { parseRecipientList, validateBatchStream, type BatchStreamDraft } from './createBatchStream.js';

const PAYER = 'payer::1220aaaaaaaa';
const ALICE = 'alice::1220bbbbbbbb';
const BOB = 'bob::1220cccccccc';
const CC = { instrumentAdmin: 'dso::1220dddddddd', instrumentId: 'Amulet', decimals: 10 };
const NOW = new Date('2026-12-11T10:00:00Z');

function draft(overrides: Partial<BatchStreamDraft> = {}): BatchStreamDraft {
  return {
    recipients: [
      { party: ALICE, amount: '7000' },
      { party: BOB, amount: '5000.5' },
    ],
    every: '1',
    unit: 'weeks',
    start: '2026-12-11T10:10:00Z',
    periods: '4',
    ...overrides,
  };
}

describe('validateBatchStream', () => {
  it('normalizes the batch name and rejects unsafe or long names', () => {
    const named = validateBatchStream(draft({ name: '  December   payroll ' }), PAYER, CC, NOW);
    expect(named.ok && named.request.name).toBe('December payroll');
    const unnamed = validateBatchStream(draft({ name: '   ' }), PAYER, CC, NOW);
    expect(unnamed.ok && 'name' in unnamed.request).toBe(false);
    for (const name of ['x'.repeat(81), 'Payroll <b>']) {
      const result = validateBatchStream(draft({ name }), PAYER, CC, NOW);
      expect(result.ok ? undefined : result.errors['name']).toBeTruthy();
    }
  });

  it('computes per-period and locked totals', () => {
    const result = validateBatchStream(draft(), PAYER, CC, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.summary.perPeriod.toFixed()).toBe('12000.5');
    expect(result.summary.totalLocked.toFixed()).toBe('48002');
    expect(result.summary.perRecipientTotal.map((v) => v.toFixed())).toEqual(['28000', '20002']);
    expect(result.request.periodSeconds).toBe(604_800);
    expect(Date.parse(result.request.endTime) - Date.parse(result.request.startTime)).toBe(4 * 604_800_000);
    expect(result.request.legs[1]!.rule.amountPerPeriod).toBe('5000.5');
  });

  it('rejects more decimal places than the asset allows', () => {
    const result = validateBatchStream(
      draft({ recipients: [{ party: ALICE, amount: '1.1234567' }] }),
      PAYER,
      { ...CC, decimals: 6 },
      NOW,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors['recipients.0.amount']).toMatch(/6 decimal/);
  });

  it('caps precision at 10 decimals', () => {
    const result = validateBatchStream(
      draft({ recipients: [{ party: ALICE, amount: '0.00000000001' }] }),
      PAYER,
      CC,
      NOW,
    );
    expect(result.ok).toBe(false);
  });

  it('rejects duplicate, invalid and self recipients', () => {
    const result = validateBatchStream(
      draft({
        recipients: [
          { party: ALICE, amount: '1' },
          { party: ALICE, amount: '1' },
          { party: 'not-a-party', amount: '1' },
          { party: PAYER, amount: '1' },
          { party: BOB, amount: '0' },
        ],
      }),
      PAYER,
      CC,
      NOW,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors['recipients.1.party']).toMatch(/already/);
    expect(result.errors['recipients.2.party']).toMatch(/full party id/);
    expect(result.errors['recipients.3.party']).toMatch(/yourself/);
    expect(result.errors['recipients.4.amount']).toMatch(/greater than zero/);
  });

  it('rejects schedules outside the limits', () => {
    expect(validateBatchStream(draft({ every: '1', unit: 'minutes' }), PAYER, CC, NOW).ok).toBe(false);
    expect(validateBatchStream(draft({ periods: '80' }), PAYER, CC, NOW).ok).toBe(true);
    expect(validateBatchStream(draft({ periods: '81' }), PAYER, CC, NOW).ok).toBe(false);
    expect(validateBatchStream(draft({ start: '2026-12-11T09:00:00Z' }), PAYER, CC, NOW).ok).toBe(false);
  });
});

describe('parseRecipientList', () => {
  it('reads party and amount per line', () => {
    expect(parseRecipientList(`${ALICE}, 10\n\n# note\n${BOB}\t2.5`)).toEqual([
      { party: ALICE, amount: '10' },
      { party: BOB, amount: '2.5' },
    ]);
  });
});
