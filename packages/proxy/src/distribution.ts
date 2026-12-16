import { createHash } from 'node:crypto';

import Decimal from 'decimal.js';
import {
  buildDistributionAllocationFactoryPlan,
  buildDistributionRecipientAllocationFactoryPlan,
  buildDistributionGroupSettlementPlan,
  buildDistributionSettlementFactoryPlan,
  calculateDistributionAmounts,
  fetchAllocationFactory,
  fetchSettlementFactory,
  validateDistribution,
  type AccountV2,
  type AllocationSettlementInfo,
  type DisclosedContract,
  type DistributionFundingMode,
  type DistributionGroupSettlementMember,
  type DistributionLeg,
  type DistributionRecipientAuthorization,
  type InstrumentIdV2,
  type NextIterationFunding,
} from '@canton-streams/sdk';

import { AuthError } from './auth.js';
import { createCommand, dec, exerciseCommand, submitViaJson, updateIdOf } from './v2-write.js';
import { listActiveContractsViaJson } from './v2-read.js';

export const DISTRIBUTION_STREAM_TID =
  '#canton-streams:CantonStreams.Stream.DistributionStream:DistributionStreamRecord';
export const DEFAULT_DISTRIBUTION_ALLOCATION_FACTORY_INTERFACE_ID =
  '#splice-api-token-allocation-instruction-v2:Splice.Api.Token.AllocationInstructionV2:AllocationFactory';
export const DEFAULT_DISTRIBUTION_SETTLEMENT_FACTORY_INTERFACE_ID =
  '#splice-api-token-allocation-v2:Splice.Api.Token.AllocationV2:SettlementFactory';

export interface CreateDistributionInput {
  readonly streamId: string;
  readonly operator: string;
  readonly payerAccount: AccountV2 & { readonly owner: string };
  readonly instrumentId: InstrumentIdV2;
  readonly grossAmountPerPeriod: Decimal.Value;
  readonly periodSeconds: number;
  readonly startTime: Date;
  readonly endTime?: Date | undefined;
  readonly legs: ReadonlyArray<DistributionLeg>;
  readonly fundingMode?: DistributionFundingMode | undefined;
  readonly observers?: ReadonlyArray<string> | undefined;
}

export interface PrepareDistributionFundingInput {
  readonly sender: string;
  readonly payerAccount: AccountV2 & { readonly owner: string };
  readonly instrumentId: InstrumentIdV2;
  readonly grossAmount: Decimal.Value;
  readonly grossAmountPerPeriod: Decimal.Value;
  readonly legs: ReadonlyArray<DistributionLeg>;
  readonly settlement: AllocationSettlementInfo;
  readonly settlementDeadline: Date;
  readonly requestedAt: Date;
  readonly inputHoldingCids: ReadonlyArray<string>;
  readonly nextIterationFunding?: NextIterationFunding['amounts'] | undefined;
  readonly registryApiUrl: string;
  readonly allocationFactoryInterfaceId: string;
  readonly registryToken?: string | undefined;
  readonly meta?: Readonly<Record<string, string>> | undefined;
}

export interface PreparedDistributionFunding {
  readonly factoryId: string;
  readonly command: Record<string, unknown>;
  readonly disclosedContracts: ReadonlyArray<DisclosedContract>;
  readonly settlementLegs: ReadonlyArray<{ readonly legId: string; readonly amount: string }>;
  readonly committedAmount: string;
}

export interface PrepareDistributionRecipientAuthorizationInput {
  readonly receiverAccount: AccountV2 & { readonly owner: string };
  readonly payerAccount: AccountV2 & { readonly owner: string };
  readonly instrumentId: InstrumentIdV2;
  readonly grossAmount: Decimal.Value;
  readonly grossAmountPerPeriod: Decimal.Value;
  readonly legs: ReadonlyArray<DistributionLeg>;
  readonly settlement: AllocationSettlementInfo;
  readonly settlementDeadline: Date;
  readonly requestedAt: Date;
  readonly registryApiUrl: string;
  readonly allocationFactoryInterfaceId: string;
  readonly registryToken?: string | undefined;
  readonly meta?: Readonly<Record<string, string>> | undefined;
}

export interface PreparedDistributionRecipientAuthorization {
  readonly factoryId: string;
  readonly command: Record<string, unknown>;
  readonly disclosedContracts: ReadonlyArray<DisclosedContract>;
  readonly settlementLegs: ReadonlyArray<{ readonly legId: string; readonly amount: string }>;
}

export interface PrepareDistributionSettlementInput {
  readonly payerAccount: AccountV2 & { readonly owner: string };
  readonly instrumentId: InstrumentIdV2;
  readonly grossAmount: Decimal.Value;
  readonly grossAmountPerPeriod: Decimal.Value;
  readonly legs: ReadonlyArray<DistributionLeg>;
  readonly settlement: AllocationSettlementInfo;
  readonly allocationCid: string;
  readonly recipientAuthorizations: ReadonlyArray<DistributionRecipientAuthorization>;
  readonly nextIterationFunding?: NextIterationFunding['amounts'] | undefined;
  readonly recipientAllocationsRolled?: boolean | undefined;
  readonly registryApiUrl: string;
  readonly settlementFactoryInterfaceId: string;
  readonly registryToken?: string | undefined;
  readonly meta?: Readonly<Record<string, string>> | undefined;
}

