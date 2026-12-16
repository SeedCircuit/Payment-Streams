import Decimal from 'decimal.js';
import type { DistributionRecord } from '../api/client.js';
import { effectiveStatus, isAuthorized, legAmount, nextPayment } from './distributionSchedule.js';

const MEMBER_STREAM_ID = /^(.+)\.(r\d+(?:-\d+)?)$/;

export function parseMemberStreamId(
  streamId: string,
): { readonly batchId: string; readonly legId: string } | undefined {
  const match = MEMBER_STREAM_ID.exec(streamId);
  return match ? { batchId: match[1]!, legId: match[2]! } : undefined;
}

export function isReservedStream(record: DistributionRecord): boolean {
  return record.kind === 'stream' && isBatchMember(record);
}

export function isBatchMember(record: DistributionRecord): boolean {
  return typeof record.batchId === 'string' && record.batchId.length > 0;
}

export type MemberStatus =
  | 'AwaitingFunding'
  | 'AwaitingAuthorization'
  | 'Active'
  | 'Paused'
  | 'Stopped'
  | 'Finished'
  | 'Replaced';

export const MEMBER_STATUS_LABEL: Readonly<Record<MemberStatus, string>> = {
  AwaitingFunding: 'Awaiting funding',
  AwaitingAuthorization: 'Awaiting recipient authorization',
  Active: 'Active',
  Paused: 'Paused',
  Stopped: 'Cancelled',
  Finished: 'Completed',
  Replaced: 'Replaced',
};

export function memberStatus(record: DistributionRecord): MemberStatus {
  if (record.replacedBy) return 'Replaced';
  const status = effectiveStatus(record);
  if (status === 'DistributionCancelled') return 'Stopped';
  if (status === 'DistributionCompleted') return 'Finished';
  if (status === 'DistributionPaused') return 'Paused';
  if (status === 'DistributionActive') return 'Active';
  if (status === 'AwaitingRecipients') return 'AwaitingAuthorization';
  return 'AwaitingFunding';
}

export function memberNotStarted(record: DistributionRecord, now: number): boolean {
  return memberStatus(record) === 'Active' && Date.parse(record.startTime) > now;
}

export function memberStatusLabel(record: DistributionRecord, now: number): string {
  return memberNotStarted(record, now) ? 'Scheduled' : MEMBER_STATUS_LABEL[memberStatus(record)];
}

export function authorizedMessage(record: DistributionRecord, now: number): string {
  const start = Date.parse(record.startTime);
  if (start > now) {
    const first = new Date(start + record.periodSeconds * 1000);
    return `Receipt authorized. Payments are scheduled to start ${startsIn(new Date(start), now)}; your first payment is due ${first.toLocaleString()}.`;
  }
  return 'Receipt authorized. Payments are active; any that are already due are paid shortly.';
}

export function scheduledStart(members: readonly DistributionRecord[], now: number): Date | undefined {
  const active = members.filter((record) => memberStatus(record) === 'Active');
  if (active.length === 0 || !active.every((record) => memberNotStarted(record, now))) return undefined;
  return new Date(Math.min(...active.map((record) => Date.parse(record.startTime))));
}

