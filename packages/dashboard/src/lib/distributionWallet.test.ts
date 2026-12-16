import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CantonStreamsApi,
  DistributionAccount,
  DistributionRecord,
} from '../api/client.js';
import {
  authorizeDistributionReceiptWithWallet,
  fundBatchWithWallet,
  fundDistributionWithWallet,
} from './distributionWallet.js';
import { submitAndWait } from './hostedWalletLedger.js';
import { extractUpdateId, readHoldingsToSpend, walletSubmitError } from './settleV1Wallet.js';

vi.mock('./hostedWalletLedger.js', () => ({
  submitAndWait: vi.fn(),
}));

vi.mock('./settleV1Wallet.js', () => ({
  extractUpdateId: vi.fn(),
  readHoldingsToSpend: vi.fn(),
  walletSubmitError: vi.fn(),
}));

const payer = 'Payer::abcdef12';
const supplier = 'Supplier::abcdef12';
const supplierAccount: DistributionAccount = { owner: supplier, id: '' };

const record = {
  contractId: 'distribution-cid',
  streamId: 'distribution-1',
  operator: 'Operator::abcdef12',
  payerAccount: { owner: payer, id: '' },
  instrumentId: { admin: 'CoinAdmin::abcdef12', id: 'Amulet' },
  grossAmountPerPeriod: '100.0000000000',
  periodSeconds: 86_400,
  startTime: '2026-09-20T00:00:00Z',
  legs: [
    {
      legId: 'supplier',
      receiver: supplierAccount,
      rule: { type: 'percentage', basisPoints: 10_000 },
    },
  ],
  fundingMode: 'EscrowFunding',
  totalFunded: '0.0000000000',
  totalGrossSettled: '0.0000000000',
  fundingCount: 0,
  settlementCount: 0,
  fundingIds: [],
  settlementIds: [],
  recipientAuthorizations: [],
  recipientAuthorizationIds: [],
  status: 'AwaitingFunding',
} satisfies DistributionRecord;

