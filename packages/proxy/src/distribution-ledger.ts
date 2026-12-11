import {
  buildAllocationCancelV2Json,
  fetchAllocationV2ChoiceContext,
} from '@canton-streams/sdk';

import { jsonLedger } from './v2-read.js';
import { exerciseCommand, submitViaJson, updateIdOf } from './v2-write.js';

export const ALLOCATION_V2_INTERFACE_ID =
  '#splice-api-token-allocation-v2:Splice.Api.Token.AllocationV2:Allocation';

const STREAM_ID_META = 'cantonstreams.dev/stream-id';
const AUTHORIZATION_ID_META = 'cantonstreams.dev/recipient-authorization-id';

export interface StreamAllocation {
  readonly cid: string;
  readonly streamId: string | undefined;
  readonly settlementId: string | undefined;
  readonly authorizer: string | undefined;
  readonly hasRunway: boolean;
  readonly settlementDeadline: string | undefined;
  readonly authorizationId: string | undefined;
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
  };
}

export async function listStreamAllocations(
  operator: string,
  streamId: string,
): Promise<StreamAllocation[]> {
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
    .map(decodeStreamAllocation)
    .filter((allocation) => allocation.streamId === streamId);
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
): AllocationConsumption {
  const transaction = (update as any)?.update?.Transaction?.value ?? {};
  const updateId = String(transaction.updateId ?? '');
  const events: any[] = Array.isArray(transaction.events) ? transaction.events : [];
  const exercised = events.map((event) => event?.ExercisedEvent).filter(Boolean);
  const settle = exercised.find(
    (event) =>
      event.choice === 'SettlementFactory_SettleBatch' &&
      event.choiceArgument?.extraArgs?.meta?.values?.[STREAM_ID_META] === streamId,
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
