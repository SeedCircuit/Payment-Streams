import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  attributionOf,
  buildLifecycleReport,
  collectUpdates,
  detectStartMigration,
  evaluateEvidence,
  evidenceFromTransaction,
  featuredAppsFrom,
  formatLifecycleTable,
  registryFrom,
  dryRunReasons,
  networkOf,
  settlementIdsNeedingVerdicts,
  verdictFromEvent,
} from './scan-usage-report.mjs';
import { cadenceLabel, publicEvidence, renderEvidencePage, windowLength } from './m4-evidence-page.mjs';

const DAY = 86_400_000;
const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const at = (d) => new Date(T0 + d * DAY).toISOString();

const PAYER_A = 'payer-a::1220aaaa';
const PAYER_B = 'payer-b::1220bbbb';
const PAYER_C = 'payer-c::1220c0c0';
const PAYER_U = 'payer-u::1220abab';
const AFFILIATE = 'affiliate-x::1220cccc';
const R1 = 'receiver-1::1220dddd';
const R2 = 'receiver-2::1220eeee';
const R3 = 'receiver-3::1220ffff';

const appNames = {
  'app-a': { name: 'App A', parties: [PAYER_A], featuredApp: true },
  'app-b': { name: 'App B', parties: [PAYER_B], featuredApp: true },
  'app-c': { name: 'App C', parties: [PAYER_C] },
};
const registry = registryFrom({ apps: appNames });
const featuredApps = featuredAppsFrom({ apps: appNames });
const registryApps = new Set(Object.keys(appNames));
const COMPLETE = {
  coveredFrom: at(0), until: at(70), lastProcessedRecordTime: at(69), stoppedReason: 'passed_until',
  startMigrationId: 1, earliestMigrationId: 1, migrationIds: [1], pages: 4,
};

function settleRow(streamId, payer, legs, sequence, recordTime, updateId = `upd-${streamId}-${sequence}`, extra = {}) {
  return {
    kind: 'settle_batch',
    countsAsPayment: true,
    ref: `${streamId}:cycle-${sequence}`,
    appMeta: 'streams-operator',
    sender: payer,
    receiver: legs[0][1],
    receivers: [...new Set(legs.map(([, r]) => r))],
    amount: legs.length,
    streamId,
    legs: legs.map(([legId, receiver]) => ({ legId, sender: payer, receiver, amount: 1 })),
    relationships: legs.map(([legId]) => `${streamId}/${legId}`),
    sequence,
    settledAt: recordTime,
    recordTime,
    updateId,
    ...extra,
  };
}

function batch(streamId, payer, legs, settledDays, { activatedDay = 0, integrator } = {}) {
  return settledDays.map((d, i) => settleRow(streamId, payer, legs, i + 1, at(d), undefined, {
    integratorMeta: integrator,
    ...(activatedDay === null ? {} : { activatedAt: at(activatedDay) }),
  }));
}

function direct(streamId, payer, receiver, settledDays) {
  return settledDays.map((d, i) => ({
    kind: 'direct_transfer_completed', countsAsPayment: true,
    ref: `${streamId}:cycle-${i + 1}`,
    sender: payer, receiver, amount: 1,
    recordTime: at(d), updateId: `upd-${streamId}-${i + 1}`,
  }));
}

const scanOnly = (evidence, opts = {}) =>
  buildLifecycleReport(evaluateEvidence(evidence, { registry, excludeParties: opts.excludeParties }), {
    registry, registryApps, appNames, featuredApps, ...opts,
  });
const srel = (lc, id) => lc.scanOnlyUnverified.relationships.find((r) => r.relationship === id);

test('scan-only: 4 weekly payments from day 0 end on day 28 and do not qualify; 5 do', () => {
  const lc = scanOnly([
    ...batch('s4', PAYER_A, [['r1', R1]], [7, 14, 21, 28]),
    ...batch('s5', PAYER_A, [['r1', R1]], [7, 14, 21, 28, 35]),
  ]);
  const four = srel(lc, 's4/r1');
  const five = srel(lc, 's5/r1');
  assert.equal(four.activeDays, 28);
  assert.equal(four.qualifies, false);
  assert.deepEqual(four.reasons, ['too_short']);
  assert.equal(five.activeDays, 35);
  assert.equal(five.qualifies, true);
  assert.equal(five.settlements, 5);
  assert.equal(five.periodDays, 7);
  assert.equal(five.settlementSuccessPct, 100);
  assert.deepEqual(five.settlementUpdateIds, ['upd-s5-1', 'upd-s5-2', 'upd-s5-3', 'upd-s5-4', 'upd-s5-5']);
});

test('scan-only: activation is inferred as first settlement minus one period when not stamped', () => {
  const r = srel(scanOnly(batch('s5', PAYER_A, [['r1', R1]], [7, 14, 21, 28, 35], { activatedDay: null })), 's5/r1');
  assert.equal(r.activatedAtSource, 'inferred');
  assert.equal(r.activatedAt, at(0));
  assert.equal(r.qualifies, true);
});

test('scan-only: a missed period (gap) disqualifies even when long enough', () => {
  const evidence = batch('sg', PAYER_A, [['r1', R1]], [7, 14, 21, 35, 42, 49]);
  evidence.forEach((e, i) => { e.sequence = [1, 2, 3, 5, 6, 7][i]; });
  const r = srel(scanOnly(evidence), 'sg/r1');
  assert.equal(r.activeDays, 49);
  assert.equal(r.maxGapDays, 14);
  assert.equal(r.qualifies, false);
  assert.deepEqual(r.reasons, ['gap']);
  assert.equal(r.expectedPeriods, 7);
  assert.equal(r.settlementSuccessPct, 85.7);
});

test('scan-only: a back-dated activation stamp cannot stretch the active period', () => {
  const r = srel(scanOnly(batch('sb', PAYER_A, [['r1', R1]], [53, 60], { activatedDay: 0 })), 'sb/r1');
  assert.equal(r.activeDays, 14);
  assert.ok(r.reasons.includes('too_short'));
});

test('scan-only: a single settlement never qualifies', () => {
  const lc = scanOnly(batch('s1', PAYER_A, [['r1', R1], ['r2', R2]], [40], { activatedDay: 0 }));
  assert.ok(srel(lc, 's1/r1').reasons.includes('insufficient_settlements'));
});

test('scan-only: affiliate receiver leg is excluded while the other leg of the batch stays', () => {
  const evidence = batch('sx', PAYER_A, [['r1', R1], ['r2', AFFILIATE]], [7, 14, 21, 28, 35]);
  const excludeParties = new Set([AFFILIATE]);
  const evaluated = evaluateEvidence(evidence, { registry, excludeParties });
  assert.ok(evaluated.every((e) => !e.excluded));
  assert.deepEqual(evaluated[0].excludedLegs.map((l) => l.relationship), ['sx/r2']);
  const lc = scanOnly(evidence, { excludeParties });
  assert.deepEqual(lc.scanOnlyUnverified.relationships.map((r) => r.relationship), ['sx/r1']);
  assert.equal(lc.scanOnlyUnverified.excludedRelationships[0].exclusionReason, 'affiliate_receiver');
});

test('scan-only: self payment and affiliate pairs on direct streams are excluded per leg', () => {
  const excludeParties = new Set([AFFILIATE]);
  const lc = scanOnly([
    ...direct('d-self', PAYER_A, PAYER_A, [7, 14, 21, 28, 35]),
    ...direct('d-aff', PAYER_A, AFFILIATE, [7, 14, 21, 28, 35]),
    ...direct('d-ok', PAYER_A, R1, [7, 14, 21, 28, 35]),
  ], { excludeParties });
  assert.deepEqual(lc.scanOnlyUnverified.relationships.map((r) => [r.relationship, r.kind, r.qualifies]), [['d-ok', 'direct', true]]);
  const reasons = Object.fromEntries(lc.scanOnlyUnverified.excludedRelationships.map((r) => [r.relationship, r.exclusionReason]));
  assert.deepEqual(reasons, { 'd-self': 'self_payment', 'd-aff': 'affiliate_receiver' });
});