export interface PreparedDistributionSettlement {
  readonly factoryId: string;
  readonly command: Record<string, unknown>;
  readonly disclosedContracts: ReadonlyArray<DisclosedContract>;
  readonly settlementLegs: ReadonlyArray<{ readonly legId: string; readonly amount: string }>;
}

export interface DistributionRecordView extends Record<string, unknown> {
  readonly contractId: string;
  readonly streamId: string;
  readonly operator: string;
  readonly payerAccount: AccountV2 & { readonly owner: string };
  readonly instrumentId: InstrumentIdV2;
  readonly grossAmountPerPeriod: string;
  readonly periodSeconds: number;
  readonly startTime: string;
  readonly endTime?: string | undefined;
  readonly legs: ReadonlyArray<DistributionLeg>;
  readonly fundingMode: DistributionFundingMode;
  readonly totalFunded: string;
  readonly totalGrossSettled: string;
  readonly fundingCount: number;
  readonly settlementCount: number;
  readonly currentAllocationCid?: string | undefined;
  readonly originalAllocationId?: string | undefined;
  readonly lastFundingId?: string | undefined;
  readonly lastSettlementId?: string | undefined;
  readonly fundingIds: ReadonlyArray<string>;
  readonly settlementIds: ReadonlyArray<string>;
  readonly recipientAuthorizations: ReadonlyArray<DistributionRecipientAuthorization>;
  readonly recipientAuthorizationIds: ReadonlyArray<string>;
  readonly currentSettlementDeadline?: string | undefined;
  readonly status: string;
}

export function calculateDistributionAccruedGross(
  record: Pick<
    DistributionRecordView,
    'startTime' | 'endTime' | 'periodSeconds' | 'grossAmountPerPeriod'
  >,
  at: Date,
): Decimal {
  const start = new Date(record.startTime).getTime();
  const configuredEnd = record.endTime ? new Date(record.endTime).getTime() : at.getTime();
  const effectiveAt = Math.min(at.getTime(), configuredEnd);
  const elapsedPeriods = Math.max(
    0,
    Math.floor((effectiveAt - start) / (record.periodSeconds * 1000)),
  );
  return new Decimal(record.grossAmountPerPeriod).times(elapsedPeriods);
}

function accountToJson(account: AccountV2 & { readonly owner: string }): Record<string, unknown> {
  return { owner: account.owner, provider: account.provider ?? null, id: account.id };
}

function ruleToJson(rule: DistributionLeg['rule']): Record<string, unknown> {
  return rule.type === 'percentage'
    ? { tag: 'PercentageBps', value: { basisPoints: String(rule.basisPoints) } }
    : { tag: 'FixedAmountPerPeriod', value: { amount: dec(rule.amountPerPeriod) } };
}

export function buildDistributionCreateArguments(
  input: CreateDistributionInput,
): Record<string, unknown> {
  validateDistribution(input.grossAmountPerPeriod, input.legs);
  if (!Number.isSafeInteger(input.periodSeconds) || input.periodSeconds <= 0) {
    throw new Error('periodSeconds must be a positive safe integer');
  }
  if (input.endTime && input.endTime <= input.startTime) {
    throw new Error('endTime must be after startTime');
  }
  return {
    streamId: input.streamId,
    operator: input.operator,
    payerAccount: accountToJson(input.payerAccount),
    instrumentId: input.instrumentId,
    grossAmountPerPeriod: dec(input.grossAmountPerPeriod),
    periodSeconds: String(input.periodSeconds),
    startTime: input.startTime.toISOString(),
    endTime: input.endTime?.toISOString() ?? null,
    legs: input.legs.map((leg) => ({
      legId: leg.legId,
      receiver: accountToJson(leg.receiver as AccountV2 & { readonly owner: string }),
      rule: ruleToJson(leg.rule),
    })),
    fundingMode: input.fundingMode ?? 'EscrowFunding',
    totalFunded: dec(0),
    totalGrossSettled: dec(0),
    fundingCount: '0',
    settlementCount: '0',
    currentAllocationCid: null,
    originalAllocationId: null,
    lastFundingId: null,
    lastSettlementId: null,
    fundingIds: [],
    settlementIds: [],
    recipientAuthorizations: [],
    recipientAuthorizationIds: [],
    currentSettlementDeadline: null,
    status: 'AwaitingFunding',
    observers: [...(input.observers ?? [])],
  };
}

export async function createDistributionViaJson(
  input: CreateDistributionInput,
): Promise<{ updateId: string }> {
  const response = await submitViaJson(
    'distribution-create',
    [input.operator],
    [createCommand(DISTRIBUTION_STREAM_TID, buildDistributionCreateArguments(input))],
  );
  const updateId = updateIdOf(response);
  if (!updateId)
    throw new Error('Distribution create submitted but the ledger returned no updateId');
  return { updateId };
}

