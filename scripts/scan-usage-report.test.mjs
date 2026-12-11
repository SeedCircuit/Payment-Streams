import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  attributionOf,
  buildLifecycleReport,
  evaluateEvidence,
  formatLifecycleTable,
  registryFrom,
} from './scan-usage-report.mjs';

const DAY = 86_400_000;
const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const at = (d) => new Date(T0 + d * DAY).toISOString();

const PAYER_A = 'payer-a::1220aaaa';
const PAYER_B = 'payer-b::1220bbbb';
const AFFILIATE = 'affiliate-x::1220cccc';
const R1 = 'receiver-1::1220dddd';
const R2 = 'receiver-2::1220eeee';
const R3 = 'receiver-3::1220ffff';

const appNames = {
  'app-a': { name: 'App A', parties: [PAYER_A] },
  'app-b': { name: 'App B', parties: [PAYER_B] },
};
const registry = registryFrom({ apps: appNames });
const registryApps = new Set(['app-a', 'app-b']);

function batch(streamId, payer, legs, settledDays, { activatedDay = 0, integrator } = {}) {
  return settledDays.map((d, i) => ({
    ref: `${streamId}:cycle-${i + 1}`,
    appMeta: 'streams-operator',
    integratorMeta: integrator,
    sender: payer,
    receiver: legs[0][1],
    receivers: [...new Set(legs.map(([, r]) => r))],
    amount: legs.length,
    streamId,
    legs: legs.map(([legId, receiver]) => ({ legId, sender: payer, receiver, amount: 1 })),
    relationships: legs.map(([legId]) => `${streamId}/${legId}`),
    period: String(i + 1),
    ...(activatedDay === null ? {} : { activatedAt: at(activatedDay) }),
    settledAt: at(d),
    recordTime: at(d),
    updateId: `upd-${streamId}-${i + 1}`,
  }));
}

function direct(streamId, payer, receiver, settledDays) {
  return settledDays.map((d, i) => ({
    ref: `${streamId}:cycle-${i + 1}`,
    sender: payer, receiver, amount: 1,
    recordTime: at(d), updateId: `upd-${streamId}-${i + 1}`,
  }));
}

const report = (evidence, opts = {}) =>
  buildLifecycleReport(evaluateEvidence(evidence, { registry, excludeParties: opts.excludeParties }), {
    registry, registryApps, appNames, asOf: at(400), ...opts,
  });
const rel = (lc, id) => lc.relationships.find((r) => r.relationship === id);

