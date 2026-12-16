import { describe, expect, it } from 'vitest';
import type { DistributionRecord } from '../api/client.js';
import { authorizedMessage, groupDistributions, isReservedStream, itemEnded, itemStartedAt } from './batchGroups.js';
import { inListView, listCounts } from '../components/primitives/ListViewTabs.js';
import { fundedPeriods, nextPayment } from './distributionSchedule.js';
import { awaitingYourAuthorization } from '../hooks/useDistributions.js';
import { streamBadge } from '../components/streams/ReservedStreamCard.js';

const payer = 'payer::1220aaaa';
const me = 'me::1220bbbb';
const start = '2026-12-11T07:00:00.000Z';

function stream(overrides: Partial<DistributionRecord> = {}): DistributionRecord {
  return {
    contractId: 'cid-1',
    streamId: 's1.r1',
    batchId: 's1',
    kind: 'stream',
    operator: 'operator::1220cccc',
    payerAccount: { owner: payer, id: '' },
    instrumentId: { admin: 'admin::1220dddd', id: 'Amulet' },
    grossAmountPerPeriod: '1',
    periodSeconds: 60,
    startTime: start,
    endTime: '2026-12-11T07:06:00.000Z',
    legs: [
      {
        legId: 'r1',
        receiver: { owner: me, id: '' },
        rule: { type: 'fixed', amountPerPeriod: '1' },
      },
    ],
    fundingMode: 'EscrowFunding',
    totalFunded: '6',
    totalGrossSettled: '0',
    settlementCount: 0,
    recipientAuthorizations: [],
    status: 'AwaitingRecipients',
    viewerRole: 'recipient',
    ...overrides,
  } as DistributionRecord;
}

describe('reserved streams', () => {
  it('are batch members marked as a stream', () => {
    expect(isReservedStream(stream())).toBe(true);
    expect(isReservedStream(stream({ kind: undefined }))).toBe(false);
  });

  it('show what the payer is waiting for, then scheduled, then active', () => {
    const before = Date.parse(start) - 60_000;
    expect(streamBadge(stream({ status: 'AwaitingFunding', totalFunded: '0' }), before)).toBe(
      'Awaiting funding',
    );
    expect(streamBadge(stream(), before)).toBe('Awaiting recipient authorization');
    const authorized = stream({
      status: 'DistributionActive',
      recipientAuthorizations: [{ receiver: { owner: me, id: '' }, authorizationId: 'a' }],
    });
    expect(streamBadge(authorized, before)).toBe('Scheduled');
    expect(streamBadge(authorized, Date.parse(start) + 1_000)).toBe('Active');
  });

  it('say when payments start after authorizing a future stream', () => {
    const before = Date.parse(start) - 3 * 86_400_000;
    expect(authorizedMessage(stream(), before)).toMatch(/scheduled to start in 3 days/);
    expect(authorizedMessage(stream(), Date.parse(start) + 1_000)).toMatch(/Payments are active/);
  });

  it('count funded payments for a recipient without the payer totals', () => {
    expect(fundedPeriods(stream({ totalFunded: undefined, grossAmountPerPeriod: undefined, fundedPeriods: 2 }))).toBe(2);
    expect(
      nextPayment(stream({ totalFunded: undefined, fundedPeriods: 1, settlementCount: 1, status: 'DistributionActive' })),
    ).toBeUndefined();
  });

  it('sort newest first and split current from ended', () => {
    const older = stream({ contractId: 'old', streamId: 'a.r1', batchId: 'a', startTime: '2026-11-01T00:00:00.000Z', endTime: '2026-11-01T00:06:00.000Z', status: 'DistributionCompleted' });
    const newer = stream({ contractId: 'new', streamId: 'b.r1', batchId: 'b' });
    const items = groupDistributions([older, newer], () => false)
      .slice()
      .sort((x, y) => itemStartedAt(y) - itemStartedAt(x));
    expect(items.map((item) => (item.kind === 'batch' ? item.batch.batchId : item.record.contractId))).toEqual(['new', 'old']);
    const ended = items.map(itemEnded);
    expect(ended).toEqual([false, true]);
    expect(listCounts(ended)).toEqual({ current: 1, ended: 1, all: 2 });
    expect(inListView(true, 'current')).toBe(false);
    expect(inListView(true, 'all')).toBe(true);
  });

  it('list only invitations this party still has to authorize', () => {
    const waiting = stream();
    const done = stream({
      contractId: 'cid-2',
      recipientAuthorizations: [{ receiver: { owner: me, id: '' }, authorizationId: 'a' }],
    });
    const asPayer = stream({ contractId: 'cid-3', viewerRole: 'payer' });
    const replaced = stream({ contractId: 'cid-4', replacedBy: 's1.r1-2' });
    expect(
      awaitingYourAuthorization([waiting, done, asPayer, replaced], me).map((r) => r.contractId),
    ).toEqual(['cid-1']);
  });
});