describe('distribution wallet orchestration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(walletSubmitError).mockReturnValue(undefined);
    vi.mocked(extractUpdateId).mockReturnValue('abcdef1234567890');
    vi.mocked(submitAndWait).mockResolvedValue({ updateId: 'abcdef1234567890' });
  });

  it('rejects funding by a party other than the configured payer', async () => {
    const client = {} as CantonStreamsApi;

    await expect(
      fundDistributionWithWallet(client, {
        record,
        payerParty: supplier,
        periods: 1,
        settlementDeadline: new Date('2026-10-20T00:00:00Z'),
      }),
    ).rejects.toThrow('Only the distribution payer');
    expect(readHoldingsToSpend).not.toHaveBeenCalled();
  });

  it('prefunds the complete iterated-settlement runway', async () => {
    vi.mocked(readHoldingsToSpend).mockResolvedValue([{ cid: 'holding-cid', amount: 500 }]);
    const prepareDistributionFunding = vi.fn().mockResolvedValue({
      command: { ExerciseCommand: { choice: 'AllocationFactory_Allocate' } },
      disclosedContracts: [{ contractId: 'rules-cid' }],
      fundingId: 'distribution-1:funding:1',
      settlementLegs: [{ legId: 'supplier', amount: '100.0000000000' }],
    });
    const client = { prepareDistributionFunding } as unknown as CantonStreamsApi;

    const params = {
      record,
      payerParty: payer,
      periods: 3,
      settlementDeadline: new Date('2026-10-20T00:00:00Z'),
    };
    const result = await fundDistributionWithWallet(client, params);

    expect(prepareDistributionFunding).toHaveBeenCalledWith('distribution-cid', {
      grossAmount: '100.0000000000',
      settlementDeadline: '2026-10-20T00:00:00.000Z',
      inputHoldingCids: ['holding-cid'],
      nextIterationFunding: { Amulet: '300.0000000000' },
    });
    expect(submitAndWait).toHaveBeenCalledWith(
      [{ ExerciseCommand: { choice: 'AllocationFactory_Allocate' } }],
      payer,
      expect.objectContaining({ disclosedContracts: [{ contractId: 'rules-cid' }] }),
    );
    expect(result).toMatchObject({
      fundingId: 'distribution-1:funding:1',
      updateId: 'abcdef1234567890',
      confirmation: 'confirmed',
    });

    await fundDistributionWithWallet(client, params);
    expect(vi.mocked(submitAndWait).mock.calls[1]![2]?.commandId).toBe(
      vi.mocked(submitAndWait).mock.calls[0]![2]?.commandId,
    );
  });

  it('funds a per-recipient batch through the batch endpoint', async () => {
    vi.mocked(readHoldingsToSpend).mockResolvedValue([{ cid: 'holding-cid', amount: 500 }]);
    const prepareBatchFunding = vi.fn().mockResolvedValue({
      command: { ExerciseCommand: { choice: 'AllocationFactory_Allocate' } },
      disclosedContracts: [{ contractId: 'rules-cid' }],
      fundingId: 'batch-1:funding:1',
      committedAmount: '120.0000000000',
      members: [
        { streamId: 'batch-1.r1', amount: '60.0000000000' },
        { streamId: 'batch-1.r2', amount: '60.0000000000' },
      ],
    });
    const client = { prepareBatchFunding } as unknown as CantonStreamsApi;
    const params = {
      batchId: 'batch-1',
      payerParty: payer,
      periods: 6,
      settlementDeadline: new Date('2026-10-20T00:00:00Z'),
      instrumentId: { admin: 'CoinAdmin::abcdef12', id: 'Amulet' },
    };

    const result = await fundBatchWithWallet(client, params);

    expect(readHoldingsToSpend).toHaveBeenCalledWith(payer, {
      instrumentId: 'Amulet',
      instrumentAdmin: 'CoinAdmin::abcdef12',
      holdingTemplateId: undefined,
    });
    expect(prepareBatchFunding).toHaveBeenCalledWith('batch-1', {
      settlementDeadline: '2026-10-20T00:00:00.000Z',
      inputHoldingCids: ['holding-cid'],
      periods: 6,
    });
    expect(result).toMatchObject({
      fundingId: 'batch-1:funding:1',
      committedAmount: '120.0000000000',
      confirmation: 'confirmed',
    });
    await fundBatchWithWallet(client, params);
    expect(vi.mocked(submitAndWait).mock.calls[1]![2]?.commandId).toBe(
      vi.mocked(submitAndWait).mock.calls[0]![2]?.commandId,
    );
  });

  it('rejects a batch funding runway below one period', async () => {
    const client = {} as CantonStreamsApi;
    await expect(
      fundBatchWithWallet(client, {
        batchId: 'batch-1',
        payerParty: payer,
        periods: 0,
        settlementDeadline: new Date('2026-10-20T00:00:00Z'),
        instrumentId: { admin: 'CoinAdmin::abcdef12', id: 'Amulet' },
      }),
    ).rejects.toThrow('at least one whole period');
    expect(readHoldingsToSpend).not.toHaveBeenCalled();
  });

  it('rejects receipt authorization by a different party', async () => {
    const client = {} as CantonStreamsApi;

    await expect(
      authorizeDistributionReceiptWithWallet(client, {
        record,
        receiverParty: payer,
        receiverAccount: supplierAccount,
      }),
    ).rejects.toThrow('Only the configured receiver');
  });

  it('submits the prepared receiver-side allocation through the receiver wallet', async () => {
    const prepareDistributionRecipientAuthorization = vi.fn().mockResolvedValue({
      command: { ExerciseCommand: { choice: 'AllocationFactory_Allocate' } },
      disclosedContracts: [{ contractId: 'rules-cid' }],
      authorizationId: 'distribution-1:funding:1:receiver:1',
      receiverAccount: supplierAccount,
      settlementLegs: [{ legId: 'supplier', amount: '100.0000000000' }],
    });
    const client = {
      prepareDistributionRecipientAuthorization,
    } as unknown as CantonStreamsApi;

    const result = await authorizeDistributionReceiptWithWallet(client, {
      record,
      receiverParty: supplier,
      receiverAccount: supplierAccount,
    });

    expect(prepareDistributionRecipientAuthorization).toHaveBeenCalledWith('distribution-cid', {
      receiverAccount: supplierAccount,
    });
    expect(submitAndWait).toHaveBeenCalledWith(
      [{ ExerciseCommand: { choice: 'AllocationFactory_Allocate' } }],
      supplier,
      expect.objectContaining({ disclosedContracts: [{ contractId: 'rules-cid' }] }),
    );
    expect(result).toEqual({
      authorizationId: 'distribution-1:funding:1:receiver:1',
      updateId: 'abcdef1234567890',
      confirmation: 'confirmed',
    });
  });
});
