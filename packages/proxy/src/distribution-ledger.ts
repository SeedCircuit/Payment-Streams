import Decimal from 'decimal.js';
import {
  buildAllocationCancelV2Json,
  calculateDistributionAmounts,
  fetchAllocationV2ChoiceContext,
  type DistributionLeg,
} from '@canton-streams/sdk';

import { jsonLedger } from './v2-read.js';
import { exerciseCommand, submitViaJson, updateIdOf } from './v2-write.js';

export const ALLOCATION_V2_INTERFACE_ID =
  '#splice-api-token-allocation-v2:Splice.Api.Token.AllocationV2:Allocation';

const STREAM_ID_META = 'cantonstreams.dev/stream-id';
const BATCH_ID_META = 'cantonstreams.dev/batch-id';
const AUTHORIZATION_ID_META = 'cantonstreams.dev/recipient-authorization-id';

export interface StreamAllocation {
  readonly cid: string;
  readonly streamId: string | undefined;
  readonly settlementId: string | undefined;
  readonly authorizer: string | undefined;
  readonly hasRunway: boolean;
  readonly settlementDeadline: string | undefined;
  readonly authorizationId: string | undefined;
  readonly batchId?: string | undefined;
  readonly memberStreamId?: string | undefined;
  readonly reserved?: Decimal | undefined;
  readonly fundedPeriods?: number | undefined;
}

export type ContractFate =
  | { readonly kind: 'live' }
  | { readonly kind: 'archived'; readonly offset: number | string }
  | { readonly kind: 'unknown' };

export type AllocationConsumption =
  | {
      readonly kind: 'settled';
      readonly updateId: string;
      readonly effectiveAt: string | undefined;
      readonly meta: Readonly<Record<string, string>>;
    }
  | { readonly kind: 'released'; readonly updateId: string; readonly choice: string }
  | { readonly kind: 'unknown'; readonly updateId: string };

function wildcardFormat(party: string): Record<string, unknown> {
  return {
    filtersByParty: {
      [party]: {
        cumulative: [
          { identifierFilter: { WildcardFilter: { value: { includeCreatedEventBlob: false } } } },
        ],
      },
    },
    verbose: false,
  };
}

function hasEntries(value: unknown): boolean {
  return !!value && typeof value === 'object' && Object.keys(value as object).length > 0;
}

export function decodeStreamAllocation(event: any): StreamAllocation {
  const view = event?.interfaceViews?.[0]?.viewValue ?? {};
  const settlementMeta = view.settlement?.meta?.values ?? {};
  const allocationMeta = view.allocation?.meta?.values ?? {};
  return {
    cid: String(event?.contractId ?? ''),
    streamId: settlementMeta[STREAM_ID_META],
    settlementId: view.settlement?.id,
    authorizer: view.allocation?.authorizer?.owner,
    hasRunway: hasEntries(view.allocation?.nextIterationFunding),
    settlementDeadline: view.allocation?.settlementDeadline ?? undefined,
    authorizationId: allocationMeta[AUTHORIZATION_ID_META],
    batchId: settlementMeta[BATCH_ID_META],
    memberStreamId: allocationMeta[STREAM_ID_META],
    fundedPeriods: allocationMeta['cantonstreams.dev/funded-periods']
      ? Number(allocationMeta['cantonstreams.dev/funded-periods'])
      : undefined,
    reserved: Object.values(
      (view.allocation?.nextIterationFunding ?? {}) as Record<string, unknown>,
    ).reduce<Decimal>((sum, amount) => sum.plus(String(amount ?? 0)), new Decimal(0)),
  };
}

export async function listStreamAllocations(
  operator: string,
  streamId: string,
): Promise<StreamAllocation[]> {
  return (await listOperatorAllocations(operator)).filter((allocation) => allocation.streamId === streamId);
}

export async function listBatchAllocations(operator: string, batchId: string): Promise<StreamAllocation[]> {
  return (await listOperatorAllocations(operator)).filter((allocation) => allocation.batchId === batchId);
}

export async function listOperatorAllocations(operator: string): Promise<StreamAllocation[]> {
  const { offset } = await jsonLedger('GET', '/v2/state/ledger-end');
  const rows: any[] = await jsonLedger('POST', '/v2/state/active-contracts', {
    eventFormat: {
      filtersByParty: {
        [operator]: {
          cumulative: [
            {
              identifierFilter: {
                InterfaceFilter: {
                  value: {
                    interfaceId: ALLOCATION_V2_INTERFACE_ID,
                    includeInterfaceView: true,
                    includeCreatedEventBlob: false,
                  },
                },
              },
            },
          ],
        },
      },
      verbose: false,
    },
    activeAtOffset: offset,
  });
  return (Array.isArray(rows) ? rows : [])
    .map((row) => row?.contractEntry?.JsActiveContract?.createdEvent)
    .filter(Boolean)
    .map(decodeStreamAllocation);
}

