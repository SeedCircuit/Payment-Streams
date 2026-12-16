import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  CreateBatchStreamParams,
  DistributionRecord,
  DistributionStatus,
} from '../api/client.js';
import {
  authorizeDistributionReceiptWithWallet,
  fundBatchWithWallet,
  fundDistributionWithWallet,
  type FundBatchParams,
} from '../lib/distributionWallet.js';
import { useCantonClient } from './useCantonClient.js';
import { useFeatures } from './useFeatures.js';
import { effectiveStatus, isAuthorized } from '../lib/distributionSchedule.js';

export function useDistributions(filter?: { streamId?: string; status?: DistributionStatus }) {
  const client = useCantonClient();
  return useQuery({
    queryKey: ['distributions', filter],
    queryFn: () => client!.listDistributions(filter),
    enabled: !!client,
    refetchInterval: 15_000,
  });
}

export function awaitingYourAuthorization(records: readonly DistributionRecord[], party: string): DistributionRecord[] {
  return records.filter(
    (record) =>
      record.viewerRole === 'recipient' &&
      effectiveStatus(record) === 'AwaitingRecipients' &&
      !record.replacedBy &&
      record.legs.some((leg) => leg.receiver.owner === party && !isAuthorized(record, leg.receiver)),
  );
}

export function useAwaitingAuthorization(party: string | null) {
  const client = useCantonClient();
  const features = useFeatures();
  const query = useQuery({
    queryKey: ['distributions', undefined],
    queryFn: () => client!.listDistributions(undefined),
    enabled: !!client && !!party && features.isEnabled('distributions'),
    refetchInterval: 15_000,
  });
  return party && query.data ? awaitingYourAuthorization(query.data, party) : [];
}

export function useFundDistribution() {
  const client = useCantonClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: {
      record: DistributionRecord;
      payerParty: string;
      periods: number;
      settlementDeadline: Date;
      holdingTemplateId?: string;
    }) => fundDistributionWithWallet(client!, params),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['distributions'] });
    },
  });
}

export function useAuthorizeDistributionReceipt() {
  const client = useCantonClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: {
      record: DistributionRecord;
      receiverParty: string;
      receiverAccount: DistributionRecord['legs'][number]['receiver'];
    }) => authorizeDistributionReceiptWithWallet(client!, params),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['distributions'] });
    },
  });
}

export function useCreateDistribution() {
  const client = useCantonClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: CreateBatchStreamParams) => client!.createDistribution(params),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['distributions'] });
    },
  });
}

export function useCancelDistribution() {
  const client = useCantonClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (contractId: string) => client!.cancelDistribution(contractId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['distributions'] });
    },
  });
}

function useDistributionMutation<TParams, TResult>(
  run: (client: NonNullable<ReturnType<typeof useCantonClient>>, params: TParams) => Promise<TResult>,
) {
  const client = useCantonClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: TParams) => run(client!, params),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['distributions'] });
    },
  });
}

export function useFundBatch() {
  return useDistributionMutation((client, params: FundBatchParams) =>
    fundBatchWithWallet(client, params),
  );
}

export function usePauseDistribution() {
  return useDistributionMutation((client, contractId: string) =>
    client.pauseDistribution(contractId),
  );
}

export function useResumeDistribution() {
  return useDistributionMutation((client, contractId: string) =>
    client.resumeDistribution(contractId),
  );
}

export function useStopDistributionMember() {
  return useDistributionMutation((client, contractId: string) =>
    client.stopDistributionMember(contractId),
  );
}

export function useChangeDistributionAmount() {
  return useDistributionMutation(
    (client, params: { contractId: string; amountPerPeriod: string }) =>
      client.changeDistributionAmount(params.contractId, params.amountPerPeriod),
  );
}

export function useSetBatchState() {
  return useDistributionMutation(
    (client, params: { batchId: string; action: 'pause' | 'resume' }) =>
      client.setBatchState(params.batchId, params.action),
  );
}

export function useCancelBatch() {
  return useDistributionMutation((client, batchId: string) => client.cancelBatch(batchId));
}
