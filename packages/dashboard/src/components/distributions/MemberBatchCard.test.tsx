import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { DistributionRecord } from '../../api/client.js';
import { MemberBatchCard } from './MemberBatchCard.js';

const changeAmount = vi.fn();

function mutation(mutateAsync = vi.fn()) {
  return { mutateAsync, reset: vi.fn(), isPending: false, isError: false, error: null, variables: undefined };
}

vi.mock('../../hooks/useDistributions.js', () => ({
  useFundBatch: () => mutation(),
  usePauseDistribution: () => mutation(),
  useResumeDistribution: () => mutation(),
  useStopDistributionMember: () => mutation(),
  useChangeDistributionAmount: () => mutation(changeAmount),
  useSetBatchState: () => mutation(),
  useCancelBatch: () => mutation(),
}));

vi.mock('../../hooks/useAssets.js', () => ({ useAssets: () => ({ data: [] }) }));
vi.mock('../../hooks/useCantonCoinBalance.js', () => ({ useCantonCoinBalance: () => ({ display: null, isLoading: false }) }));
vi.mock('../../hooks/useAssetBalance.js', () => ({ useAssetBalance: () => ({ display: null, isLoading: false }) }));

function member(legId: string, owner: string, overrides: Partial<DistributionRecord> = {}): DistributionRecord {
  const receiver = { owner, id: '' };
  return {
    contractId: `cid-${legId}`,
    streamId: `batch-1.${legId}`,
    batchId: 'batch-1',
    name: 'Team payroll',
    operator: 'operator::1220cccc',
    payerAccount: { owner: 'payer::1220aaaa', id: '' },
    instrumentId: { admin: 'admin::1220dddd', id: 'Amulet' },
    grossAmountPerPeriod: '10',
    periodSeconds: 300,
    startTime: '2026-12-11T07:00:00.000Z',
    endTime: '2026-12-11T07:30:00.000Z',
    legs: [{ legId, receiver, rule: { type: 'fixed', amountPerPeriod: '10' } }],
    fundingMode: 'EscrowFunding',
    totalFunded: '60',
    totalGrossSettled: '0',
    settlementCount: 0,
    recipientAuthorizations: [],
    status: 'AwaitingRecipients',
    viewerRole: 'payer',
    ...overrides,
  } as DistributionRecord;
}

function rowFor(name: string): HTMLElement {
  return screen.getByTitle(name).closest('[role="row"]') as HTMLElement;
}

describe('MemberBatchCard', () => {
  const alice = 'alice::1220bbbb';
  const bob = 'bob::1220eeee';
  const carol = 'carol::1220ffff';
  const members = [
    member('r1', alice, {
      status: 'DistributionActive',
      recipientAuthorizations: [{ receiver: { owner: alice, id: '' }, authorizationId: 'a1' }],
    }),
    member('r2', bob),
    member('r3', carol, { status: 'DistributionCancelled', replacedBy: 'batch-1.r3-2' }),
    member('r3-2', carol, {
      replaces: 'batch-1.r3',
      legs: [{ legId: 'r3-2', receiver: { owner: carol, id: '' }, rule: { type: 'fixed', amountPerPeriod: '12' } }],
    }),
  ];

  const renderCard = () =>
    render(
      <MemberBatchCard
        batch={{ batchId: 'batch-1', name: 'Team payroll', members }}
        party="payer::1220aaaa"
        focused={false}
        autoFund={false}
        onAutoFundConsumed={() => undefined}
      />,
    );

  it('shows per-recipient actions according to each member state', () => {
    renderCard();
    expect(screen.getByText(/Each recipient starts receiving payments as soon as they authorize/)).toBeInTheDocument();

    const active = within(rowFor(alice));
    expect(active.getByText('Active')).toBeInTheDocument();
    expect(active.getByRole('button', { name: /Pause/ })).toBeInTheDocument();
    expect(active.queryByRole('button', { name: /Copy invite/ })).toBeNull();

    const waiting = within(rowFor(bob));
    expect(waiting.getByText('Awaiting recipient authorization')).toBeInTheDocument();
    expect(waiting.getByRole('button', { name: /Copy invite/ })).toBeInTheDocument();
    expect(waiting.queryByRole('button', { name: /Pause/ })).toBeNull();

    const carolRows = screen.getAllByTitle(carol).map((cell) => within(cell.closest('[role="row"]') as HTMLElement));
    expect(carolRows[0]!.getByText('Replaced → 12 CC')).toBeInTheDocument();
    expect(carolRows[0]!.queryAllByRole('button')).toHaveLength(0);
    expect(carolRows[1]!.getByRole('button', { name: /Copy invite/ })).toBeInTheDocument();

    expect(screen.getByRole('button', { name: /Pause all/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Resume all/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Fund with wallet/ })).toBeNull();
  });

  it('asks for the new amount and warns that the recipient must authorize again', () => {
    changeAmount.mockResolvedValueOnce({
      oldStreamId: 'batch-1.r1',
      newStreamId: 'batch-1.r1-2',
      amountPerPeriod: '30',
      periods: 4,
      startTime: '2026-12-11T07:10:00.000Z',
    });
    renderCard();
    fireEvent.click(within(rowFor(alice)).getByRole('button', { name: /Change amount/ }));
    expect(screen.getByText(/must authorize again with a new invite/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/New amount per period/), { target: { value: '30' } });
    fireEvent.submit(screen.getByLabelText(/New amount per period/).closest('form')!);
    expect(changeAmount).toHaveBeenCalledWith({ contractId: 'cid-r1', amountPerPeriod: '30' });
  });
});
