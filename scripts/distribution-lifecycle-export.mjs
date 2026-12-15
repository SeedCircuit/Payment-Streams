#!/usr/bin/env node

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const RECORD_TEMPLATE = '#canton-streams:CantonStreams.Stream.DistributionStream:DistributionStreamRecord';

const CHOICE_EVENTS = {
  RecordDistributionFunding: 'funded',
  RecordDistributionRecipientAuthorization: 'recipient_authorized',
  ActivateDistribution: 'activated',
  RecordDistributionSettlement: 'settled',
  PauseDistribution: 'paused',
  ResumeDistribution: 'resumed',
  CancelDistribution: 'cancelled',
  CompleteDistribution: 'completed',
};

function isRecordTemplate(templateId) {
  return String(templateId ?? '').endsWith(':CantonStreams.Stream.DistributionStream:DistributionStreamRecord');
}

function legAmount(leg, grossAmountPerPeriod) {
  const rule = leg.rule ?? {};
  if (rule.tag === 'FixedAmountPerPeriod') return String(Number(rule.value?.amount ?? 0));
  const basisPoints = Number(rule.value?.basisPoints ?? 0);
  return String((Number(grossAmountPerPeriod) * basisPoints) / 10_000);
}

function scheduleOf(args) {
  const periodSeconds = Number(args.periodSeconds);
  const startMs = Date.parse(args.startTime);
  const endMs = args.endTime ? Date.parse(args.endTime) : Number.NaN;
  const known = Number.isFinite(startMs);
  return {
    periodSeconds,
    startTime: known ? new Date(startMs).toISOString() : null,
    endTime: Number.isFinite(endMs) ? new Date(endMs).toISOString() : args.endTime ? String(args.endTime) : null,
    scheduledPeriods: known && Number.isFinite(endMs) ? Math.floor((endMs - startMs) / (periodSeconds * 1000)) : null,
  };
}

function choiceDetail(type, argument, nextRecord) {
  if (type === 'funded') {
    return {
      amount: String(Number(argument.amount)),
      fundingSequence: Number(argument.expectedSequence),
      settlementDeadline: new Date(argument.settlementDeadline).toISOString(),
    };
  }
  if (type === 'recipient_authorized') return { receiver: argument.receiver?.owner ?? null };
  if (type === 'settled') {
    return {
      sequence: Number(argument.expectedSequence),
      settlementId: argument.settlementId,
      settledAt: new Date(argument.settledAt).toISOString(),
      grossAmount: String(Number(argument.grossAmount)),
      exhausted: nextRecord ? nextRecord.status === 'AwaitingFunding' : null,
    };
  }
  return {};
}

