#!/usr/bin/env node

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const env = (key, fallback = '') => String(process.env[key] ?? fallback).trim();
const seconds = (key, fallback) => {
  const value = Number(env(key, String(fallback)));
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

const ACTIVE = 'DistributionActive';
const PAUSED = 'DistributionPaused';
const AWAITING_RECIPIENTS = 'AwaitingRecipients';
const AWAITING_FUNDING = 'AwaitingFunding';

function scheduledPeriods(record) {
  if (!record.endTime) return undefined;
  return Math.floor((Date.parse(record.endTime) - Date.parse(record.startTime)) / (Number(record.periodSeconds) * 1000));
}

function nextDueMs(record) {
  return Date.parse(record.startTime) + (Number(record.settlementCount) + 1) * Number(record.periodSeconds) * 1000;
}

function hasRunway(record) {
  return Number(record.totalFunded ?? 0) > Number(record.totalGrossSettled ?? 0);
}

export function evaluateHealth({ records, heartbeat, now, options, incidents = [] }) {
  const alerts = [];
  for (const incident of incidents) {
    alerts.push({
      check: 'reconciliation_incident',
      streamId: incident.batchId,
      detail: `${incident.kind} in ${incident.updateId} (${(incident.streamIds ?? []).join(', ')}) open since ${incident.openedAt}`,
    });
  }
  const nowMs = now.getTime();
  if (!heartbeat) {
    alerts.push({ check: 'operator_heartbeat', detail: 'no heartbeat has been written' });
  } else {
    const ageSeconds = Math.round((nowMs - Date.parse(heartbeat.at)) / 1000);
    if (!(ageSeconds <= options.heartbeatMaxAgeSeconds)) {
      alerts.push({ check: 'operator_heartbeat', detail: `last operator pass ${ageSeconds}s ago` });
    }
    if (heartbeat.failed) alerts.push({ check: 'operator_pass_failed', detail: heartbeat.failed });
    for (const problem of heartbeat.problems ?? []) {
      alerts.push({ check: 'operator_problem', streamId: problem.streamId, detail: problem.problem });
    }
  }
  for (const record of records) {
    const scheduled = scheduledPeriods(record);
    const finished = scheduled !== undefined && Number(record.settlementCount) >= scheduled;
    if (finished) continue;
    const due = nextDueMs(record);
    const lateSeconds = Math.round((nowMs - due) / 1000);
    if (record.status === ACTIVE && hasRunway(record) && lateSeconds > options.overdueGraceSeconds) {
      alerts.push({
        check: 'settlement_overdue',
        streamId: record.streamId,
        detail: `period ${Number(record.settlementCount) + 1} is ${lateSeconds}s overdue`,
      });
    }
    if (record.status === AWAITING_FUNDING && Number(record.settlementCount) > 0 && lateSeconds > 0) {
      alerts.push({
        check: 'funding_exhausted',
        streamId: record.streamId,
        detail: `period ${Number(record.settlementCount) + 1} is due but no funds are reserved`,
      });
    }
    if (record.status === PAUSED) {
      alerts.push({ check: 'paused', streamId: record.streamId, detail: 'batch stream is paused' });
    }
    if (record.status === AWAITING_RECIPIENTS && record.currentSettlementDeadline) {
      const left = Math.round((Date.parse(record.currentSettlementDeadline) - nowMs) / 1000);
      if (left < options.deadlineWarningSeconds) {
        const pending = new Set(record.legs.map((leg) => leg.receiver.owner)).size - record.recipientAuthorizations.length;
        alerts.push({
          check: 'recipients_pending',
          streamId: record.streamId,
          detail: `${pending} recipient(s) not authorized; reservation ends in ${Math.max(left, 0)}s`,
        });
      }
    }
  }
  if (options.traffic && options.trafficMinBytes) {
    const { remaining } = options.traffic;
    if (remaining === undefined) {
      alerts.push({ check: 'traffic', detail: 'traffic balance could not be read' });
    } else if (remaining < options.trafficMinBytes) {
      alerts.push({ check: 'traffic', detail: `${remaining} bytes of traffic left (minimum ${options.trafficMinBytes})` });
    }
  }
  return alerts;
}

export function trafficRemaining(body) {
  const actual = body?.traffic_status?.actual ?? body?.actual;
  const limit = Number(actual?.total_limit);
  const consumed = Number(actual?.total_consumed);
  return Number.isFinite(limit) && Number.isFinite(consumed) ? limit - consumed : undefined;
}

export function alertsToSend(alerts, previous, now, repeatSeconds) {
  const fingerprint = alerts.map((alert) => `${alert.check}|${alert.streamId ?? ''}`).sort().join('\n');
  const changed = fingerprint !== (previous?.fingerprint ?? '');
  const stale = !previous?.sentAt || now.getTime() - Date.parse(previous.sentAt) >= repeatSeconds * 1000;
  return { fingerprint, send: alerts.length > 0 ? changed || stale : changed && Boolean(previous?.fingerprint) };
}

export function nextAlertState(previous, { fingerprint, send, delivered, now }) {
  if (send && !delivered) {
    return {
      fingerprint: previous?.fingerprint ?? '',
      sentAt: previous?.sentAt,
      pending: fingerprint,
      failedAttempts: (previous?.failedAttempts ?? 0) + 1,
      checkedAt: now.toISOString(),
    };
  }
  return {
    fingerprint,
    sentAt: send ? now.toISOString() : previous?.sentAt,
    checkedAt: now.toISOString(),
  };
}

function readJson(file) {
  return file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
}

function writeJson(file, value) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, file);
}