function decodeRule(rule: any): DistributionLeg['rule'] {
  const tag = rule?.tag ?? rule?.variant_constructor;
  const value = rule?.value ?? {};
  if (tag === 'FixedAmountPerPeriod') {
    return { type: 'fixed', amountPerPeriod: String(value.amount ?? '0') };
  }
  return { type: 'percentage', basisPoints: Number(value.basisPoints ?? 0) };
}

export function decodeDistributionRecord(
  createArgument: any,
  contractId: string,
): DistributionRecordView {
  return {
    contractId,
    streamId: createArgument?.streamId ?? '',
    operator: createArgument?.operator ?? '',
    payerAccount: createArgument?.payerAccount ?? { owner: '', provider: null, id: '' },
    instrumentId: createArgument?.instrumentId ?? { admin: '', id: '' },
    grossAmountPerPeriod: String(createArgument?.grossAmountPerPeriod ?? '0'),
    periodSeconds: Number(createArgument?.periodSeconds ?? 0),
    startTime: createArgument?.startTime,
    endTime: createArgument?.endTime ?? undefined,
    legs: Array.isArray(createArgument?.legs)
      ? createArgument.legs.map((leg: any) => ({
          legId: leg?.legId ?? '',
          receiver: leg?.receiver ?? { owner: '', provider: null, id: '' },
          rule: decodeRule(leg?.rule),
        }))
      : [],
    fundingMode: createArgument?.fundingMode ?? 'EscrowFunding',
    totalFunded: String(createArgument?.totalFunded ?? '0'),
    totalGrossSettled: String(createArgument?.totalGrossSettled ?? '0'),
    fundingCount: Number(createArgument?.fundingCount ?? 0),
    settlementCount: Number(createArgument?.settlementCount ?? 0),
    currentAllocationCid: createArgument?.currentAllocationCid ?? undefined,
    originalAllocationId: createArgument?.originalAllocationId ?? undefined,
    lastFundingId: createArgument?.lastFundingId ?? undefined,
    lastSettlementId: createArgument?.lastSettlementId ?? undefined,
    fundingIds: Array.isArray(createArgument?.fundingIds) ? createArgument.fundingIds : [],
    settlementIds: Array.isArray(createArgument?.settlementIds) ? createArgument.settlementIds : [],
    recipientAuthorizations: Array.isArray(createArgument?.recipientAuthorizations)
      ? createArgument.recipientAuthorizations.map((authorization: any) => ({
          receiver: authorization?.receiver ?? { owner: '', provider: null, id: '' },
          authorizationId: String(authorization?.authorizationId ?? ''),
          allocationCid: String(authorization?.allocationCid ?? ''),
        }))
      : [],
    recipientAuthorizationIds: Array.isArray(createArgument?.recipientAuthorizationIds)
      ? createArgument.recipientAuthorizationIds
      : [],
    currentSettlementDeadline: createArgument?.currentSettlementDeadline ?? undefined,
    status: createArgument?.status ?? 'AwaitingFunding',
  };
}

export function listDistributionsViaJson(operator: string): Promise<DistributionRecordView[]> {
  return listActiveContractsViaJson(
    operator,
    DISTRIBUTION_STREAM_TID,
    decodeDistributionRecord,
  ) as Promise<DistributionRecordView[]>;
}

export async function prepareDistributionFunding(
  input: PrepareDistributionFundingInput,
): Promise<PreparedDistributionFunding> {
  const basePlan = buildDistributionAllocationFactoryPlan({
    sender: input.sender,
    payerAccount: input.payerAccount,
    instrumentId: input.instrumentId,
    grossAmount: input.grossAmount,
    grossAmountPerPeriod: input.grossAmountPerPeriod,
    legs: input.legs,
    settlement: input.settlement,
    settlementDeadline: input.settlementDeadline,
    requestedAt: input.requestedAt,
    inputHoldingCids: input.inputHoldingCids,
    nextIterationFunding: input.nextIterationFunding,
    meta: input.meta,
  });
  const factory = await fetchAllocationFactory(
    input.registryApiUrl,
    { version: 'v2', choiceArguments: basePlan.choiceArguments },
    input.registryToken ? { token: input.registryToken } : undefined,
  );
  const finalPlan = buildDistributionAllocationFactoryPlan({
    sender: input.sender,
    payerAccount: input.payerAccount,
    instrumentId: input.instrumentId,
    grossAmount: input.grossAmount,
    grossAmountPerPeriod: input.grossAmountPerPeriod,
    legs: input.legs,
    settlement: input.settlement,
    settlementDeadline: input.settlementDeadline,
    requestedAt: input.requestedAt,
    inputHoldingCids: input.inputHoldingCids,
    nextIterationFunding: input.nextIterationFunding,
    choiceContextValues: factory.choiceContext.values,
    meta: input.meta,
  });
  const committedAmount = Object.values(
    input.nextIterationFunding ?? { [input.instrumentId.id]: input.grossAmount },
  ).reduce<Decimal>(
    (sum, amount) => sum.plus(amount),
    new Decimal(0),
  );
  return {
    factoryId: factory.factoryId,
    command: {
      ExerciseCommand: {
        templateId: input.allocationFactoryInterfaceId,
        contractId: factory.factoryId,
        choice: 'AllocationFactory_Allocate',
        choiceArgument: finalPlan.choiceArguments,
      },
    },
    disclosedContracts: factory.choiceContext.disclosedContracts ?? [],
    settlementLegs: finalPlan.settlementLegs.map((leg) => ({
      legId: leg.legId,
      amount: leg.amount.toFixed(10),
    })),
    committedAmount: committedAmount.toFixed(10),
  };
}

