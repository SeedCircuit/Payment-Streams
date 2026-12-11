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
  return {
    periodSeconds,
    startTime: new Date(startMs).toISOString(),
    endTime: Number.isFinite(endMs) ? new Date(endMs).toISOString() : null,
    scheduledPeriods: Number.isFinite(endMs) ? Math.floor((endMs - startMs) / (periodSeconds * 1000)) : null,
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

export function buildLifecycle(updates, { operator, fromOffset, toOffset, complete, generatedAt }) {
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
  return {
    version: 1,
    generatedAt,
    operator,
    coverage: {
      fromOffset: String(fromOffset),
      toOffset: String(toOffset),
      lastRecordTime,
      toRecordTime: complete ? generatedAt : lastRecordTime,
      complete,
    },
    streams: [...streams.values()].sort((a, b) => a.streamId.localeCompare(b.streamId)),
  };
}

async function main() {
  const env = (key, fallback = '') => String(process.env[key] ?? fallback).trim();
  const ledger = env('LEDGER_URL', 'http://127.0.0.1:7575').replace(/\/+$/, '');
  const operator = env('OPERATOR_PARTY');
  const out = env('OUT', 'distribution-lifecycle.json');
  const fromOffset = Number(env('BEGIN_OFFSET', '0'));
  const pageSize = Number(env('PAGE_SIZE', '200'));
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
  const generatedAt = new Date().toISOString();
  const toOffset = Number((await call('/v2/state/ledger-end')).offset);
  const updates = [];
  let cursor = fromOffset;
  let complete = true;
  try {
    while (cursor < toOffset) {
      const page = await call(`/v2/updates?limit=${pageSize}`, {
        beginExclusive: cursor,
        endInclusive: toOffset,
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
      const offsets = (Array.isArray(page) ? page : [])
        .map((item) => Number(Object.values(item?.update ?? {})[0]?.value?.offset))
        .filter(Number.isFinite);
      updates.push(...(Array.isArray(page) ? page : []));
      if (offsets.length === 0) break;
      const next = Math.max(...offsets);
      if (next <= cursor) break;
      cursor = next;
    }
  } catch (err) {
    complete = false;
    console.error(`history read stopped at offset ${cursor}: ${err.message}`);
  }
  const lifecycle = buildLifecycle(updates, { operator, fromOffset, toOffset, complete, generatedAt });
  const tmp = `${out}.tmp`;
  writeFileSync(tmp, JSON.stringify(lifecycle, null, 2));
  renameSync(tmp, out);
  const partial = lifecycle.streams.filter((stream) => !stream.historyComplete).length;
  console.error(
    `${lifecycle.streams.length} stream(s), ${updates.length} update(s), offsets ${fromOffset}..${toOffset}, ` +
      `${complete ? 'complete' : 'INCOMPLETE'}${partial ? `, ${partial} created before BEGIN_OFFSET` : ''} -> ${out}`,
  );
  process.exit(complete ? 0 : 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