export function buildLifecycle(updates, {
  operator, fromOffset, toOffset, snapshotReadAt, readThroughOffset, complete, stoppedReason = null, incompleteReasons = [], pages = null, generatedAt,
}) {
  const streams = new Map();
  const streamOfContract = new Map();
  let lastRecordTime = null;
  const touch = (args) => {
    let stream = streams.get(args.streamId);
    if (!stream) {
      stream = { streamId: args.streamId, historyComplete: false, events: [] };
      streams.set(args.streamId, stream);
    }
    Object.assign(stream, {
      payer: args.payerAccount?.owner ?? null,
      instrument: { admin: args.instrumentId?.admin ?? null, id: args.instrumentId?.id ?? null },
      ...scheduleOf(args),
      grossAmountPerPeriod: String(Number(args.grossAmountPerPeriod)),
      legs: (args.legs ?? []).map((leg) => ({
        legId: leg.legId,
        receiver: leg.receiver?.owner ?? null,
        amountPerPeriod: legAmount(leg, args.grossAmountPerPeriod),
      })),
      currentSettlementDeadline: args.currentSettlementDeadline ? new Date(args.currentSettlementDeadline).toISOString() : null,
      status: args.status,
    });
    return stream;
  };
  for (const item of updates) {
    const transaction = item?.update?.Transaction?.value;
    if (!transaction) continue;
    const base = { at: transaction.recordTime ?? transaction.effectiveAt, updateId: transaction.updateId, offset: transaction.offset };
    if (base.at) lastRecordTime = base.at;
    const events = (transaction.events ?? []).map((event) => event.CreatedEvent ?? event.ExercisedEvent).filter(Boolean);
    const createdRecords = events.filter((event) => !('choice' in event) && isRecordTemplate(event.templateId));
    for (const created of createdRecords) streamOfContract.set(created.contractId, created.createArgument.streamId);
    const exercised = events.filter((event) => 'choice' in event && isRecordTemplate(event.templateId) && CHOICE_EVENTS[event.choice]);
    if (exercised.length === 0) {
      for (const created of createdRecords) {
        const stream = touch(created.createArgument);
        stream.historyComplete = true;
        stream.events.push({ type: 'created', ...base });
      }
      continue;
    }
    for (const event of exercised) {
      const streamId = streamOfContract.get(event.contractId);
      const nextRecord = createdRecords.find((created) => created.createArgument.streamId === streamId)?.createArgument
        ?? createdRecords[0]?.createArgument;
      const id = streamId ?? nextRecord?.streamId;
      if (!id) continue;
      const stream = nextRecord ? touch(nextRecord) : streams.get(id) ?? touch({ streamId: id });
      const type = CHOICE_EVENTS[event.choice];
      stream.events.push({ type, ...base, ...choiceDetail(type, event.choiceArgument ?? {}, nextRecord) });
    }
  }
  const snapshotKnown = Number.isFinite(Date.parse(snapshotReadAt ?? '')) && toOffset !== null && Number.isFinite(Number(toOffset));
  const throughOffset = readThroughOffset ?? (complete === true ? toOffset : null);
  const reachedSnapshot = snapshotKnown && throughOffset !== null && String(throughOffset) === String(toOffset);
  const reasons = [...incompleteReasons];
  if (complete === true && !snapshotKnown) reasons.push('snapshot_unknown');
  else if (complete === true && !reachedSnapshot) reasons.push('snapshot_not_reached');
  const isComplete = complete === true && reachedSnapshot;
  return {
    version: 1,
    generatedAt,
    operator,
    coverage: {
      fromOffset: String(fromOffset),
      toOffset: String(toOffset),
      snapshotOffset: snapshotKnown ? String(toOffset) : null,
      snapshotReadAt: snapshotKnown ? new Date(snapshotReadAt).toISOString() : null,
      readThroughOffset: throughOffset === null ? null : String(throughOffset),
      lastRecordTime,
      toRecordTime: isComplete ? new Date(snapshotReadAt).toISOString() : lastRecordTime,
      complete: isComplete,
      stoppedReason,
      incompleteReasons: isComplete ? [] : reasons,
      pages,
    },
    streams: [...streams.values()].sort((a, b) => a.streamId.localeCompare(b.streamId)),
  };
}

const offsetOf = (item) => Number(Object.values(item?.update ?? {})[0]?.value?.offset);

const historyRequest = (operator, beginExclusive, endInclusive) => ({
  beginExclusive,
  endInclusive,
  verbose: false,
  updateFormat: {
    includeTransactions: {
      eventFormat: {
        filtersByParty: {
          [operator]: {
            cumulative: [{ identifierFilter: { TemplateFilter: { value: { templateId: RECORD_TEMPLATE, includeCreatedEventBlob: false } } } }],
          },
        },
        verbose: false,
      },
      transactionShape: 'TRANSACTION_SHAPE_LEDGER_EFFECTS',
    },
  },
});