export async function contractFate(operator: string, contractId: string): Promise<ContractFate> {
  let events: any;
  try {
    events = await jsonLedger('POST', '/v2/events/events-by-contract-id', {
      contractId,
      eventFormat: wildcardFormat(operator),
    });
  } catch {
    return { kind: 'unknown' };
  }
  const offset = events?.archived?.archivedEvent?.offset;
  if (offset !== undefined && offset !== null) return { kind: 'archived', offset };
  return events?.created ? { kind: 'live' } : { kind: 'unknown' };
}

export async function contractCreateArgument(operator: string, contractId: string): Promise<any | undefined> {
  try {
    const events = await jsonLedger('POST', '/v2/events/events-by-contract-id', {
      contractId,
      eventFormat: wildcardFormat(operator),
    });
    return events?.created?.createdEvent?.createArgument ?? undefined;
  } catch {
    return undefined;
  }
}

export async function updateByOffset(operator: string, offset: number | string): Promise<unknown> {
  return jsonLedger('POST', '/v2/updates/update-by-offset', {
    offset,
    updateFormat: {
      includeTransactions: {
        eventFormat: wildcardFormat(operator),
        transactionShape: 'TRANSACTION_SHAPE_LEDGER_EFFECTS',
      },
    },
  });
}

export function classifyAllocationConsumption(
  update: unknown,
  allocationCid: string,
  streamId: string,
  batchId?: string,
): AllocationConsumption {
  const transaction = (update as any)?.update?.Transaction?.value ?? {};
  const updateId = String(transaction.updateId ?? '');
  const events: any[] = Array.isArray(transaction.events) ? transaction.events : [];
  const exercised = events.map((event) => event?.ExercisedEvent).filter(Boolean);
  const settle = exercised.find(
    (event) =>
      event.choice === 'SettlementFactory_SettleBatch' &&
      (batchId
        ? event.choiceArgument?.extraArgs?.meta?.values?.[BATCH_ID_META] === batchId
        : event.choiceArgument?.extraArgs?.meta?.values?.[STREAM_ID_META] === streamId),
  );
  if (settle) {
    return {
      kind: 'settled',
      updateId,
      effectiveAt: transaction.effectiveAt ?? undefined,
      meta: { ...(settle.choiceArgument.extraArgs.meta.values as Record<string, string>) },
    };
  }
  const touched = exercised.filter((event) => event.contractId === allocationCid);
  const release = touched.find((event) =>
    ['Allocation_Cancel', 'Allocation_Withdraw', 'Archive'].includes(event.choice),
  );
  if (release) return { kind: 'released', updateId, choice: String(release.choice) };
  if (touched.some((event) => event.consuming === true)) {
    return { kind: 'released', updateId, choice: String(touched[0].choice) };
  }
  return { kind: 'unknown', updateId };
}

export async function updateById(operator: string, updateId: string): Promise<unknown> {
  return jsonLedger('POST', '/v2/updates/update-by-id', {
    updateId,
    updateFormat: {
      includeTransactions: {
        eventFormat: wildcardFormat(operator),
        transactionShape: 'TRANSACTION_SHAPE_LEDGER_EFFECTS',
      },
    },
  });
}

export interface SettlementRecordState {
  readonly streamId: string;
  readonly payerAccount: { readonly owner: string; readonly id?: string | null };
  readonly instrumentId: { readonly admin: string; readonly id: string };
  readonly grossAmountPerPeriod: string;
  readonly legs: ReadonlyArray<DistributionLeg>;
  readonly totalFunded: string;
  readonly totalGrossSettled: string;
  readonly settlementCount: number;
  readonly currentAllocationCid?: string | null;
  readonly recipientAuthorizations: ReadonlyArray<{
    readonly receiver: { readonly owner: string; readonly id?: string | null };
    readonly authorizationId: string;
    readonly allocationCid: string;
  }>;
}

export interface VerifiedSettlement {
  readonly updateId: string;
  readonly settledAt: Date;
  readonly sequence: number;
  readonly grossAmount: Decimal;
  readonly newAllocationCid: string | undefined;
  readonly newRecipientAllocationCids: ReadonlyMap<string, string>;
}

export class SettlementVerificationError extends Error {
  constructor(
    readonly check: string,
    message: string,
  ) {
    super(message);
  }
}

