import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildLifecycle } from './distribution-lifecycle-export.mjs';
import { buildLifecycleReport, featuredAppsFrom, registryFrom } from './scan-usage-report.mjs';

const TEMPLATE = 'pkg:CantonStreams.Stream.DistributionStream:DistributionStreamRecord';
const PAYER = 'payer::1220aaaa';
const ALICE = 'alice::1220bbbb';

function record(overrides = {}) {
  return {
    streamId: 's1',
    payerAccount: { owner: PAYER },
    instrumentId: { admin: 'dso::1220cccc', id: 'Amulet' },
    grossAmountPerPeriod: '10.0000000000',
    periodSeconds: '604800',
    startTime: '2027-01-01T00:00:00Z',
    endTime: '2027-02-12T00:00:00Z',
    legs: [{ legId: 'r1', receiver: { owner: ALICE }, rule: { tag: 'FixedAmountPerPeriod', value: { amount: '10.0000000000' } } }],
    status: 'AwaitingFunding',
    ...overrides,
  };
}

let offset = 0;
function tx(at, events) {
  offset += 1;
  return { update: { Transaction: { value: { updateId: `u${offset}`, offset, recordTime: at, events } } } };
}
const created = (cid, args) => ({ CreatedEvent: { contractId: cid, templateId: TEMPLATE, createArgument: args } });
const exercised = (cid, choice, choiceArgument = {}) => ({
  ExercisedEvent: { contractId: cid, templateId: TEMPLATE, choice, choiceArgument, consuming: true },
});

test('records every lifecycle step with its ledger time and schedule', () => {
  offset = 0;
  const updates = [
    tx('2026-12-30T10:00:00Z', [created('c1', record())]),
    tx('2026-12-30T11:00:00Z', [
      exercised('c1', 'RecordDistributionFunding', { amount: '60.0', expectedSequence: '1', settlementDeadline: '2027-02-20T00:00:00Z' }),
      created('c2', record({ status: 'AwaitingRecipients' })),
    ]),
    tx('2026-12-30T12:00:00Z', [
      exercised('c2', 'RecordDistributionRecipientAuthorization', { receiver: { owner: ALICE } }),
      created('c3', record({ status: 'AwaitingRecipients' })),
    ]),
    tx('2026-12-30T12:01:00Z', [exercised('c3', 'ActivateDistribution'), created('c4', record({ status: 'DistributionActive' }))]),
    tx('2027-01-08T00:01:00Z', [
      exercised('c4', 'RecordDistributionSettlement', {
        expectedSequence: '1',
        settlementId: 'settle-1',
        settledAt: '2027-01-08T00:00:30Z',
        grossAmount: '10.0',
      }),
      created('c5', record({ status: 'DistributionActive' })),
    ]),
    tx('2027-01-10T00:00:00Z', [exercised('c5', 'PauseDistribution'), created('c6', record({ status: 'DistributionPaused' }))]),
    tx('2027-01-11T00:00:00Z', [exercised('c6', 'CancelDistribution'), created('c7', record({ status: 'DistributionCancelled' }))]),
  ];
  const lifecycle = buildLifecycle(updates, {
    operator: 'op::1220dddd',
    fromOffset: 0,
    toOffset: offset,
    complete: true,
    generatedAt: '2027-01-12T00:00:00Z',
  });
  const [stream] = lifecycle.streams;
  assert.equal(stream.periodSeconds, 604800);
  assert.equal(stream.scheduledPeriods, 6);
  assert.equal(stream.status, 'DistributionCancelled');
  assert.equal(stream.historyComplete, true);
  assert.deepEqual(stream.legs, [{ legId: 'r1', receiver: ALICE, amountPerPeriod: '10' }]);
  assert.deepEqual(
    stream.events.map((event) => event.type),
    ['created', 'funded', 'recipient_authorized', 'activated', 'settled', 'paused', 'cancelled'],
  );
  const settled = stream.events.find((event) => event.type === 'settled');
  assert.equal(settled.sequence, 1);
  assert.equal(settled.settlementId, 'settle-1');
  assert.equal(settled.exhausted, false);
  assert.equal(settled.at, '2027-01-08T00:01:00Z');
  assert.equal(lifecycle.coverage.toRecordTime, '2027-01-12T00:00:00Z');
});

