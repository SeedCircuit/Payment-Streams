import Decimal from 'decimal.js';
import type { AllocationSettlementInfo, DistributionLeg } from '@canton-streams/sdk';

import { calculateDistributionAccruedGross, type DistributionRecordView } from './distribution.js';
import { SettlementVerificationError } from './distribution-ledger.js';

export const BATCH_ID_META = 'cantonstreams.dev/batch-id';
export const MEMBER_STREAM_META = 'cantonstreams.dev/stream-id';
export const LEG_PERIODS_META = 'cantonstreams.dev/leg-periods';

const MEMBER_LEG_ID = /^r\d+(?:-\d+)?$/;
const LIVE_STATUSES = new Set(['AwaitingRecipients', 'DistributionActive', 'DistributionPaused']);
const CLOSED_STATUSES = new Set(['DistributionCancelled', 'DistributionCompleted']);
const AMULET_TEMPLATE_SUFFIX = ':Splice.Amulet:Amulet';

export function memberStreamId(batchId: string, legId: string): string {
  return `${batchId}.${legId}`;
}

export function batchIdOf(streamId: string): string | undefined {
  const index = streamId.lastIndexOf('.');
  if (index <= 0) return undefined;
  return MEMBER_LEG_ID.test(streamId.slice(index + 1)) ? streamId.slice(0, index) : undefined;
}

export function isBatchMember(record: Pick<DistributionRecordView, 'streamId' | 'legs'>): boolean {
  return batchIdOf(record.streamId) !== undefined && record.legs.length === 1;
}

export function membersOf(records: ReadonlyArray<DistributionRecordView>, batchId: string): DistributionRecordView[] {
  return records
    .filter((record) => isBatchMember(record) && batchIdOf(record.streamId) === batchId)
    .sort((left, right) => left.streamId.localeCompare(right.streamId, 'en', { numeric: true }));
}

export function memberLeg(record: Pick<DistributionRecordView, 'streamId' | 'legs'>): DistributionLeg {
  const leg = record.legs[0]!;
  return { ...leg, meta: { [MEMBER_STREAM_META]: record.streamId } };
}

export function isLiveMember(record: Pick<DistributionRecordView, 'status'>): boolean {
  return LIVE_STATUSES.has(record.status);
}

export function isClosedMember(record: Pick<DistributionRecordView, 'status'>): boolean {
  return CLOSED_STATUSES.has(record.status);
}

export function memberReserved(record: DistributionRecordView): Decimal {
  if (isClosedMember(record)) return new Decimal(0);
  return Decimal.max(new Decimal(record.totalFunded).minus(record.totalGrossSettled), 0);
}

export function batchSettlementInfo(input: {
  readonly batchId: string;
  readonly fundingId: string;
  readonly operator: string;
  readonly requestedAt: Date;
  readonly settleBefore?: Date | undefined;
}): AllocationSettlementInfo {
  return {
    executors: [input.operator],
    executor: input.operator,
    settlementRefId: input.fundingId,
    requestedAt: input.requestedAt,
    ...(input.settleBefore ? { settleBefore: input.settleBefore } : {}),
    meta: { [BATCH_ID_META]: input.batchId },
  };
}

export function batchFundingId(batchId: string, sequence: number): string {
  return `${batchId}:funding:${sequence}`;
}

export function scheduledPeriods(record: Pick<DistributionRecordView, 'startTime' | 'endTime' | 'periodSeconds'>): number {
  if (!record.endTime) return 0;
  return Math.floor(
    (new Date(record.endTime).getTime() - new Date(record.startTime).getTime()) / (record.periodSeconds * 1000),
  );
}

export interface MemberPayment {
  readonly record: DistributionRecordView;
  readonly amount: Decimal;
  readonly sequence: number;
  readonly continues: boolean;
  readonly rolled: boolean;
  readonly allocationCid: string;
}

export interface BatchSettlementPlan {
  readonly payments: MemberPayment[];
  readonly reservedBefore: Decimal;
  readonly nextIterationFunding: Decimal;
}

export function planBatchSettlement(
  members: ReadonlyArray<DistributionRecordView>,
  at: Date,
): BatchSettlementPlan {
  const reservedBefore = members.reduce((sum, record) => sum.plus(memberReserved(record)), new Decimal(0));
  const payments: MemberPayment[] = [];
  for (const record of members) {
    if (record.status !== 'DistributionActive' || record.recipientAuthorizations.length !== 1) continue;
    const amount = new Decimal(record.grossAmountPerPeriod);
    const settled = new Decimal(record.totalGrossSettled);
    const accrued = calculateDistributionAccruedGross(record, at).minus(settled);
    const funded = new Decimal(record.totalFunded).minus(settled);
    if (accrued.lt(amount) || funded.lt(amount)) continue;
    payments.push({
      record,
      amount,
      sequence: record.settlementCount + 1,
      continues: funded.gt(amount),
      rolled: record.settlementCount > 0,
      allocationCid: record.recipientAuthorizations[0]!.allocationCid,
    });
  }
  const paid = payments.reduce((sum, payment) => sum.plus(payment.amount), new Decimal(0));
  return { payments, reservedBefore, nextIterationFunding: reservedBefore.minus(paid) };
}

