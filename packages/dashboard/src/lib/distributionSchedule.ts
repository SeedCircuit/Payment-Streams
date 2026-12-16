import Decimal from 'decimal.js';
import type { DistributionAccount, DistributionRecord } from '../api/client.js';

export function statusLabel(status: DistributionRecord['status']): string {
  if (status === 'DistributionActive') return 'Active';
  if (status === 'DistributionPaused') return 'Paused';
  if (status === 'DistributionCompleted') return 'Completed';
  if (status === 'DistributionCancelled') return 'Cancelled';
  if (status === 'AwaitingRecipients') return 'Awaiting recipients';
  return 'Awaiting funding';
}

export function cadence(seconds: number): string {
  const units: Array<[number, string]> = [
    [604_800, 'week'],
    [86_400, 'day'],
    [3_600, 'hour'],
    [60, 'minute'],
  ];
  for (const [size, name] of units) {
    if (seconds % size === 0) {
      const count = seconds / size;
      return count === 1 ? `Every ${name}` : `Every ${count} ${name}s`;
    }
  }
  return `Every ${seconds.toLocaleString()} seconds`;
}

export function formatSpan(seconds: number): string {
  const days = seconds / 86_400;
  if (days >= 1) return `${Number.isInteger(days) ? days : days.toFixed(1)} days`;
  const hours = seconds / 3_600;
  if (hours >= 1) return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} hours`;
  return `${Math.round(seconds / 60)} minutes`;
}

export function legAmount(record: DistributionRecord, index: number): Decimal {
  const rule = record.legs[index]!.rule;
  return rule.type === 'fixed'
    ? new Decimal(rule.amountPerPeriod)
    : new Decimal(record.grossAmountPerPeriod ?? 0).times(rule.basisPoints).div(10_000);
}

export function sameAccount(left: DistributionAccount, right: DistributionAccount): boolean {
  return (
    left.owner === right.owner &&
    (left.provider ?? undefined) === (right.provider ?? undefined) &&
    left.id === right.id
  );
}

export function isAuthorized(record: DistributionRecord, account: DistributionAccount): boolean {
  return record.recipientAuthorizations.some((authorization) =>
    sameAccount(authorization.receiver, account),
  );
}

export function scheduledPeriods(record: DistributionRecord): number | undefined {
  if (!record.endTime) return undefined;
  return Math.floor(
    (new Date(record.endTime).getTime() - new Date(record.startTime).getTime()) /
      (record.periodSeconds * 1000),
  );
}

export function fundingExhausted(record: DistributionRecord): boolean {
  const funded = new Decimal(record.totalFunded ?? 0);
  return funded.gt(0) && new Decimal(record.totalGrossSettled ?? 0).gte(funded);
}

export function effectiveStatus(record: DistributionRecord): DistributionRecord['status'] {
  if (record.status !== 'AwaitingFunding') return record.status;
  const scheduled = scheduledPeriods(record);
  if (scheduled !== undefined && record.settlementCount >= scheduled) {
    return 'DistributionCompleted';
  }
  if (record.batchId && fundingExhausted(record)) return 'DistributionCompleted';
  return record.status;
}

export function nextPayment(record: DistributionRecord): { at: Date; sequence: number } | undefined {
  const scheduled = scheduledPeriods(record);
  const sequence = record.settlementCount + 1;
  if (scheduled !== undefined && sequence > scheduled) return undefined;
  if (record.totalFunded === undefined) {
    if (sequence > fundedPeriods(record)) return undefined;
  } else if (new Decimal(record.totalFunded).lte(record.totalGrossSettled ?? 0)) return undefined;
  return { at: new Date(Date.parse(record.startTime) + sequence * record.periodSeconds * 1000), sequence };
}

export function fundedPeriods(record: DistributionRecord): number {
  if (record.fundedPeriods !== undefined) return record.fundedPeriods;
  if (!record.grossAmountPerPeriod || !record.totalFunded) return 0;
  return new Decimal(record.totalFunded).div(record.grossAmountPerPeriod).ceil().toNumber();
}

export function elapsedPeriods(record: DistributionRecord, now: number): number {
  const elapsed = Math.floor(
    (now - new Date(record.startTime).getTime()) / (record.periodSeconds * 1000),
  );
  const cap = scheduledPeriods(record);
  return Math.max(0, cap === undefined ? elapsed : Math.min(elapsed, cap));
}

export function suggestedFundingDeadline(record: DistributionRecord, periods: number): Date {
  const periodMs = record.periodSeconds * 1000;
  const lastDueAt =
    new Date(record.startTime).getTime() + (fundedPeriods(record) + periods) * periodMs;
  const grace = Math.min(Math.max(periodMs, 15 * 60_000), 86_400_000);
  return new Date(Math.max(Date.now() + 15 * 60_000, lastDueAt + grace));
}

export function defaultPeriodsToFund(record: DistributionRecord): number {
  const scheduled = scheduledPeriods(record);
  return scheduled === undefined ? 1 : Math.max(1, scheduled - fundedPeriods(record));
}