test('scan-only per-app summary keeps registry attribution and tag mismatch flags', () => {
  const lc = scanOnly([
    ...batch('a1', PAYER_A, [['r1', R1], ['r2', R2]], [7, 14, 21, 28, 35], { integrator: 'app-a' }),
    ...batch('a2', PAYER_A, [['r1', R3]], [7, 14, 21, 28]),
    ...batch('b1', PAYER_B, [['r1', R1]], [7, 14, 21, 28, 35, 42], { integrator: 'app-a' }),
    ...batch('u1', PAYER_U, [['r1', R1]], [7, 14, 21, 28, 35], { integrator: 'app-u' }),
  ]);
  const byApp = Object.fromEntries(lc.scanOnlyUnverified.perApp.map((a) => [a.app, a]));
  assert.equal(byApp['app-a'].relationships, 3);
  assert.equal(byApp['app-a'].qualifyingRelationships, 2);
  assert.deepEqual(byApp['app-a'].nonQualifying.map((n) => [n.relationship, n.reason]), [['a2/r1', 'too_short']]);
  assert.equal(srel(lc, 'b1/r1').app, 'app-b');
  assert.equal(srel(lc, 'b1/r1').tagMismatch, true);
  assert.equal(byApp['app-u'].verified, false);
  assert.equal(srel(lc, 'u1/r1').attributedBy, 'tag');
  assert.match(lc.scanOnlyUnverified.label, /UNVERIFIED/);
});

test('without LIFECYCLE_FILE the milestone is unverified and never met', () => {
  const lc = scanOnly(batch('a1', PAYER_A, [['r1', R1]], [7, 14, 21, 28, 35, 42, 49, 56, 63]), {
    windowStart: at(30), targetApps: 1, targetStreams: 1, collection: COMPLETE,
  });
  const m = lc.milestone;
  assert.equal(m.evaluatedStatus, 'unverified');
  assert.equal(m.reason, 'lifecycle_file_required');
  assert.equal(m.qualifyingStreams.met, false);
  assert.equal(m.verifiedFeaturedApps.met, false);
  assert.equal(m.qualifyingStreams.count, 0);
  assert.ok(lc.scanOnlyUnverified.relationships.length > 0);
  assert.equal(scanOnly([]).milestone.reason, 'window_start_required');
});

const weekly = (start, count, skip = []) =>
  Array.from({ length: count }, (_, i) => [start + 7 * (i + 1), i + 1]).filter(([, k]) => !skip.includes(k));

function lcStream(streamId, payer, legs, { start = 0, activated = start, settled = weekly(start, 9), extra = [], scheduledPeriods = null } = {}) {
  const events = [
    { type: 'created', at: at(start), updateId: `c-${streamId}` },
    { type: 'funded', at: at(start), updateId: `f-${streamId}`, amount: '100', fundingSequence: 1, settlementDeadline: at(start + 90) },
    ...legs.map(([, receiver]) => ({ type: 'recipient_authorized', at: at(start), updateId: `ra-${streamId}-${receiver}`, receiver })),
    { type: 'activated', at: at(activated), updateId: `a-${streamId}` },
    ...settled.map(([d, k, more = {}]) => ({
      type: 'settled', at: at(d), updateId: `upd-${streamId}-${k}`, sequence: k, settlementId: `upd-${streamId}-${k}`,
      settledAt: at(d), grossAmount: String(legs.length), exhausted: false, ...more,
    })),
    ...extra,
  ].sort((x, y) => Date.parse(x.at) - Date.parse(y.at));
  return {
    streamId, payer, instrument: { admin: 'registry-admin::1220abcd', id: 'Amulet' },
    periodSeconds: 7 * 86400, startTime: at(start), endTime: null, scheduledPeriods,
    legs: legs.map(([legId, receiver]) => ({ legId, receiver, amountPerPeriod: '1' })),
    status: 'DistributionActive', events,
  };
}

const scanFor = (stream, { drop = [] } = {}) => stream.events
  .filter((e) => e.type === 'settled' && !drop.includes(e.sequence))
  .map((e) => settleRow(stream.streamId, stream.payer, stream.legs.map((l) => [l.legId, l.receiver]), e.sequence, e.at, e.settlementId));

const lifecycleDoc = (streams, coverage = {}) => {
  const toRecordTime = coverage.toRecordTime ?? at(70);
  return {
    version: 1, generatedAt: at(70), operator: 'operator::1220f00d',
    coverage: {
      fromOffset: '0', toOffset: '999', snapshotOffset: '999', readThroughOffset: '999', snapshotReadAt: toRecordTime,
      lastRecordTime: toRecordTime, toRecordTime, complete: true, stoppedReason: 'end_of_range', incompleteReasons: [], ...coverage,
    },
    streams,
  };
};

function milestoneReport(streams, scan, opts = {}) {
  return buildLifecycleReport(scan, {
    registry, registryApps, appNames, featuredApps,
    lifecycle: lifecycleDoc(streams, opts.coverage),
    windowStart: at(30), since: at(0), until: at(70),
    collection: COMPLETE, targetApps: 1, targetStreams: 1,
    ...opts,
  });
}
const mrel = (lc, id) => [...lc.relationships, ...lc.excludedRelationships].find((r) => r.relationship === id);

test('A and B pass for a featured app stream active and settled on schedule across the window', () => {
  const s = lcStream('ok', PAYER_A, [['r1', R1], ['r2', R2]]);
  const lc = milestoneReport([s], scanFor(s));
  const r = mrel(lc, 'ok/r1');
  assert.equal(r.activeThroughoutWindow.status, 'pass');
  assert.equal(r.scheduledSettlementsSucceeded.status, 'pass');
  assert.deepEqual(r.scheduledSettlementsSucceeded.dueSequences, [5, 6, 7, 8]);
  assert.equal(r.scheduledSettlementsSucceeded.settledOnTime, 4);
  assert.equal(r.qualifies, true);
  const m = lc.milestone;
  assert.equal(m.evaluatedStatus, 'passed');
  assert.deepEqual(m.window, { start: at(30), end: at(60) });
  assert.deepEqual(m.verifiedFeaturedApps, { count: 1, target: 1, met: true, apps: ['app-a'] });
  assert.deepEqual(m.qualifyingStreams, { count: 2, target: 1, met: true });
  assert.equal(m.collection.complete, true);
  assert.equal(m.lifecycleCoverage.complete, true);
  assert.match(formatLifecycleTable(lc), /DRY RUN, not M4 evidence .*evaluated as PASSED/);
});

test('A fails for a stream activated 3 days after windowStart', () => {
  const s = lcStream('late-start', PAYER_A, [['r1', R1]], { start: 33, settled: weekly(33, 4) });
  const r = mrel(milestoneReport([s], scanFor(s)), 'late-start/r1');
  assert.equal(r.activeThroughoutWindow.status, 'fail');
  assert.deepEqual(r.activeThroughoutWindow.reasons, ['not_active_at_window_start']);
  assert.equal(r.activeThroughoutWindow.activatedInWindowAt, at(33));
  assert.equal(r.scheduledSettlementsSucceeded.status, 'pass');
  assert.equal(r.qualifies, false);
});

