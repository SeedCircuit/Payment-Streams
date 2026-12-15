import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildLifecycle, collectHistory } from './distribution-lifecycle-export.mjs';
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
    snapshotReadAt: '2027-01-11T23:00:00Z',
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
  assert.equal(lifecycle.coverage.complete, true);
  assert.equal(lifecycle.coverage.snapshotOffset, String(offset));
  assert.equal(lifecycle.coverage.snapshotReadAt, '2027-01-11T23:00:00.000Z');
  assert.equal(lifecycle.coverage.toRecordTime, '2027-01-11T23:00:00.000Z');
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
    snapshotReadAt: day(70),
    complete: true,
    generatedAt: day(71),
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

const SNAPSHOT_AT = '2027-01-20T00:00:00.000Z';

function fakeLedger(items, ledgerEnd, { failOnCall, stuck = false } = {}) {
  const requests = [];
  const call = async (path, body) => {
    if (path === '/v2/state/ledger-end') return { offset: ledgerEnd };
    requests.push({ path, body });
    if (failOnCall === requests.length) throw new Error('/v2/updates HTTP 503: unavailable');
    const limit = Number(new URL(`http://x${path}`).searchParams.get('limit'));
    const begin = stuck ? 0 : body.beginExclusive;
    return items.filter((item) => {
      const o = item.update.Transaction.value.offset;
      return o > begin && o <= body.endInclusive;
    }).slice(0, limit);
  };
  return { call, requests };
}

const historyOf = (count) => {
  offset = 0;
  return Array.from({ length: count }, (_, i) => tx(`2027-01-0${i + 1}T00:00:00Z`, [created(`c${i}`, record({ streamId: `s${i}` }))]));
};
const collect = (ledger, opts = {}) => collectHistory({ call: ledger.call, operator: 'op::1220dddd', pageSize: 2, now: () => SNAPSHOT_AT, ...opts });
const lifecycleOf = (history) => buildLifecycle(history.updates, { operator: 'op::1220dddd', fromOffset: 0, ...history, generatedAt: '2027-02-01T00:00:00Z' });

test('an empty filtered result up to the ledger end is a complete export covered to the snapshot time', async () => {
  const ledger = fakeLedger([], 500);
  const history = await collect(ledger);
  assert.equal(history.complete, true);
  assert.equal(history.stoppedReason, 'end_of_range');
  assert.equal(ledger.requests.length, 1);
  assert.equal(ledger.requests[0].body.endInclusive, 500);
  const lifecycle = lifecycleOf(history);
  assert.deepEqual(lifecycle.streams, []);
  assert.equal(lifecycle.coverage.complete, true);
  assert.equal(lifecycle.coverage.snapshotOffset, '500');
  assert.equal(lifecycle.coverage.readThroughOffset, '500');
  assert.equal(lifecycle.coverage.snapshotReadAt, SNAPSHOT_AT);
  assert.equal(lifecycle.coverage.toRecordTime, SNAPSHOT_AT);
});

test('paging through full pages to a short page is complete and bounded by the snapshot', async () => {
  const items = historyOf(5);
  const ledger = fakeLedger(items, 9);
  const history = await collect(ledger);
  assert.equal(history.complete, true);
  assert.equal(history.updates.length, 5);
  assert.deepEqual(ledger.requests.map((r) => [r.body.beginExclusive, r.body.endInclusive]), [[0, 9], [2, 9], [4, 9]]);
  const exact = await collect(fakeLedger(historyOf(4), 4));
  assert.equal(exact.complete, true);
  assert.equal(exact.stoppedReason, 'reached_snapshot');
  assert.equal(lifecycleOf(history).streams.length, 5);
});

test('a non-advancing offset, an HTTP error or the page cap leave the export incomplete', async () => {
  const stuck = await collect(fakeLedger(historyOf(5), 9, { stuck: true }));
  assert.equal(stuck.complete, false);
  assert.equal(stuck.stoppedReason, 'offset_not_advancing');
  assert.equal(stuck.readThroughOffset, 2);
  const stuckLifecycle = lifecycleOf(stuck);
  assert.equal(stuckLifecycle.coverage.complete, false);
  assert.equal(stuckLifecycle.coverage.readThroughOffset, '2');
  assert.equal(stuckLifecycle.coverage.toRecordTime, '2027-01-02T00:00:00Z');
  assert.match(stuckLifecycle.coverage.incompleteReasons[0], /^offset_not_advancing/);

  const failed = await collect(fakeLedger(historyOf(5), 9, { failOnCall: 2 }));
  assert.equal(failed.complete, false);
  assert.equal(failed.stoppedReason, 'error');
  assert.match(failed.incompleteReasons[0], /HTTP 503/);
  assert.equal(lifecycleOf(failed).coverage.complete, false);

  const capped = await collect(fakeLedger(historyOf(5), 9), { maxPages: 2 });
  assert.equal(capped.complete, false);
  assert.equal(capped.stoppedReason, 'page_cap');
  assert.equal(capped.updates.length, 4);
  assert.equal(lifecycleOf(capped).coverage.complete, false);
});

test('a claimed complete export without a snapshot, or short of it, is not complete', () => {
  const base = { operator: 'op::1220dddd', fromOffset: 0, toOffset: 9, complete: true, generatedAt: '2027-02-01T00:00:00Z' };
  const noSnapshot = buildLifecycle([], base);
  assert.equal(noSnapshot.coverage.complete, false);
  assert.deepEqual(noSnapshot.coverage.incompleteReasons, ['snapshot_unknown']);
  assert.equal(noSnapshot.coverage.toRecordTime, null);
  const short = buildLifecycle([], { ...base, snapshotReadAt: SNAPSHOT_AT, readThroughOffset: 7 });
  assert.equal(short.coverage.complete, false);
  assert.deepEqual(short.coverage.incompleteReasons, ['snapshot_not_reached']);
});

test('exports the scheduled start, end and funding deadlines the report clamps to', () => {
  offset = 0;
  const updates = [
    tx('2026-12-30T10:00:00Z', [created('c1', record())]),
    tx('2026-12-30T11:00:00Z', [
      exercised('c1', 'RecordDistributionFunding', { amount: '60.0', expectedSequence: '1', settlementDeadline: '2027-02-20T00:00:00Z' }),
      created('c2', record({ status: 'AwaitingRecipients', currentSettlementDeadline: '2027-02-20T00:00:00Z' })),
    ]),
  ];
  const [stream] = buildLifecycle(updates, { operator: 'op::1220dddd', fromOffset: 0, toOffset: offset, snapshotReadAt: SNAPSHOT_AT, complete: true }).streams;
  assert.equal(stream.startTime, '2027-01-01T00:00:00.000Z');
  assert.equal(stream.endTime, '2027-02-12T00:00:00.000Z');
  assert.equal(stream.currentSettlementDeadline, '2027-02-20T00:00:00.000Z');
  assert.equal(stream.events.find((e) => e.type === 'funded').settlementDeadline, '2027-02-20T00:00:00.000Z');
});