export async function prepareDistributionRecipientAuthorization(
  input: PrepareDistributionRecipientAuthorizationInput,
): Promise<PreparedDistributionRecipientAuthorization> {
  const buildPlan = (choiceContextValues?: Readonly<Record<string, unknown>>) =>
    buildDistributionRecipientAllocationFactoryPlan({
      receiverAccount: input.receiverAccount,
      payerAccount: input.payerAccount,
      instrumentId: input.instrumentId,
      grossAmount: input.grossAmount,
      grossAmountPerPeriod: input.grossAmountPerPeriod,
      legs: input.legs,
      settlement: input.settlement,
      settlementDeadline: input.settlementDeadline,
      requestedAt: input.requestedAt,
      choiceContextValues,
      meta: input.meta,
    });
  const basePlan = buildPlan();
  const factory = await fetchAllocationFactory(
    input.registryApiUrl,
    { version: 'v2', choiceArguments: basePlan.choiceArguments },
    input.registryToken ? { token: input.registryToken } : undefined,
  );
  const finalPlan = buildPlan(factory.choiceContext.values);
  return {
    factoryId: factory.factoryId,
    command: {
      ExerciseCommand: {
        templateId: input.allocationFactoryInterfaceId,
        contractId: factory.factoryId,
        choice: 'AllocationFactory_Allocate',
        choiceArgument: finalPlan.choiceArguments,
      },
    },
    disclosedContracts: factory.choiceContext.disclosedContracts ?? [],
    settlementLegs: finalPlan.settlementLegs.map((leg) => ({
      legId: leg.legId,
      amount: leg.amount.toFixed(10),
    })),
  };
}

export async function prepareDistributionSettlement(
  input: PrepareDistributionSettlementInput,
): Promise<PreparedDistributionSettlement> {
  const basePlan = buildDistributionSettlementFactoryPlan({
    payerAccount: input.payerAccount,
    instrumentId: input.instrumentId,
    grossAmount: input.grossAmount,
    grossAmountPerPeriod: input.grossAmountPerPeriod,
    legs: input.legs,
    settlement: input.settlement,
    allocationCid: input.allocationCid,
    recipientAuthorizations: input.recipientAuthorizations,
    nextIterationFunding: input.nextIterationFunding,
    recipientAllocationsRolled: input.recipientAllocationsRolled,
    meta: input.meta,
  });
  const factory = await fetchSettlementFactory(
    input.registryApiUrl,
    { choiceArguments: basePlan.choiceArguments },
    input.registryToken ? { token: input.registryToken } : undefined,
  );
  const finalPlan = buildDistributionSettlementFactoryPlan({
    payerAccount: input.payerAccount,
    instrumentId: input.instrumentId,
    grossAmount: input.grossAmount,
    grossAmountPerPeriod: input.grossAmountPerPeriod,
    legs: input.legs,
    settlement: input.settlement,
    allocationCid: input.allocationCid,
    recipientAuthorizations: input.recipientAuthorizations,
    nextIterationFunding: input.nextIterationFunding,
    recipientAllocationsRolled: input.recipientAllocationsRolled,
    choiceContextValues: factory.choiceContext.values,
    meta: input.meta,
  });
  return {
    factoryId: factory.factoryId,
    command: {
      ExerciseCommand: {
        templateId: input.settlementFactoryInterfaceId,
        contractId: factory.factoryId,
        choice: 'SettlementFactory_SettleBatch',
        choiceArgument: finalPlan.choiceArguments,
      },
    },
    disclosedContracts: factory.choiceContext.disclosedContracts ?? [],
    settlementLegs: finalPlan.settlementLegs.map((leg) => ({
      legId: leg.legId,
      amount: leg.amount.toFixed(10),
    })),
  };
}

export interface PrepareDistributionGroupSettlementInput {
  readonly payerAccount: AccountV2 & { readonly owner: string };
  readonly instrumentId: InstrumentIdV2;
  readonly settlement: AllocationSettlementInfo;
  readonly payerAllocationCid: string;
  readonly payerNextIterationFunding?: NextIterationFunding['amounts'] | undefined;
  readonly members: ReadonlyArray<DistributionGroupSettlementMember>;
  readonly registryApiUrl: string;
  readonly settlementFactoryInterfaceId: string;
  readonly registryToken?: string | undefined;
  readonly meta?: Readonly<Record<string, string>> | undefined;
}