test('A fails for a stream cancelled 2 days before windowEnd; reported as B-only', () => {
  const s = lcStream('cx', PAYER_A, [['r1', R1]], {
    settled: weekly(0, 8), extra: [{ type: 'cancelled', at: at(58), updateId: 'cancel-cx' }],
  });
  const lc = milestoneReport([s], scanFor(s));
  const r = mrel(lc, 'cx/r1');
  assert.deepEqual(r.activeThroughoutWindow.reasons, ['closed_in_window:cancelled']);
  assert.equal(r.activeThroughoutWindow.interval.closedAt, at(58));
  assert.equal(r.scheduledSettlementsSucceeded.status, 'pass');
  assert.equal(lc.milestone.qualifyingStreams.count, 0);
  assert.equal(lc.milestone.scheduledSettlementsSucceeded.settlementsOnly, 1);
  assert.equal(lc.milestone.activeThroughoutWindow.count, 0);
  assert.equal(lc.milestone.evaluatedStatus, 'not_met');
});

test('A fails on pause/resume and on funding exhaustion inside the window', () => {
  const paused = lcStream('pz', PAYER_A, [['r1', R1]], {
    extra: [{ type: 'paused', at: at(45), updateId: 'p' }, { type: 'resumed', at: at(45.5), updateId: 'r' }],
  });
  const exhausted = lcStream('ex', PAYER_A, [['r1', R1]], {
    settled: weekly(0, 9).map(([d, k]) => (k === 6 ? [d, k, { exhausted: true }] : [d, k])),
    extra: [
      { type: 'funded', at: at(42.5), updateId: 'f2', amount: '10', fundingSequence: 2 },
      { type: 'activated', at: at(42.6), updateId: 'a2' },
    ],
  });
  const lc = milestoneReport([paused, exhausted], [...scanFor(paused), ...scanFor(exhausted)]);
  assert.deepEqual(mrel(lc, 'pz/r1').activeThroughoutWindow.reasons, ['paused_in_window']);
  assert.deepEqual(mrel(lc, 'ex/r1').activeThroughoutWindow.reasons, ['funding_exhausted_in_window']);
});

test('A is pending, not passed, while the lifecycle export has not reached windowEnd', () => {
  const s = lcStream('open', PAYER_A, [['r1', R1]], { settled: weekly(0, 7) });
  const lc = milestoneReport([s], scanFor(s), { coverage: { toRecordTime: at(50) } });
  const r = mrel(lc, 'open/r1');
  assert.equal(r.activeThroughoutWindow.status, 'pending');
  assert.deepEqual(r.activeThroughoutWindow.reasons, ['window_not_elapsed']);
  assert.equal(r.scheduledSettlementsSucceeded.status, 'pending');
  assert.deepEqual(r.scheduledSettlementsSucceeded.pendingSequences, [8]);
  assert.equal(lc.milestone.evaluatedStatus, 'incomplete');
  assert.ok(lc.milestone.incompleteReasons.includes('window_not_elapsed'));
  assert.ok(lc.milestone.incompleteReasons.includes('relationships_pending'));
  assert.equal(lc.milestone.qualifyingStreams.met, false);
});

test('B fails on one missing due settlement and on a late one', () => {
  const missing = lcStream('miss', PAYER_A, [['r1', R1]], { settled: weekly(0, 9, [6]) });
  const late = lcStream('late', PAYER_A, [['r1', R1]], {
    settled: weekly(0, 9).map(([d, k]) => (k === 6 ? [d + 2, k] : [d, k])),
  });
  const lc = milestoneReport([missing, late], [...scanFor(missing), ...scanFor(late)]);
  const m = mrel(lc, 'miss/r1').scheduledSettlementsSucceeded;
  assert.equal(m.status, 'fail');
  assert.deepEqual(m.reasons, ['missing_settlement:6']);
  assert.equal(m.due, 4);
  assert.equal(m.missing, 1);
  assert.deepEqual(m.missingSequences, [6]);
  assert.equal(mrel(lc, 'miss/r1').activeThroughoutWindow.status, 'pass');
  const l = mrel(lc, 'late/r1').scheduledSettlementsSucceeded;
  assert.deepEqual(l.reasons, ['late_settlement:6']);
  assert.equal(l.settledOnTime, 3);
  assert.equal(l.late, 1);
  assert.equal(lc.milestone.activeThroughoutWindow.activeOnly, 2);
});

test('B times a payment by its corroborated settlement, not by when it was recorded', () => {
  const s = lcStream('recov', PAYER_A, [['r1', R1]], {
    settled: weekly(0, 9).map(([d, k]) => (k === 6 ? [d + 2, k, { settledAt: at(d) }] : [d, k])),
  });
  const scan = s.events
    .filter((e) => e.type === 'settled')
    .map((e) => settleRow('recov', PAYER_A, [['r1', R1]], e.sequence, e.settledAt, e.settlementId));
  const b = mrel(milestoneReport([s], scan), 'recov/r1').scheduledSettlementsSucceeded;
  assert.equal(b.status, 'pass');
  assert.equal(b.late, 0);
  assert.deepEqual(b.recordedLateSequences, [6]);
  const six = b.paymentTimes.find((p) => p.sequence === 6);
  assert.equal(six.paidAtSource, 'scan_settlement');
  assert.equal(six.paidAt, at(42));
  assert.equal(six.recordedAt, at(44));
});

test('B treats a settlement inside the grace period as on time', () => {
  const s = lcStream('grace', PAYER_A, [['r1', R1]], {
    settled: weekly(0, 9).map(([d, k]) => (k === 6 ? [d + 0.9, k] : [d, k])),
  });
  assert.equal(mrel(milestoneReport([s], scanFor(s)), 'grace/r1').scheduledSettlementsSucceeded.status, 'pass');
});

test('B fails as uncorroborated when a lifecycle settlement has no matching Scan evidence', () => {
  const noScan = lcStream('ns', PAYER_A, [['r1', R1]]);
  const wrongId = lcStream('wid', PAYER_A, [['r1', R1]]);
  const wrongLeg = lcStream('wl', PAYER_A, [['r1', R1]]);
  const scan = [
    ...scanFor(noScan, { drop: [7] }),
    ...scanFor(wrongId).map((row) => (row.sequence === 5 ? { ...row, updateId: 'upd-other' } : row)),
    ...scanFor(wrongLeg).map((row) => (row.sequence === 8 ? settleRow('wl', PAYER_A, [['r9', R1]], 8, row.recordTime, row.updateId) : row)),
  ];
  const lc = milestoneReport([noScan, wrongId, wrongLeg], scan);
  assert.deepEqual(mrel(lc, 'ns/r1').scheduledSettlementsSucceeded.reasons, ['uncorroborated_settlement:7']);
  assert.deepEqual(mrel(lc, 'wid/r1').scheduledSettlementsSucceeded.reasons, ['uncorroborated_settlement:5']);
  assert.deepEqual(mrel(lc, 'wl/r1').scheduledSettlementsSucceeded.uncorroboratedSequences, [8]);
  assert.equal(lc.milestone.qualifyingStreams.count, 0);
});

test('B fails when no settlement falls due inside the window', () => {
  const s = lcStream('short', PAYER_A, [['r1', R1]], { scheduledPeriods: 3, settled: weekly(0, 3) });
  const r = mrel(milestoneReport([s], scanFor(s)), 'short/r1');
  assert.deepEqual(r.scheduledSettlementsSucceeded.reasons, ['no_due_settlements_in_window']);
  assert.equal(r.scheduledSettlementsSucceeded.due, 0);
});

