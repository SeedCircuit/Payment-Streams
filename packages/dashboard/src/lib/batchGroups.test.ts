import { describe, expect, it } from 'vitest';
import type { DistributionRecord } from '../api/client.js';
import {
  batchStatus,
  batchTotals,
  groupDistributions,
  memberActions,
  memberStatus,
  parseMemberStreamId,
  replacementOf,
  scheduledStart,
  startsIn,
} from './batchGroups.js';

const payer = 'payer::1220aaaa';

function member(
  batchId: string,
  legId: string,
  overrides: Partial<DistributionRecord> = {},
): DistributionRecord {
  const receiver = { owner: `recipient-${legId}::1220bbbb`, id: '' };
  return {
    contractId: `cid-${batchId}-${legId}`,
    streamId: `${batchId}.${legId}`,
    batchId,
    operator: 'operator::1220cccc',
    payerAccount: { owner: payer, id: '' },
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

function authorized(record: DistributionRecord): Partial<DistributionRecord> {
  return {
    recipientAuthorizations: [{ receiver: record.legs[0]!.receiver, authorizationId: 'auth-1' }],
  };
}

function legacy(streamId: string): DistributionRecord {
  const { batchId: _ignored, ...rest } = member('legacy', 'r1', { streamId, contractId: `cid-${streamId}` });
  return rest as DistributionRecord;
}

const isPayer = (record: DistributionRecord) => record.viewerRole !== 'recipient';

describe('parseMemberStreamId', () => {
  it('splits a member stream id into batch and leg', () => {
    expect(parseMemberStreamId('batch-abc.r3')).toEqual({ batchId: 'batch-abc', legId: 'r3' });
    expect(parseMemberStreamId('batch-abc.r3-2')).toEqual({ batchId: 'batch-abc', legId: 'r3-2' });
  });

  it('rejects ids that are not members', () => {
    expect(parseMemberStreamId('batch-abc')).toBeUndefined();
    expect(parseMemberStreamId('batch-abc.x3')).toBeUndefined();
  });
});

describe('groupDistributions', () => {
  it('groups payer member records by batch and keeps legacy records separate', () => {
    const records = [
      member('b1', 'r2'),
      legacy('old-batch'),
      member('b2', 'r1'),
      member('b1', 'r10'),
      member('b1', 'r1-2', { replaces: 'b1.r1' }),
      member('b1', 'r1', { replacedBy: 'b1.r1-2', status: 'DistributionCancelled' }),
    ];
    const items = groupDistributions(records, isPayer);
    expect(items.map((item) => item.kind)).toEqual(['batch', 'legacy', 'batch']);
    const first = items[0]!;
    if (first.kind !== 'batch') throw new Error('expected batch');
    expect(first.batch.batchId).toBe('b1');
    expect(first.batch.members.map((record) => record.streamId)).toEqual([
      'b1.r1',
      'b1.r1-2',
      'b1.r2',
      'b1.r10',
    ]);
  });

  it('keeps each recipient member record as its own card', () => {
    const records = [
      member('b1', 'r2', { viewerRole: 'recipient' }),
      member('b1', 'r3', { viewerRole: 'recipient' }),
    ];
    const items = groupDistributions(records, isPayer);
    expect(items.map((item) => item.kind)).toEqual(['member', 'member']);
  });

  it('carries the batch name from the members', () => {
    const items = groupDistributions([member('b1', 'r1', { name: 'Payroll' })], isPayer);
    expect(items[0]).toMatchObject({ kind: 'batch', batch: { name: 'Payroll' } });
  });
});

describe('memberStatus', () => {
  it('maps lifecycle states to recipient row states', () => {
    expect(memberStatus(member('b', 'r1'))).toBe('AwaitingAuthorization');
    expect(memberStatus(member('b', 'r1', { status: 'DistributionActive' }))).toBe('Active');
    expect(memberStatus(member('b', 'r1', { status: 'DistributionPaused' }))).toBe('Paused');
    expect(memberStatus(member('b', 'r1', { status: 'DistributionCancelled' }))).toBe('Stopped');
    expect(memberStatus(member('b', 'r1', { status: 'DistributionCompleted' }))).toBe('Finished');
    expect(memberStatus(member('b', 'r1', { status: 'AwaitingFunding', totalFunded: '0' }))).toBe('AwaitingFunding');
  });

  it('treats a member whose funding is fully paid as finished', () => {
    const paid = member('b', 'r1', {
      status: 'AwaitingFunding',
      totalFunded: '30',
      totalGrossSettled: '30',
      settlementCount: 3,
    });
    expect(memberStatus(paid)).toBe('Finished');
  });

  it('marks a replaced member as replaced whatever its status', () => {
    const old = member('b', 'r1', { status: 'DistributionCancelled', replacedBy: 'b.r1-2' });
    const next = member('b', 'r1-2', {
      replaces: 'b.r1',
      legs: [{ legId: 'r1-2', receiver: old.legs[0]!.receiver, rule: { type: 'fixed', amountPerPeriod: '12' } }],
    });
    expect(memberStatus(old)).toBe('Replaced');
    expect(replacementOf(old, [old, next])?.streamId).toBe('b.r1-2');
  });
});

describe('batchStatus', () => {
  it('needs funding while any member is unfunded', () => {
    expect(
      batchStatus([
        member('b', 'r1', { status: 'AwaitingFunding', totalFunded: '0' }),
        member('b', 'r2', { status: 'AwaitingFunding', totalFunded: '0' }),
      ]),
    ).toBe('NeedsFunding');
  });

  it('is active as soon as one recipient is being paid', () => {
    expect(
      batchStatus([member('b', 'r1', { status: 'DistributionActive' }), member('b', 'r2')]),
    ).toBe('Active');
  });

  it('is paused only when every live member is paused', () => {
    expect(
      batchStatus([
        member('b', 'r1', { status: 'DistributionPaused' }),
        member('b', 'r2', { status: 'DistributionCancelled' }),
      ]),
    ).toBe('Paused');
    expect(
      batchStatus([member('b', 'r1', { status: 'DistributionPaused' }), member('b', 'r2')]),
    ).toBe('AwaitingRecipients');
  });

  it('ignores replaced members', () => {
    expect(
      batchStatus([
        member('b', 'r1', { status: 'DistributionCancelled', replacedBy: 'b.r1-2' }),
        member('b', 'r1-2', { status: 'DistributionActive' }),
      ]),
    ).toBe('Active');
  });

  it('is finished or cancelled once every member is closed', () => {
    expect(
      batchStatus([
        member('b', 'r1', { status: 'DistributionCompleted' }),
        member('b', 'r2', { status: 'DistributionCancelled' }),
      ]),
    ).toBe('Finished');
    expect(
      batchStatus([
        member('b', 'r1', { status: 'DistributionCancelled' }),
        member('b', 'r2', { status: 'DistributionCancelled' }),
      ]),
    ).toBe('Cancelled');
  });
});

describe('batchTotals', () => {
  it('sums live per-period amounts, everything paid and what is still reserved', () => {
    const totals = batchTotals([
      member('b', 'r1', { status: 'DistributionActive', totalFunded: '60', totalGrossSettled: '20', settlementCount: 2 }),
      member('b', 'r2', { status: 'DistributionCancelled', totalFunded: '60', totalGrossSettled: '10' }),
      member('b', 'r3', { totalFunded: '60', totalGrossSettled: '0' }),
    ]);
    expect(totals.perPeriod.toFixed()).toBe('20');
    expect(totals.paid.toFixed()).toBe('30');
    expect(totals.reserved.toFixed()).toBe('100');
    expect(totals.liveCount).toBe(2);
    expect(totals.activeCount).toBe(1);
    expect(totals.nextPaymentAt?.toISOString()).toBe('2026-12-11T07:15:00.000Z');
  });
});

describe('memberActions', () => {
  it('offers the invite link only while the recipient has not authorized', () => {
    const waiting = member('b', 'r1');
    expect(memberActions(waiting)).toEqual({
      copyInvite: true,
      pause: false,
      resume: false,
      changeAmount: true,
      stop: true,
    });
    expect(memberActions(member('b', 'r1', { status: 'AwaitingFunding', totalFunded: '0' }))).toEqual({
      copyInvite: true,
      pause: false,
      resume: false,
      changeAmount: true,
      stop: true,
    });
  });

  it('pauses active members and resumes paused ones', () => {
    const active = member('b', 'r1', { status: 'DistributionActive' });
    expect(memberActions({ ...active, ...authorized(active) })).toEqual({
      copyInvite: false,
      pause: true,
      resume: false,
      changeAmount: true,
      stop: true,
    });
    const paused = member('b', 'r1', { status: 'DistributionPaused' });
    expect(memberActions({ ...paused, ...authorized(paused) })).toMatchObject({
      pause: false,
      resume: true,
      copyInvite: false,
    });
  });

  it('offers nothing on stopped, finished or replaced members', () => {
    const none = { copyInvite: false, pause: false, resume: false, changeAmount: false, stop: false };
    expect(memberActions(member('b', 'r1', { status: 'DistributionCancelled' }))).toEqual(none);
    expect(memberActions(member('b', 'r1', { status: 'DistributionCompleted' }))).toEqual(none);
    expect(memberActions(member('b', 'r1', { status: 'DistributionActive', replacedBy: 'b.r1-2' }))).toEqual(none);
  });
});

describe('scheduledStart', () => {
  const start = Date.parse('2026-12-11T07:00:00.000Z');

  it('is the start time while every active recipient is still waiting for it', () => {
    const members = [member('b', 'r1', { status: 'DistributionActive' }), member('b', 'r2')];
    expect(scheduledStart(members, start - 120_000)?.toISOString()).toBe('2026-12-11T07:00:00.000Z');
    expect(startsIn(new Date(start), start - 120_000)).toBe('in 2 min');
  });

  it('is undefined once the schedule has started or nobody is active', () => {
    expect(scheduledStart([member('b', 'r1', { status: 'DistributionActive' })], start + 1_000)).toBeUndefined();
    expect(scheduledStart([member('b', 'r1')], start - 120_000)).toBeUndefined();
  });
});
