import assert from 'node:assert/strict';
import { test } from 'node:test';
import { alertsToSend, evaluateHealth, nextAlertState, trafficRemaining } from './distribution-health.mjs';

const NOW = new Date('2026-12-11T12:00:00Z');
const options = { heartbeatMaxAgeSeconds: 180, overdueGraceSeconds: 900, deadlineWarningSeconds: 86_400 };
const fresh = { at: '2026-12-11T11:59:30Z', problems: [] };

function record(overrides = {}) {
  return {
    streamId: 's1',
    status: 'DistributionActive',
    startTime: '2026-12-11T10:00:00Z',
    endTime: '2026-12-11T14:00:00Z',
    periodSeconds: 3600,
    settlementCount: 1,
    totalFunded: '4',
    totalGrossSettled: '1',
    legs: [{ receiver: { owner: 'a::1220aa' } }, { receiver: { owner: 'b::1220bb' } }],
    recipientAuthorizations: [],
    ...overrides,
  };
}

const checks = (alerts) => alerts.map((alert) => alert.check);

test('a healthy operator and an on-time batch raise nothing', () => {
  assert.deepEqual(evaluateHealth({ records: [record({ settlementCount: 2 })], heartbeat: fresh, now: NOW, options }), []);
});

test('a stale or missing heartbeat is an alert', () => {
  assert.deepEqual(checks(evaluateHealth({ records: [], heartbeat: undefined, now: NOW, options })), ['operator_heartbeat']);
  const stale = { at: '2026-12-11T11:40:00Z', problems: [] };
  assert.deepEqual(checks(evaluateHealth({ records: [], heartbeat: stale, now: NOW, options })), ['operator_heartbeat']);
});

test('operator problems are surfaced per batch', () => {
  const heartbeat = { ...fresh, problems: [{ streamId: 's9', problem: 'reconcile_blocked' }] };
  const [alert] = evaluateHealth({ records: [], heartbeat, now: NOW, options });
  assert.equal(alert.check, 'operator_problem');
  assert.equal(alert.streamId, 's9');
});

test('an overdue funded period is an alert; a finished schedule is not', () => {
  assert.deepEqual(checks(evaluateHealth({ records: [record({ settlementCount: 0 })], heartbeat: fresh, now: NOW, options })), [
    'settlement_overdue',
  ]);
  const done = record({ settlementCount: 4, status: 'AwaitingFunding', totalGrossSettled: '4' });
  assert.deepEqual(evaluateHealth({ records: [done], heartbeat: fresh, now: NOW, options }), []);
});

test('a batch that ran out of funds mid-schedule is an alert', () => {
  const dry = record({ status: 'AwaitingFunding', startTime: '2026-12-11T09:00:00Z', settlementCount: 1, totalGrossSettled: '4' });
  assert.deepEqual(checks(evaluateHealth({ records: [dry], heartbeat: fresh, now: NOW, options })), ['funding_exhausted']);
});

test('pending recipients near the reservation deadline are an alert', () => {
  const waiting = record({
    status: 'AwaitingRecipients',
    settlementCount: 0,
    startTime: '2026-12-11T11:30:00Z',
    currentSettlementDeadline: '2026-12-11T18:00:00Z',
    recipientAuthorizations: [{ receiver: { owner: 'a::1220aa' } }],
  });
  const [alert] = evaluateHealth({ records: [waiting], heartbeat: fresh, now: NOW, options });
  assert.equal(alert.check, 'recipients_pending');
  assert.match(alert.detail, /^1 recipient/);
});

test('low traffic is an alert', () => {
  const alerts = evaluateHealth({
    records: [],
    heartbeat: fresh,
    now: NOW,
    options: { ...options, trafficMinBytes: 500_000, traffic: { remaining: 120_000 } },
  });
  assert.deepEqual(checks(alerts), ['traffic']);
  assert.equal(trafficRemaining({ traffic_status: { actual: { total_limit: 900, total_consumed: 400 } } }), 500);
});

test('alerts are sent on change, repeated hourly, and a recovery is announced once', () => {
  const alerts = [{ check: 'traffic' }];
  const first = alertsToSend(alerts, undefined, NOW, 3600);
  assert.equal(first.send, true);
  const again = alertsToSend(alerts, { fingerprint: first.fingerprint, sentAt: NOW.toISOString() }, new Date(NOW.getTime() + 600_000), 3600);
  assert.equal(again.send, false);
  const later = alertsToSend(alerts, { fingerprint: first.fingerprint, sentAt: NOW.toISOString() }, new Date(NOW.getTime() + 3_600_000), 3600);
  assert.equal(later.send, true);
  assert.equal(alertsToSend([], { fingerprint: first.fingerprint, sentAt: NOW.toISOString() }, NOW, 3600).send, true);
  assert.equal(alertsToSend([], { fingerprint: '', sentAt: NOW.toISOString() }, NOW, 3600).send, false);
});

test('a failed webhook delivery is retried on the next run', () => {
  const alerts = [{ check: 'operator_heartbeat' }];
  const first = alertsToSend(alerts, undefined, NOW, 3600);
  const failed = nextAlertState(undefined, { ...first, delivered: false, now: NOW });
  assert.equal(failed.sentAt, undefined);
  assert.equal(failed.failedAttempts, 1);
  const later = new Date(NOW.getTime() + 300_000);
  const retry = alertsToSend(alerts, failed, later, 3600);
  assert.equal(retry.send, true);
  const sent = nextAlertState(failed, { ...retry, delivered: true, now: later });
  assert.equal(sent.sentAt, later.toISOString());
  assert.equal(sent.failedAttempts, undefined);
  assert.equal(alertsToSend(alerts, sent, new Date(later.getTime() + 60_000), 3600).send, false);
});

test('an open reconciliation incident is an alert until it is resolved', () => {
  const alerts = evaluateHealth({
    records: [],
    heartbeat: fresh,
    now: NOW,
    options,
    incidents: [{ id: 'b1:u1:unrecordable_payment', batchId: 'b1', kind: 'unrecordable_payment', updateId: 'u1', streamIds: ['b1.r1'], openedAt: '2026-01-01T00:00:00.000Z' }],
  });
  assert.deepEqual(alerts.map((alert) => [alert.check, alert.streamId]), [['reconciliation_incident', 'b1']]);
});