export function startsIn(at: Date, now: number): string {
  const seconds = Math.max(0, Math.round((at.getTime() - now) / 1000));
  if (seconds < 60) return 'in under a minute';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in ${hours} h`;
  return `in ${Math.round(hours / 24)} days`;
}

export function memberClosed(record: DistributionRecord): boolean {
  const status = memberStatus(record);
  return status === 'Stopped' || status === 'Finished' || status === 'Replaced';
}

export function memberAuthorized(record: DistributionRecord): boolean {
  const leg = record.legs[0];
  return leg ? isAuthorized(record, leg.receiver) : false;
}

export function memberNeedsFunding(record: DistributionRecord): boolean {
  return (
    memberStatus(record) === 'AwaitingFunding' &&
    (record.fundingCount ?? 0) === 0 &&
    new Decimal(record.totalFunded ?? 0).lte(0) &&
    !record.currentAllocationCid
  );
}

export function memberAmount(record: DistributionRecord): Decimal {
  return record.legs.length > 0 ? legAmount(record, 0) : new Decimal(record.grossAmountPerPeriod ?? 0);
}

export function memberLegId(record: DistributionRecord): string {
  return parseMemberStreamId(record.streamId)?.legId ?? record.legs[0]?.legId ?? record.streamId;
}

export interface MemberActions {
  readonly copyInvite: boolean;
  readonly pause: boolean;
  readonly resume: boolean;
  readonly changeAmount: boolean;
  readonly stop: boolean;
}

export function memberActions(record: DistributionRecord): MemberActions {
  const status = memberStatus(record);
  if (status === 'Stopped' || status === 'Finished' || status === 'Replaced') {
    return { copyInvite: false, pause: false, resume: false, changeAmount: false, stop: false };
  }
  const authorized = memberAuthorized(record);
  return {
    copyInvite: !authorized && (status === 'AwaitingAuthorization' || status === 'AwaitingFunding'),
    pause: status === 'Active',
    resume: status === 'Paused',
    changeAmount: true,
    stop: true,
  };
}

export interface BatchGroup {
  readonly batchId: string;
  readonly name?: string;
  readonly members: readonly DistributionRecord[];
}

export type DistributionViewItem =
  | { readonly kind: 'batch'; readonly batch: BatchGroup }
  | { readonly kind: 'member'; readonly record: DistributionRecord }
  | { readonly kind: 'legacy'; readonly record: DistributionRecord };

function legOrder(legId: string): [number, number] {
  const match = /^r(\d+)(?:-(\d+))?$/.exec(legId);
  if (!match) return [Number.MAX_SAFE_INTEGER, 0];
  return [Number(match[1]), match[2] === undefined ? 1 : Number(match[2])];
}

export function sortMembers(members: readonly DistributionRecord[]): DistributionRecord[] {
  return members
    .map((record, index) => ({ record, index, order: legOrder(memberLegId(record)) }))
    .sort(
      (left, right) =>
        left.order[0] - right.order[0] || left.order[1] - right.order[1] || left.index - right.index,
    )
    .map(({ record }) => record);
}

export function groupDistributions(
  records: readonly DistributionRecord[],
  isPayerView: (record: DistributionRecord) => boolean,
): DistributionViewItem[] {
  const items: Array<DistributionViewItem | { kind: 'pending'; batchId: string }> = [];
  const members = new Map<string, DistributionRecord[]>();
  for (const record of records) {
    if (!isBatchMember(record)) {
      items.push({ kind: 'legacy', record });
      continue;
    }
    if (!isPayerView(record)) {
      items.push({ kind: 'member', record });
      continue;
    }
    const batchId = record.batchId!;
    const existing = members.get(batchId);
    if (existing) {
      existing.push(record);
    } else {
      members.set(batchId, [record]);
      items.push({ kind: 'pending', batchId });
    }
  }
  return items.map((item) => {
    if (item.kind !== 'pending') return item;
    const group = sortMembers(members.get(item.batchId)!);
    const name = group.find((record) => record.name)?.name;
    return {
      kind: 'batch',
      batch: { batchId: item.batchId, ...(name ? { name } : {}), members: group },
    };
  });
}

export function itemRecords(item: DistributionViewItem): readonly DistributionRecord[] {
  return item.kind === 'batch' ? item.batch.members : [item.record];
}

export function itemStartedAt(item: DistributionViewItem): number {
  return Math.min(...itemRecords(item).map((record) => Date.parse(record.startTime) || 0));
}

export function itemEnded(item: DistributionViewItem): boolean {
  if (item.kind === 'batch') {
    const status = batchStatus(item.batch.members);
    return status === 'Finished' || status === 'Cancelled';
  }
  if (item.kind === 'member') {
    const status = memberStatus(item.record);
    return status === 'Finished' || status === 'Stopped' || status === 'Replaced';
  }
  const status = effectiveStatus(item.record);
  return status === 'DistributionCompleted' || status === 'DistributionCancelled';
}

export function itemSearchText(item: DistributionViewItem): string {
  return itemRecords(item)
    .flatMap((record) => [
      record.name ?? '',
      record.batchId ?? record.streamId,
      record.payerAccount.owner,
      ...record.legs.map((leg) => leg.receiver.owner),
    ])
    .join(' ')
    .toLowerCase();
}

export type BatchStatus =
  | 'NeedsFunding'
  | 'AwaitingRecipients'
  | 'Active'
  | 'Paused'
  | 'Finished'
  | 'Cancelled';

export const BATCH_STATUS_LABEL: Readonly<Record<BatchStatus, string>> = {
  NeedsFunding: 'Awaiting funding',
  AwaitingRecipients: 'Awaiting recipient authorization',
  Active: 'Active',
  Paused: 'Paused',
  Finished: 'Completed',
  Cancelled: 'Cancelled',
};

export function batchStatus(members: readonly DistributionRecord[]): BatchStatus {
  const current = members.filter((record) => !record.replacedBy);
  if (current.some(memberNeedsFunding)) return 'NeedsFunding';
  const statuses = current.map(memberStatus);
  const live = statuses.filter(
    (status) => status !== 'Stopped' && status !== 'Finished' && status !== 'Replaced',
  );
  if (live.length === 0) return statuses.includes('Finished') ? 'Finished' : 'Cancelled';
  if (live.includes('Active')) return 'Active';
  if (live.every((status) => status === 'Paused')) return 'Paused';
  return 'AwaitingRecipients';
}

export interface BatchTotals {
  readonly perPeriod: Decimal;
  readonly paid: Decimal;
  readonly reserved: Decimal;
  readonly unfundedPerPeriod: Decimal;
  readonly liveCount: number;
  readonly activeCount: number;
  readonly pausedCount: number;
  readonly nextPaymentAt?: Date;
}

export function batchTotals(members: readonly DistributionRecord[]): BatchTotals {
  let perPeriod = new Decimal(0);
  let paid = new Decimal(0);
  let reserved = new Decimal(0);
  let unfundedPerPeriod = new Decimal(0);
  let liveCount = 0;
  let activeCount = 0;
  let pausedCount = 0;
  let nextPaymentAt: Date | undefined;
  for (const record of members) {
    const status = memberStatus(record);
    paid = paid.plus(record.totalGrossSettled ?? 0);
    if (status === 'Stopped' || status === 'Replaced') continue;
    const outstanding = new Decimal(record.totalFunded ?? 0).minus(record.totalGrossSettled ?? 0);
    if (outstanding.gt(0)) reserved = reserved.plus(outstanding);
    if (status === 'Finished') continue;
    liveCount += 1;
    perPeriod = perPeriod.plus(memberAmount(record));
    if (memberNeedsFunding(record)) unfundedPerPeriod = unfundedPerPeriod.plus(memberAmount(record));
    if (status === 'Paused') pausedCount += 1;
    if (status === 'Active') {
      activeCount += 1;
      const next = nextPayment(record);
      if (next && (!nextPaymentAt || next.at < nextPaymentAt)) nextPaymentAt = next.at;
    }
  }
  return {
    perPeriod,
    paid,
    reserved,
    unfundedPerPeriod,
    liveCount,
    activeCount,
    pausedCount,
    ...(nextPaymentAt ? { nextPaymentAt } : {}),
  };
}

export function replacementOf(
  record: DistributionRecord,
  members: readonly DistributionRecord[],
): DistributionRecord | undefined {
  if (!record.replacedBy) return undefined;
  return members.find((candidate) => candidate.streamId === record.replacedBy);
}