export async function prepareDistributionGroupSettlement(
  input: PrepareDistributionGroupSettlementInput,
): Promise<PreparedDistributionSettlement> {
  const plan = (choiceContextValues?: Readonly<Record<string, unknown>>) =>
    buildDistributionGroupSettlementPlan({
      payerAccount: input.payerAccount,
      instrumentId: input.instrumentId,
      settlement: input.settlement,
      payerAllocationCid: input.payerAllocationCid,
      payerNextIterationFunding: input.payerNextIterationFunding,
      members: input.members,
      choiceContextValues,
      meta: input.meta,
    });
  const factory = await fetchSettlementFactory(
    input.registryApiUrl,
    { choiceArguments: plan().choiceArguments },
    input.registryToken ? { token: input.registryToken } : undefined,
  );
  const finalPlan = plan(factory.choiceContext.values);
  return {
    factoryId: factory.factoryId,
    command: {
      ExerciseCommand: {
        templateId: input.settlementFactoryInterfaceId,
        contractId: factory.factoryId,
        choice: 'SettlementFactory_SettleBatch',
        choiceArgument: finalPlan.choiceArguments,
      },
    },
    disclosedContracts: factory.choiceContext.disclosedContracts ?? [],
    settlementLegs: finalPlan.settlementLegs.map((leg) => ({
      legId: leg.legId,
      amount: leg.amount.toFixed(10),
    })),
  };
}

export interface RecordChoice {
  readonly contractId: string;
  readonly choice: string;
  readonly argument: Record<string, unknown>;
}

export async function submitRecordChoicesViaJson(
  tag: string,
  operator: string,
  choices: ReadonlyArray<RecordChoice>,
  commandId?: string,
): Promise<{ updateId: string }> {
  const response = await submitViaJson(
    tag,
    [operator],
    choices.map((entry) => exerciseCommand(DISTRIBUTION_STREAM_TID, entry.contractId, entry.choice, entry.argument)),
    commandId ? { commandId } : {},
  );
  const updateId = updateIdOf(response);
  if (!updateId) throw new Error(`${tag} submitted but the ledger returned no updateId`);
  return { updateId };
}

export async function createDistributionsViaJson(
  inputs: ReadonlyArray<CreateDistributionInput>,
  commandId?: string,
): Promise<{ updateId: string }> {
  const response = await submitViaJson(
    'distribution-create',
    [inputs[0]!.operator],
    inputs.map((input) => createCommand(DISTRIBUTION_STREAM_TID, buildDistributionCreateArguments(input))),
    commandId ? { commandId } : {},
  );
  const updateId = updateIdOf(response);
  if (!updateId) throw new Error('Distribution create submitted but the ledger returned no updateId');
  return { updateId };
}

export function fundingArgument(input: {
  readonly amount: Decimal.Value;
  readonly fundingId: string;
  readonly allocationCid: string;
  readonly settlementDeadline: Date;
  readonly expectedSequence: number;
}): Record<string, unknown> {
  return {
    amount: dec(input.amount),
    fundingId: input.fundingId,
    allocationCid: input.allocationCid,
    originalAllocationCid: null,
    settlementDeadline: input.settlementDeadline.toISOString(),
    expectedSequence: String(input.expectedSequence),
  };
}

export function settlementArgument(input: {
  readonly grossAmount: Decimal.Value;
  readonly grossAmountPerPeriod: Decimal.Value;
  readonly legs: ReadonlyArray<DistributionLeg>;
  readonly settlementId: string;
  readonly settledAt: Date;
  readonly newAllocationCid?: string | undefined;
  readonly newRecipientAuthorizations: ReadonlyArray<DistributionRecipientAuthorization>;
  readonly expectedSequence: number;
}): Record<string, unknown> {
  const settledLegs = calculateDistributionAmounts(input.grossAmount, input.grossAmountPerPeriod, input.legs);
  return {
    grossAmount: dec(input.grossAmount),
    settledLegs: settledLegs.map((leg) => ({ legId: leg.legId, amount: leg.amount.toFixed(10) })),
    settlementId: input.settlementId,
    settledAt: input.settledAt.toISOString(),
    newAllocationCid: input.newAllocationCid ?? null,
    newRecipientAuthorizations: input.newRecipientAuthorizations.map((authorization) => ({
      receiver: accountToJson(authorization.receiver as AccountV2 & { readonly owner: string }),
      authorizationId: authorization.authorizationId,
      allocationCid: authorization.allocationCid,
    })),
    expectedSequence: String(input.expectedSequence),
  };
}