export function formatLegPeriods(payments: ReadonlyArray<Pick<MemberPayment, 'record' | 'sequence'>>): string {
  return payments.map((payment) => `${payment.record.legs[0]!.legId}:${payment.sequence}`).join(',');
}

export function parseLegPeriods(value: unknown): Map<string, number> {
  const periods = new Map<string, number>();
  if (typeof value !== 'string') return periods;
  for (const entry of value.split(',')) {
    const [legId, sequence] = entry.split(':');
    const parsed = Number(sequence);
    if (legId && Number.isSafeInteger(parsed)) periods.set(legId, parsed);
  }
  return periods;
}

export interface GroupSettlementSummary {
  readonly updateId: string;
  readonly batchId: string;
  readonly settlementId: string;
  readonly payerAllocationCid: string;
  readonly legs: ReadonlyArray<{ readonly legId: string; readonly streamId: string; readonly sequence: number }>;
}

function transactionOf(update: unknown): any {
  return (update as any)?.update?.Transaction?.value;
}

function groupSettles(transaction: any, batchId: string): any[] {
  const events: any[] = Array.isArray(transaction?.events) ? transaction.events : [];
  return events
    .map((event) => event?.ExercisedEvent)
    .filter(
      (event) =>
        event &&
        event.choice === 'SettlementFactory_SettleBatch' &&
        event.choiceArgument?.extraArgs?.meta?.values?.[BATCH_ID_META] === batchId,
    );
}

export function summarizeGroupSettlement(update: unknown, batchId: string): GroupSettlementSummary | undefined {
  const transaction = transactionOf(update);
  const settles = groupSettles(transaction, batchId);
  if (settles.length !== 1) return undefined;
  const argument = settles[0].choiceArgument ?? {};
  const periods = parseLegPeriods(argument.extraArgs?.meta?.values?.[LEG_PERIODS_META]);
  const legs = (Array.isArray(argument.transferLegs) ? argument.transferLegs : []).map((leg: any) => ({
    legId: String(leg?.transferLegId ?? ''),
    streamId: String(leg?.meta?.values?.[MEMBER_STREAM_META] ?? ''),
    sequence: periods.get(String(leg?.transferLegId ?? '')) ?? Number.NaN,
  }));
  return {
    updateId: String(transaction.updateId ?? ''),
    batchId,
    settlementId: String(argument.settlement?.id ?? ''),
    payerAllocationCid: String(argument.allocations?.[0]?.allocationCid ?? ''),
    legs,
  };
}

export interface VerifiedMemberSettlement {
  readonly updateId: string;
  readonly settledAt: Date;
  readonly sequence: number;
  readonly grossAmount: Decimal;
  readonly newAllocationCid: string | undefined;
  readonly newRecipientAllocationCid: string | undefined;
}