test('only verified featured app relationships count; the rest is ecosystem adoption', () => {
  const fa = lcStream('fa', PAYER_A, [['r1', R1]]);
  const notFeatured = lcStream('nf', PAYER_C, [['r1', R2]]);
  const unregistered = lcStream('ur', PAYER_U, [['r1', R3]]);
  const scan = [...scanFor(fa), ...scanFor(notFeatured), ...scanFor(unregistered).map((r) => ({ ...r, integratorMeta: 'app-u' }))];
  const lc = milestoneReport([fa, notFeatured, unregistered], scan, { targetApps: 2, targetStreams: 2 });
  const m = lc.milestone;
  assert.equal(mrel(lc, 'nf/r1').qualifies, true);
  assert.equal(mrel(lc, 'nf/r1').eligibility, 'registered_not_featured');
  assert.equal(mrel(lc, 'ur/r1').eligibility, 'unregistered_payer');
  assert.deepEqual(m.qualifyingStreams, { count: 1, target: 2, met: false });
  assert.deepEqual(m.verifiedFeaturedApps.apps, ['app-a']);
  assert.equal(m.ecosystemAdoption.qualifying, 2);
  assert.deepEqual(m.ecosystemAdoption.byEligibility, { registered_not_featured: 1, unregistered_payer: 1 });
  assert.deepEqual(m.ecosystemAdoption.apps, ['app-c', 'app-u']);
  assert.equal(m.evaluatedStatus, 'not_met');
  const byApp = Object.fromEntries(lc.perApp.map((a) => [a.app, a]));
  assert.equal(byApp['app-a'].featuredApp, true);
  assert.equal(byApp['app-c'].featuredApp, false);
});

test('affiliate legs in the lifecycle file are excluded from the milestone', () => {
  const s = lcStream('aff', PAYER_A, [['r1', R1], ['r2', AFFILIATE]]);
  const lc = milestoneReport([s], scanFor(s), { excludeParties: new Set([AFFILIATE]) });
  assert.deepEqual(lc.relationships.map((r) => r.relationship), ['aff/r1']);
  assert.equal(lc.milestone.excludedRelationships.byReason.affiliate_receiver, 1);
  assert.equal(lc.milestone.qualifyingStreams.count, 1);
});

const sidesAlloc = (side, authorizer, otherside, meta) => ({
  event_type: 'exercised_event',
  choice: 'AllocationFactory_Allocate',
  contract_id: 'factory-cid',
  choice_argument: {
    settlement: { executors: ['operator::1220f00d'], id: 'fund-1', meta: { values: { 'cantonstreams.dev/stream-id': 'sid-1' } } },
    allocation: {
      authorizer: { owner: authorizer },
      transferLegSides: [{ transferLegId: 'r1', side, otherside: { owner: otherside }, amount: '7.0' }],
      meta: { values: {} },
    },
    extraArgs: { meta: { values: meta } },
  },
  exercise_result: { output: { tag: 'AllocationInstructionResult_Completed', value: { allocationCid: `alloc-${side}` } } },
});
const transferEx = (tag, value) => ({
  event_type: 'exercised_event',
  choice: 'TransferFactory_Transfer',
  contract_id: 'transfer-factory-cid',
  choice_argument: {
    transfer: { sender: PAYER_A, receiver: R1, amount: '5', meta: { values: { 'cantonstreams.dev/ref': 'd1:cycle-1' } } },
  },
  exercise_result: { output: { tag, value } },
});
const tx = (updateId, day, events, migration = 1) => ({
  update_id: updateId, record_time: at(day), migration_id: migration,
  events_by_id: Object.fromEntries(events.map((e, i) => [`#${updateId}:${i}`, e])),
});

test('funding, authorization, pending and cancel events are classified and never count as payments', () => {
  const funding = attributionOf(sidesAlloc('SenderSide', PAYER_A, R1, { 'cantonstreams.dev/stream-id': 'sid-1', 'cantonstreams.dev/funding-id': 'f1' }));
  assert.equal(funding.kind, 'allocation_created');
  assert.equal(funding.countsAsPayment, false);
  assert.equal(funding.sender, PAYER_A);
  const auth = attributionOf(sidesAlloc('ReceiverSide', R1, PAYER_A, { 'cantonstreams.dev/stream-id': 'sid-1', 'cantonstreams.dev/recipient-authorization-id': 'a1' }));
  assert.equal(auth.kind, 'recipient_authorization');
  assert.equal(auth.countsAsPayment, false);
  assert.equal(auth.receiver, R1);
  const v1 = attributionOf({
    create_arguments: { allocation: { settlement: { settlementRef: { id: 's:cycle-1' } }, transferLeg: { sender: PAYER_A, receiver: R1, amount: '1' } } },
    contract_id: 'v1-alloc',
  });
  assert.deepEqual([v1.kind, v1.countsAsPayment], ['allocation_created', false]);
  assert.deepEqual(
    ['_Completed', '_Pending', '_Failed', ''].map((t) => {
      const f = attributionOf(transferEx(t && `TransferInstructionResult${t}`, { transferInstructionCid: 'ti-1' }));
      return [f.kind, f.countsAsPayment];
    }),
    [
      ['direct_transfer_completed', true],
      ['pending_transfer_instruction', false],
      ['transfer_failed', false],
      ['transfer_result_unknown', false],
    ],
  );

  const known = new Map();
  const fundTx = evidenceFromTransaction(tx('u-fund', 31, [
    sidesAlloc('SenderSide', PAYER_A, R1, { 'cantonstreams.dev/stream-id': 'sid-1' }),
    sidesAlloc('ReceiverSide', R1, PAYER_A, { 'cantonstreams.dev/stream-id': 'sid-1' }),
  ]), known);
  const pendingTx = evidenceFromTransaction(tx('u-pend', 32, [transferEx('TransferInstructionResult_Pending', { transferInstructionCid: 'ti-1' })]), known);
  const cancelTx = evidenceFromTransaction(tx('u-cancel', 33, [{ event_type: 'exercised_event', choice: 'Allocation_Cancel', contract_id: 'alloc-SenderSide' }]), known);
  const acceptTx = evidenceFromTransaction(tx('u-acc', 34, [{ event_type: 'exercised_event', choice: 'TransferInstruction_Accept', contract_id: 'ti-1' }]), known);
  assert.deepEqual(cancelTx.map((e) => [e.kind, e.countsAsPayment, e.streamId]), [['allocation_cancelled', false, 'sid-1']]);
  assert.deepEqual(acceptTx.map((e) => [e.kind, e.countsAsPayment, e.ref, e.linkedUpdateId]), [['transfer_instruction_accepted', true, 'd1:cycle-1', 'u-pend']]);

  const lc = buildLifecycleReport([...fundTx, ...pendingTx, ...cancelTx], { registry, featuredApps });
  assert.equal(lc.payments.length, 0);
  assert.equal(lc.scanOnlyUnverified.relationships.length, 0);
  assert.equal(lc.eventKinds.allocation_created.count, 1);
  assert.equal(lc.eventKinds.recipient_authorization.count, 1);
  assert.equal(lc.eventKinds.pending_transfer_instruction.count, 1);
  assert.equal(lc.eventKinds.allocation_cancelled.count, 1);
  assert.equal(lc.eventKinds.settle_batch.countsAsPayment, true);
  const withAccept = buildLifecycleReport([...fundTx, ...pendingTx, ...acceptTx], { registry, featuredApps });
  assert.deepEqual(withAccept.payments.map((p) => p.kind), ['transfer_instruction_accepted']);
});

test('legacy state rows without a kind: SettleBatch rows count, others do not', () => {
  const legacy = [
    { ...settleRow('lg', PAYER_A, [['r1', R1]], 1, at(7)), kind: undefined, countsAsPayment: undefined },
    { ref: 'lg2:cycle-1', sender: PAYER_A, receiver: R1, amount: 1, recordTime: at(8), updateId: 'legacy-alloc' },
  ];
  const lc = buildLifecycleReport(legacy, { registry });
  assert.deepEqual(lc.payments.map((p) => p.kind), ['settle_batch']);
  assert.equal(lc.eventKinds.unclassified.count, 1);
});