async function submitChoice(
  tag: string,
  operator: string,
  contractId: string,
  choice: string,
  argument: Record<string, unknown>,
): Promise<{ updateId: string }> {
  const response = await submitViaJson(
    tag,
    [operator],
    [exerciseCommand(DISTRIBUTION_STREAM_TID, contractId, choice, argument)],
  );
  const updateId = updateIdOf(response);
  if (!updateId) throw new Error(`${choice} submitted but the ledger returned no updateId`);
  return { updateId };
}

export function recordDistributionFundingViaJson(input: {
  readonly operator: string;
  readonly contractId: string;
  readonly amount: Decimal.Value;
  readonly fundingId: string;
  readonly allocationCid: string;
  readonly originalAllocationCid?: string | undefined;
  readonly settlementDeadline: Date;
  readonly expectedSequence: number;
}): Promise<{ updateId: string }> {
  return submitChoice(
    'distribution-funding',
    input.operator,
    input.contractId,
    'RecordDistributionFunding',
    {
      amount: dec(input.amount),
      fundingId: input.fundingId,
      allocationCid: input.allocationCid,
      originalAllocationCid: input.originalAllocationCid ?? null,
      settlementDeadline: input.settlementDeadline.toISOString(),
      expectedSequence: String(input.expectedSequence),
    },
  );
}

export function recordDistributionRecipientAuthorizationViaJson(input: {
  readonly operator: string;
  readonly contractId: string;
  readonly receiver: AccountV2 & { readonly owner: string };
  readonly authorizationId: string;
  readonly allocationCid: string;
  readonly expectedCount: number;
}): Promise<{ updateId: string }> {
  return submitChoice(
    'distribution-recipient-authorization',
    input.operator,
    input.contractId,
    'RecordDistributionRecipientAuthorization',
    {
      receiver: accountToJson(input.receiver),
      authorizationId: input.authorizationId,
      allocationCid: input.allocationCid,
      expectedCount: String(input.expectedCount),
    },
  );
}

export function activateDistributionViaJson(
  operator: string,
  contractId: string,
): Promise<{ updateId: string }> {
  return submitChoice('distribution-activate', operator, contractId, 'ActivateDistribution', {});
}

export function recordDistributionSettlementViaJson(input: {
  readonly operator: string;
  readonly contractId: string;
  readonly grossAmount: Decimal.Value;
  readonly grossAmountPerPeriod: Decimal.Value;
  readonly legs: ReadonlyArray<DistributionLeg>;
  readonly settlementId: string;
  readonly settledAt: Date;
  readonly newAllocationCid?: string | undefined;
  readonly newRecipientAuthorizations: ReadonlyArray<DistributionRecipientAuthorization>;
  readonly expectedSequence: number;
}): Promise<{ updateId: string }> {
  const settledLegs = calculateDistributionAmounts(
    input.grossAmount,
    input.grossAmountPerPeriod,
    input.legs,
  );
  return submitChoice(
    'distribution-settlement',
    input.operator,
    input.contractId,
    'RecordDistributionSettlement',
    {
      grossAmount: dec(input.grossAmount),
      settledLegs: settledLegs.map((leg) => ({ legId: leg.legId, amount: leg.amount.toFixed(10) })),
      settlementId: input.settlementId,
      settledAt: input.settledAt.toISOString(),
      newAllocationCid: input.newAllocationCid ?? null,
      newRecipientAuthorizations: input.newRecipientAuthorizations.map((authorization) => ({
        receiver: accountToJson(authorization.receiver),
        authorizationId: authorization.authorizationId,
        allocationCid: authorization.allocationCid,
      })),
      expectedSequence: String(input.expectedSequence),
    },
  );
}

export function changeDistributionStateViaJson(
  operator: string,
  contractId: string,
  action: 'pause' | 'resume' | 'complete' | 'cancel',
  releasedAllocationCid?: string,
): Promise<{ updateId: string }> {
  const choices = {
    pause: 'PauseDistribution',
    resume: 'ResumeDistribution',
    complete: 'CompleteDistribution',
    cancel: 'CancelDistribution',
  } as const;
  return submitChoice(
    `distribution-${action}`,
    operator,
    contractId,
    choices[action],
    action === 'cancel' ? { releasedAllocationCid: releasedAllocationCid ?? null } : {},
  );
}

function minPeriodSeconds(): number {
  const configured = Number(process.env['PROXY_BATCH_MIN_PERIOD_SECONDS'] ?? 300);
  return Number.isSafeInteger(configured) && configured >= 60 ? configured : 300;
}

function maxPeriods(): number {
  const configured = Number(process.env['PROXY_BATCH_MAX_PERIODS'] ?? 80);
  return Number.isSafeInteger(configured) && configured >= 1 ? configured : 80;
}

function describeSeconds(seconds: number): string {
  if (seconds % 86_400 === 0) return seconds === 86_400 ? '1 day' : `${seconds / 86_400} days`;
  if (seconds % 3_600 === 0) return seconds === 3_600 ? '1 hour' : `${seconds / 3_600} hours`;
  if (seconds % 60 === 0) return seconds === 60 ? '1 minute' : `${seconds / 60} minutes`;
  return `${seconds} seconds`;
}