export function verifyMemberSettlement(update: unknown, record: DistributionRecordView): VerifiedMemberSettlement {
  const fail = (check: string, message: string): never => {
    throw new SettlementVerificationError(check, message);
  };
  const batchId = batchIdOf(record.streamId);
  if (!batchId || record.legs.length !== 1) fail('not_a_batch_member', `${record.streamId} is not a batch member`);
  const transaction = transactionOf(update);
  if (!transaction) fail('not_a_transaction', 'Settlement update is not a committed transaction');
  const updateId = String(transaction.updateId ?? '');
  const settles = groupSettles(transaction, batchId!);
  if (settles.length !== 1) {
    fail('not_a_settlement_of_this_batch', `Update ${updateId} has ${settles.length} settlements of this batch`);
  }
  const settle = settles[0];
  const argument = settle.choiceArgument ?? {};
  if (!record.lastFundingId || argument.settlement?.id !== record.lastFundingId) {
    fail('funding_mismatch', 'The settlement does not draw on the funding this recipient records');
  }
  const leg = record.legs[0]!;
  const legs: any[] = Array.isArray(argument.transferLegs) ? argument.transferLegs : [];
  const matching = legs.filter((candidate) => candidate?.meta?.values?.[MEMBER_STREAM_META] === record.streamId);
  if (matching.length !== 1) fail('leg_mismatch', `Settlement pays this recipient ${matching.length} times`);
  const actual = matching[0];
  const instrument = typeof actual.instrumentId === 'string' ? { id: actual.instrumentId } : actual.instrumentId ?? {};
  const expectedAmount = new Decimal(record.grossAmountPerPeriod);
  if (
    actual.transferLegId !== leg.legId ||
    actual.sender?.owner !== record.payerAccount.owner ||
    actual.receiver?.owner !== leg.receiver.owner ||
    (actual.receiver?.id ?? '') !== (leg.receiver.id ?? '') ||
    instrument.id !== record.instrumentId.id ||
    (instrument.admin !== undefined && instrument.admin !== record.instrumentId.admin) ||
    !new Decimal(actual.amount ?? 0).eq(expectedAmount)
  ) {
    fail('leg_mismatch', `Leg ${leg.legId} does not match the configured recipient, asset or amount`);
  }
  const sequence = parseLegPeriods(argument.extraArgs?.meta?.values?.[LEG_PERIODS_META]).get(leg.legId);
  if (sequence !== record.settlementCount + 1) {
    fail('sequence_mismatch', `Settlement is period ${sequence}, expected ${record.settlementCount + 1}`);
  }
  const recipientAllocationCid = record.recipientAuthorizations[0]?.allocationCid;
  const allocations: any[] = Array.isArray(argument.allocations) ? argument.allocations : [];
  const settledCids = allocations.map((allocation) => String(allocation?.allocationCid ?? ''));
  const recipientIndex = recipientAllocationCid ? settledCids.indexOf(recipientAllocationCid) : -1;
  if (recipientIndex <= 0 || settledCids.length < 2) {
    fail('allocation_mismatch', "The settlement did not use this recipient's recorded authorization");
  }
  const events: any[] = Array.isArray(transaction.events) ? transaction.events : [];
  const exercised = events.map((event) => event?.ExercisedEvent).filter(Boolean);
  const created = events.map((event) => event?.CreatedEvent).filter(Boolean);
  const consumed = new Set(
    exercised.filter((event) => event.consuming === true).map((event) => String(event.contractId)),
  );
  for (const cid of [settledCids[0]!, recipientAllocationCid!]) {
    if (!consumed.has(cid)) fail('allocation_not_consumed', `Allocation ${cid} was not consumed by the settlement`);
  }
  const results: any[] = Array.isArray(settle.exerciseResult?.allocationSettleResults)
    ? settle.exerciseResult.allocationSettleResults
    : [];
  if (
    results.length !== settledCids.length ||
    results.some((result) => result?.output?.tag !== 'AllocationResult_Settled')
  ) {
    fail('settlement_not_settled', 'Not every allocation reports a settled result');
  }
  if (record.instrumentId.id === 'Amulet') {
    const receiver = String(leg.receiver.owner);
    const expected = legs
      .filter((candidate) => candidate?.receiver?.owner === receiver)
      .reduce((sum, candidate) => sum.plus(candidate.amount ?? 0), new Decimal(0));
    const delivered = created
      .filter(
        (event) =>
          String(event.templateId ?? '').endsWith(AMULET_TEMPLATE_SUFFIX) &&
          event.createArgument?.owner === receiver,
      )
      .reduce((sum, event) => sum.plus(event.createArgument?.amount?.initialAmount ?? 0), new Decimal(0));
    if (!delivered.eq(expected)) {
      fail('holding_mismatch', `${receiver} received ${delivered.toFixed()}, expected ${expected.toFixed()}`);
    }
  }
  const remaining = new Decimal(record.totalFunded).minus(record.totalGrossSettled).minus(expectedAmount);
  const createdCids = new Set(created.map((event) => String(event.contractId)));
  const nextOf = (index: number): string | undefined => {
    const next = results[index]?.output?.value?.nextIterationAllocationCid;
    return typeof next === 'string' && next ? next : undefined;
  };
  const payerNext = nextOf(0);
  const recipientNext = nextOf(recipientIndex);
  if (remaining.gt(0)) {
    if (!payerNext || !createdCids.has(payerNext) || !recipientNext || !createdCids.has(recipientNext)) {
      fail('replacement_mismatch', 'Funded periods remain but the settlement did not roll both allocations');
    }
  } else if (recipientNext) {
    fail('replacement_mismatch', "This recipient's funding is used up but its authorization was rolled");
  }
  const settledAt = new Date(String(transaction.effectiveAt ?? transaction.recordTime ?? ''));
  if (!Number.isFinite(settledAt.getTime())) fail('settlement_time_missing', 'Settlement time is missing');
  return {
    updateId,
    settledAt,
    sequence: sequence!,
    grossAmount: expectedAmount,
    newAllocationCid: remaining.gt(0) ? payerNext : undefined,
    newRecipientAllocationCid: remaining.gt(0) ? recipientNext : undefined,
  };
}