const settleEvent = (streamId, seq, legs = [['r1', R1]]) => ({
  event_type: 'exercised_event',
  choice: 'SettlementFactory_SettleBatch',
  contract_id: 'settlement-factory-cid',
  choice_argument: {
    extraArgs: { meta: { values: {
      'cantonstreams.dev/ref': `${streamId}:cycle-${seq}`,
      'cantonstreams.dev/stream-id': streamId,
      'cantonstreams.dev/settlement-sequence': String(seq),
      'cantonstreams.dev/legs': legs.map(([l]) => l).join(','),
    } } },
    transferLegs: legs.map(([legId, receiver]) => ({ transferLegId: legId, sender: { owner: PAYER_A }, receiver: { owner: receiver }, amount: '1' })),
  },
});

function fakeScan(txs, pageSize = 2) {
  const ordered = [...txs].sort((a, b) => a.migration_id - b.migration_id || Date.parse(a.record_time) - Date.parse(b.record_time));
  return async (after) => ({
    transactions: ordered
      .filter((t) => t.migration_id > after.after_migration_id
        || (t.migration_id === after.after_migration_id && Date.parse(t.record_time) > Date.parse(after.after_record_time)))
      .slice(0, pageSize),
  });
}

test('collection spanning a migration boundary scans the earlier migration first, then the later one', async () => {
  const fetchPage = fakeScan([
    tx('m3-a', 5, [settleEvent('mig', 1)], 3),
    tx('m3-b', 20, [settleEvent('mig', 2)], 3),
    tx('m3-c', 40, [settleEvent('mig', 3)], 3),
    tx('m4-a', 45, [settleEvent('mig', 4)], 4),
    tx('m4-b', 50, [settleEvent('mig', 5)], 4),
    tx('m4-c', 75, [settleEvent('mig', 6)], 4),
  ]);
  const earliest = await detectStartMigration(fetchPage, at(10));
  assert.equal(earliest, 3);
  const state = {
    cursor: { after_record_time: at(10), after_migration_id: earliest }, scanned: 0, evidence: [],
    collection: { coveredFrom: at(10), startMigrationId: earliest, earliestMigrationId: earliest, pages: 0, migrationIds: [] },
  };
  await collectUpdates({ fetchPage, state, since: at(10), until: at(70) });
  assert.deepEqual(state.evidence.map((e) => e.updateId), ['m3-b', 'm3-c', 'm4-a', 'm4-b']);
  assert.deepEqual(state.collection.migrationIds, [3, 4]);
  assert.equal(state.collection.stoppedReason, 'passed_until');
  const lc = buildLifecycleReport(state.evidence, { since: at(10), until: at(70), collection: state.collection });
  assert.equal(lc.milestone.collection.complete, true);
  assert.equal(lc.milestone.collection.coveredTo, at(70));

  const skipped = {
    cursor: { after_record_time: at(10), after_migration_id: 4 }, scanned: 0, evidence: [],
    collection: { coveredFrom: at(10), startMigrationId: 4, earliestMigrationId: earliest, pages: 0, migrationIds: [] },
  };
  await collectUpdates({ fetchPage, state: skipped, since: at(10), until: at(70) });
  const lc2 = buildLifecycleReport(skipped.evidence, { since: at(10), until: at(70), collection: skipped.collection });
  assert.deepEqual(lc2.milestone.collection.incompleteReasons, ['earlier_migration_not_scanned']);
});

test('a page-capped collection makes the milestone incomplete even when every relationship passes', async () => {
  const s = lcStream('cap', PAYER_A, [['r1', R1]]);
  const txs = s.events.filter((e) => e.type === 'settled').map((e) => tx(e.settlementId, (Date.parse(e.at) - T0) / DAY, [settleEvent('cap', e.sequence)]));
  const state = {
    cursor: { after_record_time: at(0), after_migration_id: 1 }, scanned: 0, evidence: [],
    collection: { coveredFrom: at(0), startMigrationId: 1, earliestMigrationId: 1, pages: 0, migrationIds: [] },
  };
  await collectUpdates({ fetchPage: fakeScan(txs, 3), state, since: at(0), until: at(70), maxPages: 1 });
  assert.equal(state.collection.stoppedReason, 'page_cap');
  const capped = milestoneReport([s], scanFor(s), { collection: state.collection });
  assert.equal(capped.milestone.evaluatedStatus, 'incomplete');
  assert.ok(capped.milestone.collection.incompleteReasons.includes('stopped:page_cap'));
  assert.ok(capped.milestone.incompleteReasons.includes('scan_collection_incomplete'));
  assert.equal(capped.milestone.qualifyingStreams.met, false);

  await collectUpdates({ fetchPage: fakeScan(txs, 3), state, since: at(0), until: at(70) });
  assert.equal(state.collection.stoppedReason, 'end_of_data');
  assert.equal(state.evidence.length, 9);
  const resumed = milestoneReport([s], state.evidence, { collection: state.collection });
  assert.equal(resumed.milestone.collection.complete, true);
  assert.equal(resumed.milestone.evaluatedStatus, 'passed');
  const shortUntil = milestoneReport([s], scanFor(s), { collection: { ...COMPLETE, until: at(55) } });
  assert.ok(shortUntil.milestone.collection.incompleteReasons.includes('ends_before_required_end'));
  assert.equal(shortUntil.milestone.evaluatedStatus, 'incomplete');
  const lateStart = milestoneReport([s], scanFor(s), { collection: { ...COMPLETE, coveredFrom: at(31) } });
  assert.ok(lateStart.milestone.collection.incompleteReasons.includes('starts_after_required_start'));
  assert.equal(lateStart.milestone.evaluatedStatus, 'incomplete');
  const lifecyclePartial = milestoneReport([s], scanFor(s), { coverage: { complete: false } });
  assert.deepEqual(lifecyclePartial.milestone.incompleteReasons, ['lifecycle_coverage_incomplete']);
});

test('duplicate update ids are deduplicated and conflicting sequences are flagged, first counted', () => {
  const s = lcStream('dup', PAYER_A, [['r1', R1]]);
  const rows = scanFor(s);
  const k6 = rows.find((r) => r.sequence === 6);
  const rival = { ...k6, updateId: 'upd-dup-6-rival', recordTime: at(42.2) };
  const lc = milestoneReport([s], [...rows, k6, rival]);
  assert.equal(lc.evidenceFilter.duplicates, 1);
  assert.equal(lc.evidenceFilter.conflicting, 1);
  assert.deepEqual(lc.milestone.conflicts, [{
    source: 'scan', streamId: 'dup', sequence: 6,
    counted: { updateId: 'upd-dup-6', recordTime: at(42) },
    ignored: [{ updateId: 'upd-dup-6-rival', recordTime: at(42.2) }],
  }]);
  assert.equal(lc.payments.filter((p) => p.streamId === 'dup' && p.sequence === 6).length, 1);
  assert.equal(mrel(lc, 'dup/r1').qualifies, false);
  assert.deepEqual(mrel(lc, 'dup/r1').unresolvedConflicts, { sequences: [6], qualifiesIfResolved: true });
  assert.equal(lc.milestone.evaluatedStatus, 'incomplete');

  const earlierRival = { ...k6, updateId: 'upd-dup-6-rival', recordTime: at(41.9) };
  const lc2 = milestoneReport([s], [...rows, earlierRival]);
  assert.deepEqual(mrel(lc2, 'dup/r1').scheduledSettlementsSucceeded.reasons, ['uncorroborated_settlement:6']);

  const twice = lcStream('dup2', PAYER_A, [['r1', R1]], {
    extra: [{ type: 'settled', at: at(35.5), updateId: 'x', sequence: 5, settlementId: 'upd-dup2-5-again', exhausted: false }],
  });
  const lc3 = milestoneReport([twice], scanFor(twice));
  assert.ok(lc3.milestone.conflicts.some((c) => c.source === 'lifecycle' && c.sequence === 5));
});