const AMULET_TEMPLATE_SUFFIX = ':Splice.Amulet:Amulet';
const SEQUENCE_META = 'cantonstreams.dev/settlement-sequence';

function instrumentIdOf(value: unknown): { admin?: string; id?: string } {
  if (typeof value === 'string') return { id: value };
  if (value && typeof value === 'object') return value as { admin?: string; id?: string };
  return {};
}

export function verifySettlementTransaction(
  update: unknown,
  record: SettlementRecordState,
): VerifiedSettlement {
  const fail = (check: string, message: string): never => {
    throw new SettlementVerificationError(check, message);
  };
  const transaction = (update as any)?.update?.Transaction?.value;
  if (!transaction) fail('not_a_transaction', 'Settlement update is not a committed transaction');
  const updateId = String(transaction.updateId ?? '');
  const events: any[] = Array.isArray(transaction.events) ? transaction.events : [];
  const exercised = events.map((event) => event?.ExercisedEvent).filter(Boolean);
  const created = events.map((event) => event?.CreatedEvent).filter(Boolean);
  const settles = exercised.filter(
    (event) =>
      event.choice === 'SettlementFactory_SettleBatch' &&
      event.choiceArgument?.extraArgs?.meta?.values?.[STREAM_ID_META] === record.streamId,
  );
  if (settles.length !== 1) {
    fail('not_a_settlement_of_this_batch', `Update ${updateId} has ${settles.length} settlements of this batch`);
  }
  const settle = settles[0];
  const argument = settle.choiceArgument ?? {};
  const sequence = Number(argument.extraArgs?.meta?.values?.[SEQUENCE_META]);
  if (sequence !== record.settlementCount + 1) {
    fail('sequence_mismatch', `Settlement is sequence ${sequence}, expected ${record.settlementCount + 1}`);
  }

  const expectedAllocations = [
    record.currentAllocationCid ?? '',
    ...record.recipientAuthorizations.map((authorization) => authorization.allocationCid),
  ];
  const allocations: any[] = Array.isArray(argument.allocations) ? argument.allocations : [];
  const settledCids = allocations.map((allocation) => String(allocation?.allocationCid ?? ''));
  if (
    !record.currentAllocationCid ||
    settledCids.length !== expectedAllocations.length ||
    settledCids[0] !== record.currentAllocationCid ||
    [...settledCids].sort().join('|') !== [...expectedAllocations].sort().join('|')
  ) {
    fail('allocation_mismatch', 'The settlement did not use exactly the allocations this batch records');
  }
  const consumed = new Set(
    exercised.filter((event) => event.consuming === true).map((event) => String(event.contractId)),
  );
  const unconsumed = settledCids.filter((cid) => !consumed.has(cid));
  if (unconsumed.length > 0) {
    fail('allocation_not_consumed', `Allocations not consumed by the settlement: ${unconsumed.join(', ')}`);
  }

  const expectedLegs = calculateDistributionAmounts(
    record.grossAmountPerPeriod,
    record.grossAmountPerPeriod,
    record.legs,
  );
  const transferLegs: any[] = Array.isArray(argument.transferLegs) ? argument.transferLegs : [];
  if (transferLegs.length !== record.legs.length) {
    fail('leg_mismatch', `Settlement has ${transferLegs.length} legs, expected ${record.legs.length}`);
  }
  let gross = new Decimal(0);
  const receivedBy = new Map<string, Decimal>();
  for (const leg of record.legs) {
    const expected = expectedLegs.find((candidate) => candidate.legId === leg.legId);
    const actual = transferLegs.find((candidate) => candidate?.transferLegId === leg.legId);
    const instrument = instrumentIdOf(actual?.instrumentId);
    if (
      !expected ||
      !actual ||
      actual.sender?.owner !== record.payerAccount.owner ||
      actual.receiver?.owner !== leg.receiver.owner ||
      (actual.receiver?.id ?? '') !== (leg.receiver.id ?? '') ||
      instrument.id !== record.instrumentId.id ||
      (instrument.admin !== undefined && instrument.admin !== record.instrumentId.admin) ||
      !new Decimal(actual.amount ?? 0).eq(expected.amount)
    ) {
      fail('leg_mismatch', `Leg ${leg.legId} does not match the configured recipient, asset or amount`);
    }
    gross = gross.plus(actual.amount);
    const owner = String(leg.receiver.owner);
    receivedBy.set(owner, (receivedBy.get(owner) ?? new Decimal(0)).plus(actual.amount));
  }
  if (!gross.eq(record.grossAmountPerPeriod)) {
    fail('amount_mismatch', `Settlement moved ${gross.toFixed()}, expected ${record.grossAmountPerPeriod}`);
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
    for (const [receiver, amount] of receivedBy) {
      const delivered = created
        .filter(
          (event) =>
            String(event.templateId ?? '').endsWith(AMULET_TEMPLATE_SUFFIX) &&
            event.createArgument?.owner === receiver,
        )
        .reduce((sum, event) => sum.plus(event.createArgument?.amount?.initialAmount ?? 0), new Decimal(0));
      if (!delivered.eq(amount)) {
        fail('holding_mismatch', `${receiver} received ${delivered.toFixed()}, expected ${amount.toFixed()}`);
      }
    }
  }

  const remaining = new Decimal(record.totalFunded)
    .minus(record.totalGrossSettled)
    .minus(record.grossAmountPerPeriod);
  const createdCids = new Set(created.map((event) => String(event.contractId)));
  const nextOf = (index: number): string | undefined => {
    const next = results[index]?.output?.value?.nextIterationAllocationCid;
    return typeof next === 'string' && next ? next : undefined;
  };
  const replacements = settledCids.map((_, index) => nextOf(index));
  if (remaining.gt(0)) {
    if (replacements.some((cid) => !cid || !createdCids.has(cid))) {
      fail('replacement_mismatch', 'Funded runway remains but the settlement did not create every replacement allocation');
    }
  } else if (replacements[0]) {
    fail('replacement_mismatch', 'The runway is exhausted but the settlement rolled the payer allocation');
  }
  const newRecipientAllocationCids = new Map<string, string>();
  if (remaining.gt(0)) {
    for (const authorization of record.recipientAuthorizations) {
      const index = settledCids.indexOf(authorization.allocationCid);
      newRecipientAllocationCids.set(authorization.authorizationId, replacements[index]!);
    }
  }
  const settledAt = new Date(String(transaction.effectiveAt ?? transaction.recordTime ?? ''));
  if (!Number.isFinite(settledAt.getTime())) fail('settlement_time_missing', 'Settlement time is missing');
  return {
    updateId,
    settledAt,
    sequence,
    grossAmount: gross,
    newAllocationCid: remaining.gt(0) ? replacements[0] : undefined,
    newRecipientAllocationCids,
  };
}