test('marks a settlement that used the last funds and a stream created before the range', () => {
  offset = 0;
  const updates = [
    tx('2027-01-08T00:01:00Z', [
      exercised('old', 'RecordDistributionSettlement', {
        expectedSequence: '6',
        settlementId: 'settle-6',
        settledAt: '2027-01-08T00:00:30Z',
        grossAmount: '10.0',
      }),
      created('c9', record({ status: 'AwaitingFunding' })),
    ]),
  ];
  const lifecycle = buildLifecycle(updates, {
    operator: 'op::1220dddd',
    fromOffset: 500,
    toOffset: 600,
    complete: false,
    generatedAt: '2027-01-12T00:00:00Z',
  });
  const [stream] = lifecycle.streams;
  assert.equal(stream.historyComplete, false);
  assert.equal(stream.events[0].exhausted, true);
  assert.equal(lifecycle.coverage.complete, false);
  assert.equal(lifecycle.coverage.toRecordTime, '2027-01-08T00:01:00Z');
});

test('an exported history feeds the usage report end to end', () => {
  offset = 0;
  const DAY = 86_400_000;
  const T0 = Date.parse('2027-01-01T00:00:00Z');
  const day = (d) => new Date(T0 + d * DAY).toISOString();
  const weeklyRecord = (status) => record({
    startTime: day(0),
    endTime: day(63),
    periodSeconds: String(7 * 86_400),
    status,
  });
  const updates = [
    tx(day(-1), [created('c1', weeklyRecord('AwaitingFunding'))]),
    tx(day(-1), [
      exercised('c1', 'RecordDistributionFunding', { amount: '90.0', expectedSequence: '1', settlementDeadline: day(70) }),
      created('c2', weeklyRecord('AwaitingRecipients')),
    ]),
    tx(day(-1), [exercised('c2', 'ActivateDistribution'), created('c3', weeklyRecord('DistributionActive'))]),
  ];
  let cid = 'c3';
  for (let k = 1; k <= 9; k += 1) {
    const next = `c${3 + k}`;
    updates.push(tx(day(7 * k), [
      exercised(cid, 'RecordDistributionSettlement', {
        expectedSequence: String(k),
        settlementId: `settle-${k}`,
        settledAt: day(7 * k),
        grossAmount: '10.0',
      }),
      created(next, weeklyRecord(k === 9 ? 'AwaitingFunding' : 'DistributionActive')),
    ]));
    cid = next;
  }
  const lifecycle = buildLifecycle(updates, {
    operator: 'op::1220dddd',
    fromOffset: 0,
    toOffset: offset,
    complete: true,
    generatedAt: day(70),
  });
  const scan = Array.from({ length: 9 }, (_, i) => ({
    kind: 'settle_batch',
    countsAsPayment: true,
    ref: `s1:cycle-${i + 1}`,
    sender: PAYER,
    receiver: ALICE,
    receivers: [ALICE],
    amount: 10,
    streamId: 's1',
    legs: [{ legId: 'r1', sender: PAYER, receiver: ALICE, amount: 10 }],
    relationships: ['s1/r1'],
    sequence: i + 1,
    settledAt: day(7 * (i + 1)),
    recordTime: day(7 * (i + 1)),
    updateId: `settle-${i + 1}`,
  }));
  const apps = { apps: { payroll: { name: 'Payroll', parties: [PAYER], featuredApp: true } } };
  const report = buildLifecycleReport(scan, {
    registry: registryFrom(apps),
    featuredApps: featuredAppsFrom(apps),
    registryApps: new Set(['payroll']),
    appNames: apps.apps,
    lifecycle,
    windowStart: day(14),
    since: day(-2),
    until: day(70),
    collection: {
      coveredFrom: day(-2), until: day(70), lastProcessedRecordTime: day(69), stoppedReason: 'passed_until',
      startMigrationId: 1, earliestMigrationId: 1, migrationIds: [1], pages: 1,
    },
    targetApps: 1,
    targetStreams: 1,
  });
  const relationship = report.relationships.find((r) => r.relationship === 's1/r1');
  assert.equal(relationship.activeThroughoutWindow.status, 'pass');
  assert.equal(relationship.scheduledSettlementsSucceeded.status, 'pass');
  assert.equal(report.milestone.status, 'passed');
  assert.equal(report.milestone.qualifyingStreams.count, 1);
});