export function nextDueAt(record: DistributionRecordView, from: Date): Date {
  const start = new Date(record.startTime).getTime();
  const periodMs = record.periodSeconds * 1000;
  const elapsed = Math.max(0, from.getTime() - start);
  return new Date(start + (Math.floor(elapsed / periodMs) + 1) * periodMs);
}

export function nextLegId(members: ReadonlyArray<Pick<DistributionRecordView, 'legs'>>, legId: string): string {
  const base = legId.replace(/-\d+$/, '');
  const used = new Set(members.map((member) => member.legs[0]?.legId));
  let revision = 2;
  while (used.has(`${base}-${revision}`)) revision += 1;
  return `${base}-${revision}`;
}

const LOCKED_AMULET_TEMPLATE_SUFFIX = ':Splice.Amulet:LockedAmulet';

export interface FundingStep {
  readonly kind: 'settlement' | 'release' | 'unknown';
  readonly updateId: string;
  readonly at: string | undefined;
  readonly paid: Decimal;
  readonly paidByStream: ReadonlyMap<string, Decimal>;
  readonly returned: Decimal;
  readonly carried: Decimal;
  readonly next: string | undefined;
  readonly problems: ReadonlyArray<string>;
}

export function traceFundingStep(update: unknown, headCid: string, batchId: string, payer: string): FundingStep {
  const transaction = transactionOf(update) ?? {};
  const updateId = String(transaction.updateId ?? '');
  const at = transaction.effectiveAt ?? transaction.recordTime ?? undefined;
  const events: any[] = Array.isArray(transaction.events) ? transaction.events : [];
  const created = events.map((event) => event?.CreatedEvent).filter(Boolean);
  const exercised = events.map((event) => event?.ExercisedEvent).filter(Boolean);
  const sum = (values: ReadonlyArray<unknown>) => values.reduce<Decimal>((total, value) => total.plus(String(value ?? 0)), new Decimal(0));
  const amulets = created.filter((event) => String(event.templateId ?? '').endsWith(AMULET_TEMPLATE_SUFFIX));
  const locked = created.filter((event) => String(event.templateId ?? '').endsWith(LOCKED_AMULET_TEMPLATE_SUFFIX));
  const returned = sum(amulets.filter((event) => event.createArgument?.owner === payer).map((event) => event.createArgument?.amount?.initialAmount));
  const delivered = sum(amulets.filter((event) => event.createArgument?.owner !== payer).map((event) => event.createArgument?.amount?.initialAmount));
  const carried = sum(
    locked.filter((event) => event.createArgument?.amulet?.owner === payer).map((event) => event.createArgument?.amulet?.amount?.initialAmount),
  );
  const problems: string[] = [];
  const settles = groupSettles(transaction, batchId).filter(
    (event) => event.choiceArgument?.allocations?.[0]?.allocationCid === headCid,
  );
  if (settles.length === 1) {
    const argument = settles[0].choiceArgument ?? {};
    const legs: any[] = Array.isArray(argument.transferLegs) ? argument.transferLegs : [];
    const paidByStream = new Map<string, Decimal>();
    for (const leg of legs) {
      const streamId = String(leg?.meta?.values?.[MEMBER_STREAM_META] ?? '');
      paidByStream.set(streamId, (paidByStream.get(streamId) ?? new Decimal(0)).plus(String(leg?.amount ?? 0)));
    }
    const paid = sum(legs.map((leg) => leg?.amount));
    if (!delivered.eq(paid)) problems.push(`delivery_mismatch: ${updateId} delivered ${delivered.toFixed()} for ${paid.toFixed()} in legs`);
    const next = settles[0].exerciseResult?.allocationSettleResults?.[0]?.output?.value?.nextIterationAllocationCid;
    return {
      kind: 'settlement',
      updateId,
      at,
      paid,
      paidByStream,
      returned,
      carried,
      next: typeof next === 'string' && next ? next : undefined,
      problems,
    };
  }
  const consumed = exercised.some((event) => event.contractId === headCid && event.consuming === true);
  if (!consumed) {
    return { kind: 'unknown', updateId, at, paid: new Decimal(0), paidByStream: new Map(), returned, carried, next: undefined, problems };
  }
  if (delivered.gt(0)) problems.push(`unexpected_delivery: ${updateId} released funds and delivered ${delivered.toFixed()}`);
  return { kind: 'release', updateId, at, paid: new Decimal(0), paidByStream: new Map(), returned, carried, next: undefined, problems };
}