test('persisted evidence outside SINCE/UNTIL and the window is filtered before reporting', () => {
  const s = lcStream('win', PAYER_A, [['r1', R1]]);
  const rows = scanFor(s);
  const lc = milestoneReport([s], rows);
  assert.equal(lc.evidenceFilter.from, at(30));
  assert.equal(lc.evidenceFilter.to, at(61));
  assert.equal(lc.evidenceFilter.outOfRange, 5);
  assert.deepEqual(lc.payments.map((p) => p.sequence), [5, 6, 7, 8]);
  assert.equal(srel(lc, 'win/r1').settlements, 4);

  const movedOut = rows.map((r) => (r.sequence === 5 ? { ...r, recordTime: at(29) } : r));
  const lc2 = milestoneReport([s], movedOut);
  assert.deepEqual(mrel(lc2, 'win/r1').scheduledSettlementsSucceeded.reasons, ['uncorroborated_settlement:5']);

  const lc3 = milestoneReport([s], rows, { until: at(50) });
  assert.equal(lc3.evidenceFilter.to, at(50));
  assert.deepEqual(lc3.payments.map((p) => p.sequence), [5, 6, 7]);
});

function memberSettle(batchId, payer, legs, periods, d) {
  return {
    choice: 'SettlementFactory_SettleBatch',
    choice_argument: {
      transferLegs: legs.map(([legId, receiver]) => ({
        transferLegId: legId,
        sender: { owner: payer },
        receiver: { owner: receiver },
        amount: '1',
        meta: { values: { 'cantonstreams.dev/stream-id': `${batchId}.${legId}` } },
      })),
      extraArgs: {
        meta: {
          values: {
            'cantonstreams.dev/batch-id': batchId,
            'cantonstreams.dev/leg-periods': periods,
            'cantonstreams.dev/settled-at': at(d),
            'cantonstreams.dev/app': 'streams-operator',
          },
        },
      },
    },
    _d: d,
  };
}

test('per-recipient batches: each recipient is its own relationship with its own period count', () => {
  const settles = [
    memberSettle('mb', PAYER_A, [['r1', R1]], 'r1:1', 7),
    memberSettle('mb', PAYER_A, [['r1', R1], ['r2', R2]], 'r1:2,r2:1', 14),
    ...[3, 4, 5].map((n) => memberSettle('mb', PAYER_A, [['r1', R1], ['r2', R2]], `r1:${n},r2:${n - 1}`, 7 * n)),
  ];
  const evidence = settles.map((ev, i) => ({
    ...attributionOf(ev),
    recordTime: at(ev._d),
    updateId: `upd-mb-${i + 1}`,
  }));
  assert.equal(evidence[1].kind, 'settle_batch');
  assert.equal(evidence[1].batchId, 'mb');
  assert.deepEqual(evidence[1].relationships, ['mb.r1/r1', 'mb.r2/r2']);
  assert.deepEqual(evidence[1].legs.map((l) => [l.streamId, l.sequence]), [['mb.r1', 2], ['mb.r2', 1]]);
  const lc = scanOnly(evidence);
  assert.equal(srel(lc, 'mb.r1/r1').settlements, 5);
  assert.equal(srel(lc, 'mb.r2/r2').settlements, 4);
  assert.equal(srel(lc, 'mb.r1/r1').receiver, R1);
});

test('per-recipient batches: a replayed period for one recipient is flagged, not counted twice', () => {
  const ev = memberSettle('mc', PAYER_A, [['r1', R1]], 'r1:1', 7);
  const first = { ...attributionOf(ev), recordTime: at(7), updateId: 'upd-mc-1' };
  const replay = { ...attributionOf(ev), recordTime: at(8), updateId: 'upd-mc-2' };
  const lc = scanOnly([first, replay]);
  assert.equal(srel(lc, 'mc.r1/r1').settlements, 1);
});

test('lifecycle coverage comes from the ledger-end snapshot, and an uncertain export is incomplete', () => {
  const s = lcStream('cov', PAYER_A, [['r1', R1]]);
  const early = milestoneReport([s], scanFor(s), { coverage: { snapshotReadAt: at(50), lastRecordTime: at(49), toRecordTime: at(50) } });
  assert.equal(early.milestone.lifecycleCoverage.coveredTo, at(50));
  assert.equal(early.milestone.lifecycleCoverage.coversWindow, false);
  assert.equal(mrel(early, 'cov/r1').activeThroughoutWindow.status, 'pending');
  assert.equal(early.milestone.evaluatedStatus, 'incomplete');

  const legacy = milestoneReport([s], scanFor(s), { coverage: { snapshotOffset: undefined, snapshotReadAt: undefined, readThroughOffset: undefined } });
  assert.equal(legacy.milestone.lifecycleCoverage.complete, false);
  assert.deepEqual(legacy.milestone.lifecycleCoverage.incompleteReasons, ['snapshot_unknown']);
  assert.equal(legacy.milestone.evaluatedStatus, 'incomplete');

  const notReached = milestoneReport([s], scanFor(s), { coverage: { readThroughOffset: '700' } });
  assert.deepEqual(notReached.milestone.lifecycleCoverage.incompleteReasons, ['snapshot_not_reached']);
  assert.equal(notReached.milestone.evaluatedStatus, 'incomplete');

  const stopped = milestoneReport([s], scanFor(s), {
    coverage: { complete: false, stoppedReason: 'offset_not_advancing', readThroughOffset: '400', incompleteReasons: ['offset_not_advancing: at offset 400'] },
  });
  assert.deepEqual(stopped.milestone.lifecycleCoverage.incompleteReasons, [
    'export_incomplete:offset_not_advancing', 'snapshot_not_reached', 'export:offset_not_advancing: at offset 400',
  ]);
  assert.ok(stopped.milestone.incompleteReasons.includes('lifecycle_coverage_incomplete'));
  assert.equal(stopped.milestone.evaluatedStatus, 'incomplete');
});

test('an unresolved settlement conflict on a featured relationship blocks a pass and that relationship does not count', () => {
  const clean = lcStream('clean', PAYER_A, [['r1', R1]]);
  const disputed = lcStream('disp', PAYER_B, [['r1', R2]]);
  const rows = scanFor(disputed);
  const rival = { ...rows.find((r) => r.sequence === 7), updateId: 'upd-disp-7-rival', recordTime: at(49.5) };
  const lc = milestoneReport([clean, disputed], [...scanFor(clean), ...rows, rival], { targetApps: 1, targetStreams: 1 });
  const r = mrel(lc, 'disp/r1');
  assert.equal(r.activeThroughoutWindow.status, 'pass');
  assert.equal(r.scheduledSettlementsSucceeded.status, 'pass');
  assert.equal(r.qualifies, false);
  assert.ok(r.reasons.includes('unresolved_settlement_conflict:7'));
  const m = lc.milestone;
  assert.equal(m.qualifyingStreams.count, 1);
  assert.deepEqual(m.verifiedFeaturedApps.apps, ['app-a']);
  assert.equal(m.evaluatedStatus, 'incomplete');
  assert.deepEqual(m.incompleteReasons, ['unresolved_settlement_conflicts']);
  assert.deepEqual(m.unresolvedConflicts.relationships, [{ relationship: 'disp/r1', app: 'app-b', sequences: [7], qualifiesIfResolved: true }]);
  assert.match(m.unresolvedConflicts.policy, /incomplete until reconciled/);

  const ecosystem = lcStream('eco', PAYER_C, [['r1', R3]], {
    extra: [{ type: 'settled', at: at(35.5), updateId: 'x', sequence: 5, settlementId: 'upd-eco-5-again', exhausted: false }],
  });
  const lc2 = milestoneReport([clean, ecosystem], [...scanFor(clean), ...scanFor(ecosystem)], { targetApps: 1, targetStreams: 1 });
  assert.equal(mrel(lc2, 'eco/r1').qualifies, false);
  assert.deepEqual(lc2.milestone.unresolvedConflicts.relationships, []);
  assert.equal(lc2.milestone.evaluatedStatus, 'passed');
});

