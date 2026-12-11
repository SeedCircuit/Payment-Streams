import { describe, expect, it } from 'vitest';
import type { DistributionRecord } from '../api/client.js';
import { effectiveStatus } from './DistributionsPage.js';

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