test('4 weekly payments from day 0 end on day 28 and do not qualify; 5 do', () => {
  const lc = report([
    ...batch('s4', PAYER_A, [['r1', R1]], [7, 14, 21, 28]),
    ...batch('s5', PAYER_A, [['r1', R1]], [7, 14, 21, 28, 35]),
  ]);
  const four = rel(lc, 's4/r1');
  const five = rel(lc, 's5/r1');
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

test('activation is inferred as first settlement minus one period when not stamped', () => {
  const lc = report(batch('s5', PAYER_A, [['r1', R1]], [7, 14, 21, 28, 35], { activatedDay: null }));
  const r = rel(lc, 's5/r1');
  assert.equal(r.activatedAtSource, 'inferred');
  assert.equal(r.activatedAt, at(0));
  assert.equal(r.qualifies, true);
});

test('a missed period (gap) disqualifies even when long enough', () => {
  const evidence = batch('sg', PAYER_A, [['r1', R1]], [7, 14, 21, 35, 42, 49]);
  evidence.forEach((e, i) => { e.period = String([1, 2, 3, 5, 6, 7][i]); });
  const lc = report(evidence);
  const r = rel(lc, 'sg/r1');
  assert.equal(r.activeDays, 49);
  assert.equal(r.maxGapDays, 14);
  assert.equal(r.qualifies, false);
  assert.deepEqual(r.reasons, ['gap']);
  assert.equal(r.expectedPeriods, 7);
  assert.equal(r.settlementSuccessPct, 85.7);
});

test('a back-dated activation stamp cannot stretch the active period', () => {
  const lc = report(batch('sb', PAYER_A, [['r1', R1]], [53, 60], { activatedDay: 0 }));
  const r = rel(lc, 'sb/r1');
  assert.equal(r.activeDays, 14);
  assert.equal(r.qualifies, false);
  assert.ok(r.reasons.includes('too_short'));
});

test('authorizing well before the start does not count as a gap', () => {
  const lc = report(batch('se', PAYER_A, [['r1', R1]], [17, 24, 31, 38, 45], { activatedDay: 0 }));
  const r = rel(lc, 'se/r1');
  assert.equal(r.activeDays, 35);
  assert.equal(r.qualifies, true);
});

test('a single settlement never qualifies', () => {
  const lc = report(batch('s1', PAYER_A, [['r1', R1], ['r2', R2]], [40], { activatedDay: 0 }));
  assert.equal(rel(lc, 's1/r1').qualifies, false);
  assert.ok(rel(lc, 's1/r1').reasons.includes('insufficient_settlements'));
});

test('affiliate receiver leg is excluded while the other leg of the batch stays', () => {
  const evidence = batch('sx', PAYER_A, [['r1', R1], ['r2', AFFILIATE]], [7, 14, 21, 28, 35]);
  const excludeParties = new Set([AFFILIATE]);
  const evaluated = evaluateEvidence(evidence, { registry, excludeParties });
  assert.ok(evaluated.every((e) => !e.excluded));
  assert.deepEqual(evaluated[0].excludedLegs.map((l) => l.relationship), ['sx/r2']);
  const lc = report(evidence, { excludeParties });
  assert.deepEqual(lc.relationships.map((r) => r.relationship), ['sx/r1']);
  assert.equal(rel(lc, 'sx/r1').qualifies, true);
  assert.equal(lc.excludedRelationships.length, 1);
  assert.equal(lc.excludedRelationships[0].exclusionReason, 'affiliate_receiver');
  assert.equal(lc.milestone.excludedRelationships.byReason.affiliate_receiver, 1);
});

test('affiliate payer excludes all of its legs and the settlement', () => {
  const evidence = batch('sp', AFFILIATE, [['r1', R1], ['r2', R2]], [7, 14, 21, 28, 35]);
  const excludeParties = new Set([AFFILIATE]);
  const evaluated = evaluateEvidence(evidence, { registry, excludeParties });
  assert.ok(evaluated.every((e) => e.excluded));
  const lc = report(evidence, { excludeParties });
  assert.equal(lc.relationships.length, 0);
  assert.deepEqual(lc.excludedRelationships.map((r) => r.exclusionReason), ['affiliate_payer', 'affiliate_payer']);
  assert.equal(lc.milestone.excludedRelationships.total, 2);
});

test('self payment and affiliate pairs on direct streams are excluded per leg', () => {
  const excludeParties = new Set([AFFILIATE]);
  const lc = report([
    ...direct('d-self', PAYER_A, PAYER_A, [7, 14, 21, 28, 35]),
    ...direct('d-aff', PAYER_A, AFFILIATE, [7, 14, 21, 28, 35]),
    ...direct('d-ok', PAYER_A, R1, [7, 14, 21, 28, 35]),
  ], { excludeParties });
  assert.deepEqual(lc.relationships.map((r) => [r.relationship, r.kind, r.qualifies]), [['d-ok', 'direct', true]]);
  const reasons = Object.fromEntries(lc.excludedRelationships.map((r) => [r.relationship, r.exclusionReason]));
  assert.deepEqual(reasons, { 'd-self': 'self_payment', 'd-aff': 'affiliate_receiver' });
});

test('observation window: only relationships active across the window qualify', () => {
  const opts = { windowStart: at(30), windowEnd: at(60) };
  const lc = report([
    ...batch('w-full', PAYER_A, [['r1', R1]], [7, 14, 21, 28, 35, 42, 49, 56, 63]),
    ...batch('w-late', PAYER_A, [['r1', R1]], [47, 54, 61, 68], { activatedDay: 40 }),
    ...batch('w-early', PAYER_A, [['r1', R1]], [7, 14, 21, 28, 35, 42]),
    ...batch('w-gap', PAYER_A, [['r1', R1]], [7, 14, 21, 28, 35, 56, 63]),
  ], opts);
  assert.equal(lc.milestone.mode, 'window');
  assert.equal(rel(lc, 'w-full/r1').qualifies, true);
  assert.deepEqual(rel(lc, 'w-late/r1').reasons, ['outside_window']);
  assert.deepEqual(rel(lc, 'w-early/r1').reasons, ['outside_window']);
  assert.ok(rel(lc, 'w-gap/r1').reasons.includes('gap'));
  assert.deepEqual(lc.milestone.observationDays, { elapsed: 30, required: 30, complete: true });
});

test('observation window still running is reported incomplete', () => {
  const lc = report(batch('w', PAYER_A, [['r1', R1]], [7, 14, 21]), {
    windowStart: at(0), windowEnd: at(30), asOf: at(21),
  });
  assert.deepEqual(lc.milestone.observationDays, { elapsed: 21, required: 30, complete: false });
  assert.equal(lc.milestone.qualifyingRecipientStreams.met, false);
});

test('per-app summary counts, attribution and milestone block', () => {
  const lc = report([
    ...batch('a1', PAYER_A, [['r1', R1], ['r2', R2]], [7, 14, 21, 28, 35], { integrator: 'app-a' }),
    ...batch('a2', PAYER_A, [['r1', R3]], [7, 14, 21, 28]),
    ...batch('b1', PAYER_B, [['r1', R1]], [7, 14, 21, 28, 35, 42], { integrator: 'app-a' }),
    ...batch('u1', 'payer-u::1220abab', [['r1', R1]], [7, 14, 21, 28, 35], { integrator: 'app-u' }),
  ], { targetApps: 2, targetStreams: 3 });
  const byApp = Object.fromEntries(lc.perApp.map((a) => [a.app, a]));
  assert.equal(byApp['app-a'].relationships, 3);
  assert.equal(byApp['app-a'].qualifyingRelationships, 2);
  assert.equal(byApp['app-a'].maxActiveDays, 35);
  assert.equal(byApp['app-a'].medianActiveDays, 35);
  assert.equal(byApp['app-a'].settlementSuccessPct, 100);
  assert.deepEqual(byApp['app-a'].nonQualifying.map((n) => [n.relationship, n.reason]), [['a2/r1', 'too_short']]);
  assert.equal(byApp['app-b'].qualifyingRelationships, 1);
  assert.equal(byApp['app-b'].maxActiveDays, 42);
  assert.equal(rel(lc, 'b1/r1').app, 'app-b');
  assert.equal(rel(lc, 'b1/r1').tagMismatch, true);
  assert.equal(byApp['app-u'].verified, false);
  assert.equal(rel(lc, 'u1/r1').attributedBy, 'tag');

  const m = lc.milestone;
  assert.deepEqual(m.verifiedFeaturedApps.apps.sort(), ['app-a', 'app-b']);
  assert.equal(m.verifiedFeaturedApps.count, 2);
  assert.equal(m.verifiedFeaturedApps.met, true);
  assert.deepEqual(m.verifiedFeaturedApps.unverifiedAppsWithQualifyingStream, ['app-u']);
  assert.equal(m.qualifyingRecipientStreams.count, 4);
  assert.equal(m.qualifyingRecipientStreams.verified, 3);
  assert.equal(m.qualifyingRecipientStreams.met, true);
  assert.equal(m.settlementSuccessPct, 100);

  const table = formatLifecycleTable(lc);
  assert.match(table, /App\s+\| Qualifying streams \| Total relationships \| Days active \(max\)/);
  assert.match(table, /App A\s+\| 2\s+\| 3\s+\| 35/);
});

test('attributionOf extracts per-leg detail from a SettleBatch exercise', () => {
  const found = attributionOf({
    choice: 'SettlementFactory_SettleBatch',
    choice_argument: {
      extraArgs: { meta: { values: {
        'cantonstreams.dev/ref': 'sid-1:cycle-3',
        'cantonstreams.dev/stream-id': 'sid-1',
        'cantonstreams.dev/period': '3',
        'cantonstreams.dev/legs': 'r1,r2',
        'cantonstreams.dev/app': 'streams-operator',
        'cantonstreams.dev/integrator': 'app-a',
        'cantonstreams.dev/settled-at': at(21),
      } } },
      transferLegs: [
        { transferLegId: { text: 'r1' }, sender: { owner: PAYER_A }, receiver: { owner: R1 }, amount: '1.5' },
        { transferLegId: 'r2', sender: { owner: PAYER_A }, receiver: { owner: AFFILIATE }, amount: '2.5' },
      ],
    },
  });
  assert.deepEqual(found.relationships, ['sid-1/r1', 'sid-1/r2']);
  assert.deepEqual(found.legs.map((l) => [l.legId, l.receiver, l.amount]), [['r1', R1, 1.5], ['r2', AFFILIATE, 2.5]]);
  assert.equal(found.integratorMeta, 'app-a');
  assert.equal(found.amount, 4);
});