export async function collectHistory({ call, operator, fromOffset = 0, pageSize = 200, maxPages = 10_000, now = () => new Date().toISOString() }) {
  const snapshotReadAt = now();
  const toOffset = Number((await call('/v2/state/ledger-end'))?.offset);
  const result = {
    updates: [], toOffset, snapshotReadAt, readThroughOffset: fromOffset,
    complete: false, stoppedReason: null, incompleteReasons: [], pages: 0,
  };
  const stop = (reason, detail) => {
    result.stoppedReason = reason;
    result.incompleteReasons.push(detail ? `${reason}: ${detail}` : reason);
    return result;
  };
  const finish = (reason) => {
    result.complete = true;
    result.stoppedReason = reason;
    result.readThroughOffset = toOffset;
    return result;
  };
  if (!Number.isInteger(toOffset) || toOffset < 0) return stop('ledger_end_invalid');
  if (!Number.isInteger(fromOffset) || fromOffset < 0 || fromOffset > toOffset) return stop('begin_offset_invalid');
  if (!Number.isInteger(pageSize) || pageSize < 1) return stop('page_size_invalid');
  let cursor = fromOffset;
  try {
    while (cursor < toOffset) {
      if (result.pages >= maxPages) return stop('page_cap', `stopped at offset ${cursor}`);
      result.pages += 1;
      const page = await call(`/v2/updates?limit=${pageSize}`, historyRequest(operator, cursor, toOffset));
      if (!Array.isArray(page)) return stop('unexpected_response', `at offset ${cursor}`);
      if (page.length > pageSize) return stop('page_over_limit', `at offset ${cursor}`);
      const offsets = page.map(offsetOf);
      if (offsets.some((o) => !Number.isInteger(o))) return stop('offset_unreadable', `after offset ${cursor}`);
      if (offsets.some((o) => o > toOffset)) return stop('offset_beyond_snapshot', `after offset ${cursor}`);
      if (offsets.some((o) => o <= cursor)) return stop('offset_not_advancing', `at offset ${cursor}`);
      result.updates.push(...page);
      if (page.length < pageSize) return finish('end_of_range');
      cursor = Math.max(...offsets);
      result.readThroughOffset = cursor;
    }
  } catch (err) {
    return stop('error', `at offset ${cursor}: ${err.message}`);
  }
  return finish('reached_snapshot');
}

async function main() {
  const env = (key, fallback = '') => String(process.env[key] ?? fallback).trim();
  const ledger = env('LEDGER_URL', 'http://127.0.0.1:7575').replace(/\/+$/, '');
  const operator = env('OPERATOR_PARTY');
  const out = env('OUT', 'distribution-lifecycle.json');
  const fromOffset = Number(env('BEGIN_OFFSET', '0'));
  const pageSize = Number(env('PAGE_SIZE', '200'));
  const maxPages = Number(env('MAX_PAGES', '10000'));
  const tokenFile = env('LEDGER_TOKEN_FILE');
  const token = tokenFile ? readFileSync(tokenFile, 'utf8').trim() : env('LEDGER_TOKEN');
  if (!operator) {
    console.error('error: OPERATOR_PARTY is required');
    process.exit(2);
  }
  const call = async (path, body) => {
    const res = await fetch(`${ledger}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw new Error(`${path} HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res.json();
  };
  let history;
  try {
    history = await collectHistory({ call, operator, fromOffset, pageSize, maxPages });
  } catch (err) {
    console.error(`error: could not read the ledger end: ${err.message}`);
    process.exit(2);
  }
  const lifecycle = buildLifecycle(history.updates, { operator, fromOffset, ...history, generatedAt: new Date().toISOString() });
  const tmp = `${out}.tmp`;
  writeFileSync(tmp, JSON.stringify(lifecycle, null, 2));
  renameSync(tmp, out);
  const { coverage } = lifecycle;
  const partial = lifecycle.streams.filter((stream) => !stream.historyComplete).length;
  console.error(
    `${lifecycle.streams.length} stream(s), ${history.updates.length} update(s), offsets ${fromOffset}..${coverage.toOffset} ` +
      `(ledger end read at ${coverage.snapshotReadAt}), ` +
      `${coverage.complete ? `complete (${coverage.stoppedReason})` : `INCOMPLETE (${coverage.incompleteReasons.join('; ')})`}` +
      `${partial ? `, ${partial} created before BEGIN_OFFSET` : ''} -> ${out}`,
  );
  process.exit(coverage.complete ? 0 : 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