async function main() {
  const proxy = env('PROXY_URL', 'http://127.0.0.1:4000').replace(/\/+$/, '');
  const token = env('OPERATOR_TOKEN');
  const heartbeatFile = env('HEARTBEAT_FILE');
  if (!token || !heartbeatFile) {
    console.error('error: OPERATOR_TOKEN and HEARTBEAT_FILE are required');
    process.exit(2);
  }
  const now = new Date();
  const alerts = [];
  let records = [];
  try {
    const res = await fetch(`${proxy}/api/distributions`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const operator = env('OPERATOR_PARTY');
    records = (await res.json()).filter((record) => !operator || record.operator === operator);
  } catch (err) {
    alerts.push({ check: 'proxy', detail: `distributions could not be read: ${err.message}` });
  }
  let incidents = [];
  try {
    const res = await fetch(`${proxy}/api/batches/incidents`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    incidents = await res.json();
  } catch (err) {
    alerts.push({ check: 'proxy', detail: `incidents could not be read: ${err.message}` });
  }
  let traffic;
  const trafficUrl = env('TRAFFIC_STATUS_URL');
  if (trafficUrl) {
    try {
      const res = await fetch(trafficUrl);
      traffic = { remaining: res.ok ? trafficRemaining(await res.json()) : undefined };
    } catch {
      traffic = { remaining: undefined };
    }
  }
  alerts.push(
    ...evaluateHealth({
      records,
      incidents,
      heartbeat: readJson(heartbeatFile),
      now,
      options: {
        heartbeatMaxAgeSeconds: seconds('HEARTBEAT_MAX_AGE_SECONDS', 180),
        overdueGraceSeconds: seconds('OVERDUE_GRACE_SECONDS', 900),
        deadlineWarningSeconds: seconds('DEADLINE_WARNING_SECONDS', 86_400),
        trafficMinBytes: Number(env('TRAFFIC_MIN_BYTES', '0')) || 0,
        traffic,
      },
    }),
  );
  for (const alert of alerts) {
    console.log(`ALERT ${alert.check}${alert.streamId ? ` ${alert.streamId}` : ''}: ${alert.detail}`);
  }
  if (alerts.length === 0) console.log(`ok: ${records.length} batch stream(s) healthy`);

  const stateFile = env('ALERT_STATE_FILE', `${heartbeatFile}.alerts`);
  const previous = readJson(stateFile);
  const { fingerprint, send } = alertsToSend(alerts, previous, now, seconds('ALERT_REPEAT_SECONDS', 3600));
  const webhook = env('ALERT_WEBHOOK_URL');
  let delivered = !webhook;
  if (send && webhook) {
    const label = env('ALERT_LABEL', 'Payment Streams');
    const text = alerts.length
      ? `${label}: ${alerts.length} problem(s)\n${alerts.map((a) => `- ${a.check}${a.streamId ? ` ${a.streamId}` : ''}: ${a.detail}`).join('\n')}`
      : `${label}: all batch streams healthy again`;
    try {
      const res = await fetch(webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(15_000),
      });
      delivered = res.ok;
      if (!res.ok) console.error(`alert webhook answered HTTP ${res.status}; will retry`);
    } catch (err) {
      console.error(`alert webhook failed: ${err.message}; will retry`);
    }
  }
  writeJson(stateFile, nextAlertState(previous, { fingerprint, send: send && Boolean(webhook), delivered, now }));
  if (send && webhook && !delivered) process.exit(3);
  process.exit(alerts.length ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