export const SELF_SERVE_LIMITS = {
  minPeriodSeconds: minPeriodSeconds(),
  maxPeriodSeconds: 31 * 86_400,
  maxPeriods: maxPeriods(),
  maxLegs: 25,
  maxStartSkewMs: 5 * 60_000,
  maxStartAheadMs: 30 * 86_400_000,
} as const;

export interface SelfServeDistributionInput {
  readonly caller: string;
  readonly payerAccount: AccountV2 & { readonly owner: string };
  readonly legs: ReadonlyArray<DistributionLeg>;
  readonly periodSeconds: number;
  readonly startTime: Date;
  readonly endTime: Date | undefined;
  readonly now: Date;
}

export interface SelfServeDistributionPlan {
  readonly payerAccount: AccountV2 & { readonly owner: string };
  readonly legs: ReadonlyArray<DistributionLeg>;
  readonly grossAmountPerPeriod: Decimal;
  readonly periods: number;
}

function invalidBatch(message: string): AuthError {
  return new AuthError(400, 'invalid_batch_stream', message);
}

export function validateSelfServeDistribution(
  input: SelfServeDistributionInput,
): SelfServeDistributionPlan {
  if (input.payerAccount.owner !== input.caller) {
    throw new AuthError(403, 'role_mismatch', 'A batch stream can only be created by the party that funds it');
  }
  if (input.payerAccount.provider || input.payerAccount.id !== '') {
    throw invalidBatch('Batch streams fund from the payer party itself; provider and account id must be empty');
  }
  if (input.legs.length === 0 || input.legs.length > SELF_SERVE_LIMITS.maxLegs) {
    throw invalidBatch(`A batch stream needs between 1 and ${SELF_SERVE_LIMITS.maxLegs} recipients`);
  }
  const receivers = new Set<string>();
  const legs = input.legs.map((leg, index) => {
    if (leg.rule.type !== 'fixed') {
      throw invalidBatch('Batch streams pay a fixed amount to each recipient every period');
    }
    const amount = new Decimal(leg.rule.amountPerPeriod);
    if (!amount.isFinite() || amount.lte(0)) {
      throw invalidBatch(`Recipient ${index + 1}: amount per period must be greater than zero`);
    }
    if (amount.decimalPlaces() > 10) {
      throw invalidBatch(`Recipient ${index + 1}: amount per period allows at most 10 decimal places`);
    }
    if (leg.receiver.provider || leg.receiver.id !== '') {
      throw invalidBatch(`Recipient ${index + 1}: provider and account id must be empty`);
    }
    const owner = leg.receiver.owner;
    if (!owner) {
      throw invalidBatch(`Recipient ${index + 1}: party is required`);
    }
    if (owner === input.caller) {
      throw invalidBatch(`Recipient ${index + 1}: the payer cannot also be a recipient`);
    }
    if (receivers.has(owner)) {
      throw invalidBatch(`Recipient ${index + 1}: each party can appear only once`);
    }
    receivers.add(owner);
    return {
      legId: `r${index + 1}`,
      receiver: { owner, id: '' },
      rule: { type: 'fixed' as const, amountPerPeriod: amount.toFixed(10) },
    };
  });
  const grossAmountPerPeriod = legs.reduce(
    (sum, leg) => sum.plus(leg.rule.amountPerPeriod),
    new Decimal(0),
  );
  if (
    !Number.isSafeInteger(input.periodSeconds) ||
    input.periodSeconds < SELF_SERVE_LIMITS.minPeriodSeconds ||
    input.periodSeconds > SELF_SERVE_LIMITS.maxPeriodSeconds
  ) {
    throw invalidBatch(
      `Pay every ${describeSeconds(SELF_SERVE_LIMITS.minPeriodSeconds)} at the shortest and every ${describeSeconds(SELF_SERVE_LIMITS.maxPeriodSeconds)} at the longest`,
    );
  }
  const start = input.startTime.getTime();
  const now = input.now.getTime();
  if (start < now - SELF_SERVE_LIMITS.maxStartSkewMs) {
    throw invalidBatch('Start time must not be in the past');
  }
  if (start > now + SELF_SERVE_LIMITS.maxStartAheadMs) {
    throw invalidBatch('Start time must be within the next 30 days');
  }
  if (!input.endTime) {
    throw invalidBatch('A batch stream needs an end time');
  }
  const span = input.endTime.getTime() - start;
  const periods = span / (input.periodSeconds * 1000);
  if (!Number.isInteger(periods) || periods < 1 || periods > SELF_SERVE_LIMITS.maxPeriods) {
    throw invalidBatch(
      `The schedule must cover a whole number of periods between 1 and ${SELF_SERVE_LIMITS.maxPeriods}`,
    );
  }
  return {
    payerAccount: { owner: input.caller, id: '' },
    legs,
    grossAmountPerPeriod,
    periods,
  };
}