test('A is clamped to the scheduled start, scheduled end and funding deadline', () => {
  const early = lcStream('early', PAYER_A, [['r1', R1]], { settled: weekly(33, 4) });
  early.startTime = at(33);
  const er = mrel(milestoneReport([early], scanFor(early)), 'early/r1').activeThroughoutWindow;
  assert.equal(er.status, 'fail');
  assert.deepEqual(er.reasons, ['not_active_at_window_start']);
  assert.equal(er.activatedInWindowAt, at(33));

  const deadline = lcStream('dl', PAYER_A, [['r1', R1]]);
  deadline.events.find((e) => e.type === 'funded').settlementDeadline = at(50);
  const dr = mrel(milestoneReport([deadline], scanFor(deadline)), 'dl/r1').activeThroughoutWindow;
  assert.deepEqual(dr.reasons, ['funding_deadline_in_window']);
  assert.equal(dr.interval.closedAt, at(50));
  assert.equal(dr.interval.fundingDeadline, at(50));

  const ended = lcStream('end', PAYER_A, [['r1', R1]], { settled: weekly(0, 7) });
  ended.endTime = at(55);
  assert.deepEqual(mrel(milestoneReport([ended], scanFor(ended)), 'end/r1').activeThroughoutWindow.reasons, ['scheduled_end_in_window']);

  const authorizedEarly = lcStream('ae', PAYER_A, [['r1', R1]], { start: 20, activated: 10, settled: weekly(20, 6) });
  authorizedEarly.events.find((e) => e.type === 'funded').at = at(9);
  authorizedEarly.events.sort((x, y) => Date.parse(x.at) - Date.parse(y.at));
  const ar = mrel(milestoneReport([authorizedEarly], scanFor(authorizedEarly)), 'ae/r1').activeThroughoutWindow;
  assert.equal(ar.status, 'pass');
  assert.equal(ar.interval.activatedAt, at(20));
  assert.equal(ar.interval.activationRecordedAt, at(10));

  const noDeadline = lcStream('nd', PAYER_A, [['r1', R1]]);
  delete noDeadline.events.find((e) => e.type === 'funded').settlementDeadline;
  assert.deepEqual(mrel(milestoneReport([noDeadline], scanFor(noDeadline)), 'nd/r1').activeThroughoutWindow.reasons, ['funding_deadline_unknown']);

  const noSchedule = lcStream('ns2', PAYER_A, [['r1', R1]]);
  delete noSchedule.endTime;
  const nr = mrel(milestoneReport([noSchedule], scanFor(noSchedule)), 'ns2/r1');
  assert.deepEqual(nr.activeThroughoutWindow.reasons, ['invalid_schedule']);
  assert.equal(nr.qualifies, false);
});

const USDCX_ADMIN = 'usdc-registrar::1220usdc';
const CC_ADMIN = 'registry-admin::1220abcd';
const OPERATOR = 'operator::1220f00d';
const ASSETS = [{ label: 'CC', id: 'Amulet', admin: CC_ADMIN }, { label: 'USDCx', id: 'USDCx', admin: USDCX_ADMIN }];
const delivered = (stream, ok = () => true) => ({
  ...stream,
  events: stream.events.map((e) => (e.type === 'settled'
    ? { ...e, delivery: { verified: ok(e.sequence), reasons: [], legs: Object.fromEntries(stream.legs.map((l) => [l.legId, { ok: ok(e.sequence) }])) } }
    : e)),
});
const usdcxStream = (id, payer, receiver, ok) => delivered({
  ...lcStream(id, payer, [['r1', receiver]]),
  instrument: { admin: USDCX_ADMIN, id: 'USDCx' },
}, ok);
const verdictsFor = (stream, change = () => ({})) => stream.events
  .filter((e) => e.type === 'settled')
  .map((e) => ({
    updateId: e.settlementId, recordTime: e.at, accepted: true,
    submittingParties: [OPERATOR],
    informees: [OPERATOR, stream.payer, ...stream.legs.map((l) => l.receiver), USDCX_ADMIN],
    appActivityParties: ['app-provider::1220aaaa'],
    publicContents: false,
    ...change(e.sequence),
  }));

test('a private-token stream qualifies on public approval records plus ledger delivery', () => {
  const s = usdcxStream('usd', PAYER_A, R1);
  const lc = milestoneReport([s], [], { verdicts: verdictsFor(s), assets: ASSETS });
  const r = mrel(lc, 'usd/r1');
  assert.equal(r.scheduledSettlementsSucceeded.status, 'pass');
  assert.deepEqual(r.scheduledSettlementsSucceeded.byCorroboration, { publicContents: 0, publicVerdict: 4 });
  const first = r.scheduledSettlementsSucceeded.paymentTimes[0];
  assert.equal(first.corroboration, 'public_verdict');
  assert.equal(first.paidAtSource, 'public_verdict');
  assert.equal(first.ledgerDelivery, 'verified');
  assert.deepEqual(r.asset, { id: 'USDCx', admin: USDCX_ADMIN, label: 'USDCx', recognized: true });
  assert.equal(r.activatedAt, at(0));
  assert.equal(r.qualifies, true);
  assert.deepEqual(lc.milestone.qualifyingStreamsByAsset, { USDCx: 1 });
  assert.deepEqual(lc.milestone.settlementCorroboration, { publicContents: 0, publicVerdict: 4 });
});

test('an approval record alone does not count: delivery must be verified on the ledger', () => {
  const unchecked = { ...lcStream('nochk', PAYER_A, [['r1', R1]]), instrument: { admin: USDCX_ADMIN, id: 'USDCx' } };
  const failed = usdcxStream('fail', PAYER_A, R1, (k) => k !== 7);
  const lc = milestoneReport([unchecked, failed], [], { verdicts: [...verdictsFor(unchecked), ...verdictsFor(failed)], assets: ASSETS });
  assert.deepEqual(mrel(lc, 'nochk/r1').scheduledSettlementsSucceeded.undeliveredSequences, [5, 6, 7, 8]);
  assert.deepEqual(mrel(lc, 'fail/r1').scheduledSettlementsSucceeded.reasons, ['delivery_not_verified:7']);
  assert.equal(lc.milestone.qualifyingStreams.count, 0);
  const cc = delivered(lcStream('cc', PAYER_A, [['r1', R1]]), (k) => k !== 6);
  const ccReport = milestoneReport([cc], scanFor(cc), { assets: ASSETS });
  assert.deepEqual(mrel(ccReport, 'cc/r1').scheduledSettlementsSucceeded.reasons, ['delivery_not_verified:6']);
});

test('an approval record does not corroborate a payment it cannot be tied to', () => {
  const cases = {
    rejected: () => ({ accepted: false }),
    otherSubmitter: () => ({ submittingParties: ['someone-else::1220beef'] }),
    noReceiver: () => ({ informees: [OPERATOR, PAYER_A, USDCX_ADMIN] }),
    noRegistrar: () => ({ informees: [OPERATOR, PAYER_A, R1] }),
  };
  for (const [name, change] of Object.entries(cases)) {
    const s = usdcxStream(name, PAYER_A, R1);
    const lc = milestoneReport([s], [], { verdicts: verdictsFor(s, (k) => (k === 6 ? change() : {})), assets: ASSETS });
    assert.deepEqual(mrel(lc, `${name}/r1`).scheduledSettlementsSucceeded.uncorroboratedSequences, [6], name);
    assert.equal(mrel(lc, `${name}/r1`).qualifies, false, name);
  }
});

