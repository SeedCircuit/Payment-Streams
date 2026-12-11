import { describe, expect, it } from 'vitest';
import type { DistributionRecord } from '../api/client.js';
import { effectiveStatus, nextPayment } from './DistributionsPage.js';

function record(overrides: Partial<DistributionRecord>): DistributionRecord {
  return {
    startTime: '2026-12-11T07:24:40.000Z',
    endTime: '2026-12-11T07:34:40.000Z',
    periodSeconds: 300,
    settlementCount: 0,
    status: 'AwaitingFunding',
    ...overrides,
  } as DistributionRecord;
}

describe('effectiveStatus', () => {
  it('treats a fully paid schedule as completed', () => {
    expect(effectiveStatus(record({ settlementCount: 2 }))).toBe('DistributionCompleted');
  });

  it('keeps an unpaid or partly paid batch awaiting funding', () => {
    expect(effectiveStatus(record({ settlementCount: 0 }))).toBe('AwaitingFunding');
    expect(effectiveStatus(record({ settlementCount: 1 }))).toBe('AwaitingFunding');
  });

  it('leaves other statuses alone', () => {
    expect(effectiveStatus(record({ status: 'DistributionActive', settlementCount: 2 }))).toBe('DistributionActive');
  });
});

describe('nextPayment', () => {
  const active = { status: 'DistributionActive', totalFunded: '3', totalGrossSettled: '1' } as const;

  it('points at the next period end while runway remains', () => {
    const next = nextPayment(record({ ...active, settlementCount: 1 }));
    expect(next?.sequence).toBe(2);
    expect(next?.at.toISOString()).toBe('2026-12-11T07:34:40.000Z');
  });

  it('is empty once the schedule is paid or the runway is spent', () => {
    expect(nextPayment(record({ ...active, settlementCount: 2 }))).toBeUndefined();
    expect(nextPayment(record({ ...active, settlementCount: 1, totalGrossSettled: '3' }))).toBeUndefined();
  });
});