export function selfServeStreamId(payer: string, idempotencyKey: string): string {
  const hex = createHash('sha256').update(`batch-stream|${payer}|${idempotencyKey}`).digest('hex');
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function trimDecimal(value: Decimal): string {
  return value.toFixed(10).replace(/\.?0+$/, '');
}

export function projectDistributionFor(
  record: DistributionRecordView,
  party: string,
  fullAccess: boolean,
): Record<string, unknown> {
  if (fullAccess || record.payerAccount.owner === party) {
    return { ...record, viewerRole: record.payerAccount.owner === party ? 'payer' : 'operator' };
  }
  const ownLegs = record.legs.filter((leg) => leg.receiver.owner === party);
  const perPeriod = ownLegs.reduce(
    (sum, leg) =>
      leg.rule.type === 'fixed'
        ? sum.plus(leg.rule.amountPerPeriod)
        : sum.plus(new Decimal(record.grossAmountPerPeriod).times(leg.rule.basisPoints).div(10_000)),
    new Decimal(0),
  );
  const settled = ownLegs.reduce(
    (sum, leg) =>
      leg.rule.type === 'fixed'
        ? sum.plus(new Decimal(leg.rule.amountPerPeriod).times(record.settlementCount))
        : sum.plus(new Decimal(record.totalGrossSettled).times(leg.rule.basisPoints).div(10_000)),
    new Decimal(0),
  );
  return {
    contractId: record.contractId,
    streamId: record.streamId,
    operator: record.operator,
    payerAccount: { owner: record.payerAccount.owner, provider: null, id: '' },
    instrumentId: record.instrumentId,
    periodSeconds: record.periodSeconds,
    startTime: record.startTime,
    endTime: record.endTime,
    fundingMode: record.fundingMode,
    status: record.status,
    settlementCount: record.settlementCount,
    currentSettlementDeadline: record.currentSettlementDeadline,
    legs: ownLegs.map((leg) => ({ legId: leg.legId, receiver: leg.receiver, rule: leg.rule })),
    recipientAuthorizations: record.recipientAuthorizations
      .filter((authorization) => authorization.receiver.owner === party)
      .map((authorization) => ({
        receiver: authorization.receiver,
        authorizationId: authorization.authorizationId,
      })),
    ownAmountPerPeriod: trimDecimal(perPeriod),
    ownSettledTotal: trimDecimal(settled),
    fundedPeriods: new Decimal(record.grossAmountPerPeriod).gt(0)
      ? new Decimal(record.totalFunded).div(record.grossAmountPerPeriod).floor().toNumber()
      : 0,
    viewerRole: 'recipient',
  };
}

export const BATCH_NAME_MAX_LENGTH = 80;

export function readStreamLayout(value: unknown, legCount: number): 'stream' | undefined {
  if (value === undefined || value === null || value === 'batch') return undefined;
  if (value !== 'stream') {
    throw new AuthError(400, 'invalid_batch_stream', 'kind must be stream or batch');
  }
  if (legCount !== 1) {
    throw new AuthError(400, 'invalid_batch_stream', 'A stream pays exactly one recipient; use a batch stream for more');
  }
  return 'stream';
}

export function readBatchName(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new AuthError(400, 'invalid_batch_stream', 'name must be text');
  }
  const name = value.trim().replace(/\s+/g, ' ');
  if (!name) return undefined;
  if (name.length > BATCH_NAME_MAX_LENGTH || /[\u0000-\u001f\u007f<>]/.test(name)) {
    throw new AuthError(
      400,
      'invalid_batch_stream',
      `name must be at most ${BATCH_NAME_MAX_LENGTH} characters without control characters or angle brackets`,
    );
  }
  return name;
}

export interface SelfServeTerms {
  readonly instrumentId: { admin: string; id: string };
  readonly periodSeconds: number;
  readonly startTime: Date;
  readonly endTime: Date | undefined;
  readonly legs: readonly DistributionLeg[];
}

function sameInstant(left: string | Date | null | undefined, right: Date | undefined): boolean {
  if (!left || !right) return !left && !right;
  return new Date(left).getTime() === right.getTime();
}

export function sameSelfServeTerms(record: DistributionRecordView, terms: SelfServeTerms): boolean {
  if (record.instrumentId.admin !== terms.instrumentId.admin || record.instrumentId.id !== terms.instrumentId.id) {
    return false;
  }
  if (Number(record.periodSeconds) !== terms.periodSeconds) return false;
  if (!sameInstant(record.startTime, terms.startTime) || !sameInstant(record.endTime, terms.endTime)) return false;
  if (record.legs.length !== terms.legs.length) return false;
  return record.legs.every((leg, index) => {
    const other = terms.legs[index]!;
    if (leg.receiver.owner !== other.receiver.owner || (leg.receiver.id ?? '') !== (other.receiver.id ?? '')) {
      return false;
    }
    if (leg.rule.type !== 'fixed' || other.rule.type !== 'fixed') return false;
    return new Decimal(leg.rule.amountPerPeriod).eq(other.rule.amountPerPeriod);
  });
}