export async function allocationCancelCommand(input: {
  readonly operator: string;
  readonly allocationCid: string;
  readonly registryApiUrl: string;
  readonly registryToken?: string | undefined;
}): Promise<{ command: unknown; disclosedContracts: ReadonlyArray<unknown> }> {
  const context = await fetchAllocationV2ChoiceContext({
    registryApiUrl: input.registryApiUrl,
    allocationId: input.allocationCid,
    action: 'cancel',
    token: input.registryToken,
  });
  return {
    command: exerciseCommand(
      ALLOCATION_V2_INTERFACE_ID,
      input.allocationCid,
      'Allocation_Cancel',
      buildAllocationCancelV2Json({ actors: [input.operator], choiceContextValues: context.values }),
    ),
    disclosedContracts: context.disclosedContracts ?? [],
  };
}

export function mergeDisclosures(lists: ReadonlyArray<ReadonlyArray<unknown>>): unknown[] {
  const seen = new Map<string, unknown>();
  for (const list of lists) {
    for (const entry of list) {
      const key = String((entry as { contractId?: unknown }).contractId ?? JSON.stringify(entry));
      if (!seen.has(key)) seen.set(key, entry);
    }
  }
  return [...seen.values()];
}

export async function cancelStreamAllocation(input: {
  readonly operator: string;
  readonly allocationCid: string;
  readonly registryApiUrl: string;
  readonly registryToken?: string | undefined;
  readonly commandId: string;
}): Promise<{ updateId: string }> {
  const context = await fetchAllocationV2ChoiceContext({
    registryApiUrl: input.registryApiUrl,
    allocationId: input.allocationCid,
    action: 'cancel',
    token: input.registryToken,
  });
  const response = await submitViaJson(
    'distribution-allocation-cancel',
    [input.operator],
    [
      exerciseCommand(
        ALLOCATION_V2_INTERFACE_ID,
        input.allocationCid,
        'Allocation_Cancel',
        buildAllocationCancelV2Json({
          actors: [input.operator],
          choiceContextValues: context.values,
        }),
      ),
    ],
    { commandId: input.commandId, disclosedContracts: context.disclosedContracts },
  );
  const updateId = updateIdOf(response);
  if (!updateId) throw new Error('Allocation_Cancel submitted but the ledger returned no updateId');
  return { updateId };
}