test('a stream whose asset issuer is not the configured one never qualifies', () => {
  const s = delivered({ ...lcStream('fake', PAYER_A, [['r1', R1]]), instrument: { admin: 'impostor::1220dead', id: 'USDCx' } });
  const verdicts = verdictsFor(s).map((v) => ({ ...v, informees: [...v.informees, 'impostor::1220dead'] }));
  const lc = milestoneReport([s], [], { verdicts, assets: ASSETS });
  const r = mrel(lc, 'fake/r1');
  assert.equal(r.asset.recognized, false);
  assert.equal(r.qualifies, false);
  assert.equal(r.reasons[0], 'unrecognized_asset');
});

test('anything short of a real MainNet run is a dry run and never reports the milestone as passed', () => {
  const s = usdcxStream('usd', PAYER_A, R1);
  const lc = milestoneReport([s], [], { verdicts: verdictsFor(s), assets: ASSETS, network: 'mainnet' });
  assert.equal(lc.milestone.evaluatedStatus, 'passed');
  assert.equal(lc.milestone.status, 'dry_run');
  assert.deepEqual(lc.milestone.dryRun.reasons, ['targets_below_milestone']);
  const window = { startMs: T0, endMs: T0 + 4 * 60_000 };
  assert.deepEqual(dryRunReasons({
    window, targetApps: 1, targetStreams: 1, testApps: new Set(['selftest']), lifecycle: {}, network: 'not_mainnet',
  }), ['window_shorter_than_30_days', 'targets_below_milestone', 'test_integrators', 'assets_not_configured', 'not_mainnet']);
  assert.deepEqual(dryRunReasons({ window: { startMs: T0, endMs: T0 + 30 * DAY }, targetApps: 5, targetStreams: 50, assets: ASSETS, lifecycle: {}, network: 'mainnet' }), []);
  assert.equal(networkOf('https://scan.sv-1.global.canton.network.sync.global'), 'mainnet');
  assert.equal(networkOf('https://scan.sv-1.test.global.canton.network.sync.global'), 'not_mainnet');
  assert.equal(networkOf('http://localhost:5012'), 'unknown');
});

test('a full-size MainNet report with five featured apps and fifty streams passes', () => {
  const apps = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`app-${i}`, { name: `App ${i}`, parties: [`payer-${i}::1220${i}${i}`], featuredApp: true }]));
  const streams = [];
  for (let i = 0; i < 5; i += 1) {
    for (let j = 0; j < 10; j += 1) {
      const id = `s${i}-${j}`;
      const receiver = `receiver-${i}-${j}::1220${i}${j}`;
      streams.push(j % 2 ? usdcxStream(id, `payer-${i}::1220${i}${i}`, receiver) : delivered(lcStream(id, `payer-${i}::1220${i}${i}`, [['r1', receiver]])));
    }
  }
  const scan = streams.filter((s) => s.instrument.id === 'Amulet').flatMap((s) => scanFor(s));
  const verdicts = streams.filter((s) => s.instrument.id === 'USDCx').flatMap((s) => verdictsFor(s));
  const lc = buildLifecycleReport(scan, {
    registry: registryFrom({ apps }), featuredApps: featuredAppsFrom({ apps }), appNames: apps, registryApps: new Set(Object.keys(apps)),
    lifecycle: lifecycleDoc(streams), windowStart: at(30), since: at(0), until: at(70), collection: COMPLETE,
    verdicts, assets: ASSETS, network: 'mainnet', testApps: new Set(),
  });
  assert.equal(lc.milestone.dryRun, null);
  assert.equal(lc.milestone.status, 'passed');
  assert.deepEqual(lc.milestone.qualifyingStreams, { count: 50, target: 50, met: true });
  assert.deepEqual(lc.milestone.qualifyingStreamsByAsset, { CC: 25, USDCx: 25 });
});

test('approval records are read from Scan events and only looked up for payments without public contents', () => {
  const v = verdictFromEvent({
    update: null,
    verdict: {
      update_id: 'u1', record_time: at(1), verdict_result: 'VERDICT_RESULT_ACCEPTED', submitting_parties: [OPERATOR],
      transaction_views: { views: [{ informees: [PAYER_A, R1] }, { informees: [R1, USDCX_ADMIN] }] },
    },
    app_activity_records: { records: [{ party: 'app-provider::1220aaaa', weight: 1 }] },
  });
  assert.deepEqual(v, {
    updateId: 'u1', recordTime: at(1), accepted: true, submittingParties: [OPERATOR],
    informees: [PAYER_A, R1, USDCX_ADMIN], appActivityParties: ['app-provider::1220aaaa'], publicContents: false,
  });
  assert.equal(verdictFromEvent({ update: null }), null);
  const cc = lcStream('cc', PAYER_A, [['r1', R1]]);
  const usd = usdcxStream('usd', PAYER_A, R1);
  const needed = settlementIdsNeedingVerdicts(lifecycleDoc([cc, usd]), scanFor(cc));
  assert.equal(needed.length, 9);
  assert.ok(needed.every((id) => id.startsWith('upd-usd-')));
});

test('the public evidence leaves out wallets and amounts and links payments only for apps that agreed', () => {
  const cc = delivered(lcStream('cc111111', PAYER_A, [['r1', R1]]));
  const usd = usdcxStream('usd22222', PAYER_B, R2);
  const late = usdcxStream('late3333', PAYER_A, R3);
  const lateStart = { ...late, events: late.events.map((e) => (e.type === 'activated' ? { ...e, at: at(33) } : e)) };
  const names = {
    ...appNames,
    'app-a': { ...appNames['app-a'], publicEvidence: true },
    'app-b': { ...appNames['app-b'], name: 'B <script>' },
  };
  const lc = milestoneReport([cc, usd, lateStart], scanFor(cc), {
    verdicts: [...verdictsFor(usd), ...verdictsFor(lateStart)], assets: ASSETS,
  });
  const report = { generatedAt: at(70), ...lc };
  const data = publicEvidence(report, { appNames: names });
  assert.deepEqual(data.streams.map((s) => [s.stream, s.transactionReferences]), [['cc111111', 'public'], ['usd22222', 'withheld']]);
  assert.equal(data.streams[0].payments[0].link, 'https://ccview.io/updates/upd-cc111111-5');
  assert.equal(data.streams[1].payments[0].transaction, null);
  assert.equal(data.transactionReferencesWithheld, 1);
  assert.deepEqual(data.excluded.map((e) => [e.stream, e.category]), [['late3333', 'insufficient_duration']]);
  assert.deepEqual(data.dryRun, ['targets_below_milestone']);
  const html = renderEvidencePage(report, { appNames: names });
  const json = JSON.stringify(data);
  for (const text of [html, json]) {
    for (const party of [PAYER_A, PAYER_B, R1, R2, R3, OPERATOR, USDCX_ADMIN]) assert.equal(text.includes(party), false, party);
    assert.equal(text.includes('upd-usd22222'), false);
    assert.doesNotMatch(text, /grossAmount|amountPerPeriod/);
  }
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /Dry run — this is not M4 evidence/);
  assert.match(html, /B &lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /download="m4-evidence\.json"/);
  for (const heading of ['Overall adoption', 'By asset', 'By featured app', 'Qualifying streams', 'How this is verified', 'Excluded streams']) {
    assert.match(html, new RegExp(heading));
  }
  assert.equal(cadenceLabel(604800), 'Every week');
  assert.equal(cadenceLabel(86400), 'Daily');
  assert.equal(windowLength(30), '30-day');
  assert.equal(windowLength(0.0027778), '4-minute');
});
