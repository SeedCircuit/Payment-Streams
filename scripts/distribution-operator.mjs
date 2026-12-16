#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { SubmitError, submitOutcome } from './settlement-outcome.mjs';

const env = (key, fallback = '') => String(process.env[key] ?? fallback).trim();
const PROXY = env('PROXY_URL', 'http://127.0.0.1:4000').replace(/\/+$/, '');
const LEDGER = env('LEDGER_URL', 'http://127.0.0.1:7575').replace(/\/+$/, '');
const LEDGER_TOKEN = env('LEDGER_TOKEN');
const LEDGER_TOKEN_FILE = env('LEDGER_TOKEN_FILE');
const LEDGER_USER = env('LEDGER_USER_ID');
const OPERATOR = env('OPERATOR_PARTY');
const SERVICE_TOKEN = env('PROXY_SERVICE_TOKEN');
const OPERATOR_TOKEN = env('OPERATOR_TOKEN');
const PARTY_TOKEN = env('PARTY_TOKEN');
const HEARTBEAT_FILE = env('HEARTBEAT_FILE');
const ALLOCATION = '#splice-api-token-allocation-v2:Splice.Api.Token.AllocationV2:Allocation';
const SCALE = 10n ** 10n;
const SUBMIT_TIMEOUT_MS = Math.max(10, Number(env('SUBMIT_TIMEOUT_SECONDS', '120')) || 120) * 1000;

const log = (...parts) => console.log(new Date().toISOString().slice(0, 19), ...parts);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hasRunway = (nif) => !!nif && typeof nif === 'object' && Object.keys(nif).length > 0;
const accountKey = (account) => `${account.owner}|${account.id ?? ''}`;
const MEMBER_ID = /^(.+)\.(r\d+(?:-\d+)?)$/;
const batchOf = (rec) => (rec.legs?.length === 1 ? MEMBER_ID.exec(rec.streamId)?.[1] : undefined);

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function ledgerToken() {
  if (!LEDGER_TOKEN_FILE) return LEDGER_TOKEN;
  const token = readFileSync(LEDGER_TOKEN_FILE, 'utf8').trim();
  if (!token) fail(`LEDGER_TOKEN_FILE ${LEDGER_TOKEN_FILE} is empty`);
  return token;
}

function need(name, value) {
  if (!value) fail(`${name} is not set`);
  return value;
}

function units(amount) {
  const [whole, frac = ''] = String(amount).split('.');
  return BigInt(whole || '0') * SCALE + BigInt((frac + '0'.repeat(10)).slice(0, 10));
}

function decimal(value) {
  const whole = value / SCALE;
  const frac = (value % SCALE).toString().padStart(10, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = argv[i + 1] ?? '';
    else {
      positional.push(argv[i]);
      continue;
    }
    i += 1;
  }
  return { positional, flags };
}

async function proxy(method, path, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${PROXY}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function proxyOk(method, path, body, token, label) {
  const res = await proxy(method, path, body, token);
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`${label}: HTTP ${res.status} ${JSON.stringify(res.json).slice(0, 400)}`);
  }
  return res.json;
}

function ledgerHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  const token = ledgerToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function ledgerEnd() {
  const res = await fetch(`${LEDGER}/v2/state/ledger-end`, { headers: ledgerHeaders() });
  if (!res.ok) throw new Error(`ledger-end: HTTP ${res.status}`);
  return (await res.json()).offset;
}

async function activeContracts(party, identifierFilter) {
  const offset = await ledgerEnd();
  const token = ledgerToken();
  const protocols = ['daml.ws.auth', ...(token ? [`jwt.token.${token}`] : [])];
  const wsUrl = `${LEDGER.replace(/^http/, 'ws')}/v2/state/active-contracts`;
  return new Promise((resolve, reject) => {
    const events = [];
    const ws = new WebSocket(wsUrl, protocols);
    ws.onopen = () =>
      ws.send(
        JSON.stringify({
          eventFormat: { filtersByParty: { [party]: { cumulative: [{ identifierFilter }] } }, verbose: false },
          activeAtOffset: offset,
        }),
      );
    ws.onmessage = (message) => {
      const data = JSON.parse(message.data);
      if (data?.code || data?.errors) {
        reject(new Error(`active-contracts: ${JSON.stringify(data).slice(0, 300)}`));
        ws.close();
        return;
      }
      const created = data?.contractEntry?.JsActiveContract?.createdEvent;
      if (created) events.push(created);
    };
    ws.onclose = () => resolve(events);
    ws.onerror = () => reject(new Error('active-contracts websocket failed'));
  });
}

async function submit(party, prepared, commandId) {
  const body = {
    commands: [prepared.command],
    commandId,
    actAs: [party],
    readAs: [],
    ...(LEDGER_USER ? { userId: LEDGER_USER } : {}),
    ...(prepared.disclosedContracts?.length ? { disclosedContracts: prepared.disclosedContracts } : {}),
  };
  let res;
  try {
    res = await fetch(`${LEDGER}/v2/commands/submit-and-wait`, {
      method: 'POST',
      headers: ledgerHeaders(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SUBMIT_TIMEOUT_MS),
    });
  } catch (err) {
    throw new SubmitError(`submit ${commandId}: no response (${err.message})`, 'unknown');
  }
  const json = await res.json().catch(() => ({}));
  if (res.status !== 200) {
    throw new SubmitError(
      `submit ${commandId}: HTTP ${res.status} ${String(json.cause ?? JSON.stringify(json)).slice(0, 400)}`,
      submitOutcome(res.status, json),
    );
  }
  if (!json.updateId) throw new SubmitError(`submit ${commandId}: no update id in the response`, 'unknown');
  return json.updateId;
}

async function allocations(streamId) {
  const events = await activeContracts(need('OPERATOR_PARTY', OPERATOR), {
    InterfaceFilter: { value: { interfaceId: ALLOCATION, includeInterfaceView: true } },
  });
  return events
    .map((event) => {
      const view = event.interfaceViews?.[0]?.viewValue ?? {};
      return {
        cid: event.contractId,
        streamId: view.settlement?.meta?.values?.['cantonstreams.dev/stream-id'],
        batchId: view.settlement?.meta?.values?.['cantonstreams.dev/batch-id'],
        memberStreamId: view.allocation?.meta?.values?.['cantonstreams.dev/stream-id'],
        settlementId: view.settlement?.id,
        authorizer: view.allocation?.authorizer?.owner,
        nextIterationFunding: view.allocation?.nextIterationFunding,
        settlementDeadline: view.allocation?.settlementDeadline,
        meta: view.allocation?.meta?.values ?? {},
      };
    })
    .filter((allocation) => !streamId || allocation.streamId === streamId);
}

async function records() {
  const json = await proxyOk('GET', '/api/distributions', undefined, need('OPERATOR_TOKEN', OPERATOR_TOKEN), 'list distributions');
  return Array.isArray(json) ? json : json.distributions ?? [];
}

async function record(streamId) {
  const found = (await records()).find((item) => item.streamId === streamId);
  if (!found) throw new Error(`distribution ${streamId} not found`);
  return found;
}

async function create(file) {
  const payload = JSON.parse(readFileSync(need('payroll file', file), 'utf8'));
  const result = await proxyOk('POST', '/api/distributions', payload, need('PROXY_SERVICE_TOKEN', SERVICE_TOKEN), 'create');
  log(`created ${result.streamId} (update ${result.updateId})`);
}

async function holdingsFor(party, instrumentId) {
  const assets = await proxyOk('GET', '/api/assets', undefined, undefined, 'assets');
  const asset = assets.find((a) => a.instrumentAdmin === instrumentId.admin && a.instrumentId === instrumentId.id);
  if (!asset?.holdingTemplateId) throw new Error(`instrument ${instrumentId.id} is not a configured asset`);
  const events = await activeContracts(party, {
    TemplateFilter: { value: { templateId: asset.holdingTemplateId, includeCreatedEventBlob: false } },
  });
  return events
    .map((event) => {
      const arg = event.createArgument ?? {};
      if (arg.owner !== party) return null;
      const instrument = arg.instrument;
      if (instrument && (instrument.id !== instrumentId.id || (instrument.source ?? instrument.admin) !== instrumentId.admin)) {
        return null;
      }
      if (arg.lock) return null;
      const amount = typeof arg.amount === 'object' ? arg.amount?.initialAmount : arg.amount;
      return { cid: event.contractId, amount: units(amount ?? '0') };
    })
    .filter(Boolean);
}

async function fund(streamId, flags) {
  const periods = Number(flags.periods);
  if (!Number.isSafeInteger(periods) || periods < 1) fail('--periods must be a positive integer');
  const rec = await record(streamId);
  if (rec.status !== 'AwaitingFunding') fail(`distribution is ${rec.status}, not AwaitingFunding`);
  const payer = rec.payerAccount.owner;
  const runway = units(rec.grossAmountPerPeriod) * BigInt(periods);
  const lastDue = Math.max(Date.now(), Date.parse(rec.startTime)) + periods * rec.periodSeconds * 1000;
  const deadline = flags.deadline || new Date(lastDue + Math.max(rec.periodSeconds * 1000, 86_400_000)).toISOString();

  const inputs = [];
  let total = 0n;
  for (const holding of (await holdingsFor(payer, rec.instrumentId)).sort((a, b) => (b.amount > a.amount ? 1 : -1))) {
    if (total >= runway) break;
    inputs.push(holding.cid);
    total += holding.amount;
  }
  if (total < runway) fail(`payer holds ${decimal(total)} unlocked ${rec.instrumentId.id}; runway needs ${decimal(runway)}`);

  const prepared = await proxyOk(
    'POST',
    `/api/distributions/${rec.contractId}/prepare-funding`,
    {
      grossAmount: rec.grossAmountPerPeriod,
      settlementDeadline: deadline,
      inputHoldingCids: inputs,
      nextIterationFunding: { [rec.instrumentId.id]: decimal(runway) },
    },
    need('PARTY_TOKEN', PARTY_TOKEN),
    'prepare-funding',
  );
  const updateId = await submit(payer, prepared, `${streamId}-fund-${rec.fundingCount + 1}`);
  log(`funded ${decimal(runway)} ${rec.instrumentId.id} for ${periods} periods (update ${updateId})`);
  const allocation = (await allocations(streamId)).find(
    (a) => a.authorizer === payer && a.settlementId === prepared.fundingId && hasRunway(a.nextIterationFunding),
  );
  if (!allocation) fail('funding allocation not visible to the operator yet; `run` will record it');
  await proxyOk(
    'POST',
    `/api/distributions/${rec.contractId}/record-funding`,
    { amount: decimal(runway), fundingId: prepared.fundingId, allocationCid: allocation.cid, settlementDeadline: deadline },
    SERVICE_TOKEN,
    'record-funding',
  );
  log('funding recorded; waiting for recipients to authorize');
}

async function createBatch(file) {
  const payload = JSON.parse(readFileSync(need('batch file', file), 'utf8'));
  const result = await proxyOk('POST', '/api/distributions', payload, need('PARTY_TOKEN', PARTY_TOKEN), 'create batch');
  log(`created batch ${result.batchId} with ${result.members.length} recipient(s)`);
  for (const member of result.members) log(`  ${member.streamId} -> ${member.receiver.split('::')[0]}`);
}

async function fundBatch(batchId, flags) {
  const members = await batchRecords(batchId);
  if (members.length === 0) fail(`batch ${batchId} not found`);
  const first = members[0];
  const periods = flags.periods === undefined ? undefined : Number(flags.periods);
  const scheduled = first.endTime
    ? Math.floor((Date.parse(first.endTime) - Date.parse(first.startTime)) / (first.periodSeconds * 1000))
    : 0;
  const count = periods ?? scheduled;
  const perPeriod = members
    .filter((rec) => rec.status === 'AwaitingFunding' && rec.fundingCount === 0)
    .reduce((sum, rec) => sum + units(rec.grossAmountPerPeriod), 0n);
  const runway = perPeriod * BigInt(count);
  const lastDue = Math.max(Date.now(), Date.parse(first.startTime)) + count * first.periodSeconds * 1000;
  const deadline = flags.deadline || new Date(lastDue + Math.max(first.periodSeconds * 1000, 86_400_000)).toISOString();
  const payer = first.payerAccount.owner;
  const inputs = [];
  let total = 0n;
  for (const holding of (await holdingsFor(payer, first.instrumentId)).sort((a, b) => (b.amount > a.amount ? 1 : -1))) {
    if (total >= runway) break;
    inputs.push(holding.cid);
    total += holding.amount;
  }
  if (total < runway) fail(`payer holds ${decimal(total)} unlocked ${first.instrumentId.id}; runway needs ${decimal(runway)}`);
  const prepared = await proxyOk(
    'POST',
    `/api/batches/${batchId}/prepare-funding`,
    { settlementDeadline: deadline, inputHoldingCids: inputs, ...(periods ? { periods } : {}) },
    need('PARTY_TOKEN', PARTY_TOKEN),
    'prepare batch funding',
  );
  const updateId = await submit(payer, prepared, `${batchId}-fund-1`);
  log(`funded ${decimal(runway)} ${first.instrumentId.id} for ${prepared.periods} period(s) (update ${updateId}); \`run\` records it`);
}

async function memberAction(action, streamId, flags) {
  const rec = await record(streamId);
  const body = action === 'change-amount' ? { amountPerPeriod: need('--amount', flags.amount) } : {};
  const route = action === 'stop' ? 'cancel' : action;
  const result = await proxyOk(
    'POST',
    `/api/distributions/${rec.contractId}/${route}`,
    body,
    need('PROXY_SERVICE_TOKEN', SERVICE_TOKEN),
    action,
  );
  log(`${streamId}: ${action} ${JSON.stringify(result)}`);
}

async function authorize(streamId, flags) {
  const receiver = need('--receiver', flags.receiver);
  const receiverAccount = { owner: receiver, id: flags['account-id'] ?? '' };
  const rec = await record(streamId);
  const prepared = await proxyOk(
    'POST',
    `/api/distributions/${rec.contractId}/prepare-recipient-authorization`,
    { receiverAccount },
    need('PARTY_TOKEN', PARTY_TOKEN),
    'prepare-recipient-authorization',
  );
  const updateId = await submit(receiver, prepared, `${streamId}-auth-${prepared.authorizationId}`);
  log(`${receiver.split('::')[0]} authorized (update ${updateId}); \`run\` records it`);
}

async function recordFundingSeen(rec, live) {
  const nextFundingId = `${rec.streamId}:funding:${rec.fundingCount + 1}`;
  const allocation = live.find(
    (a) => a.authorizer === rec.payerAccount.owner && a.settlementId === nextFundingId && hasRunway(a.nextIterationFunding),
  );
  if (!allocation) return;
  const amount = Object.values(allocation.nextIterationFunding).reduce((sum, v) => sum + units(v), 0n);
  await proxyOk(
    'POST',
    `/api/distributions/${rec.contractId}/record-funding`,
    {
      amount: decimal(amount),
      fundingId: allocation.settlementId,
      allocationCid: allocation.cid,
      settlementDeadline: allocation.settlementDeadline,
    },
    SERVICE_TOKEN,
    'record-funding',
  );
  log(`${rec.streamId}: recorded payer funding ${decimal(amount)}`);
}

async function recordAuthorizations(rec, live) {
  const done = new Set(rec.recipientAuthorizations.map((a) => accountKey(a.receiver)));
  const usedIds = new Set(rec.recipientAuthorizations.map((a) => a.authorizationId));
  const receivers = [...new Map(rec.legs.map((leg) => [accountKey(leg.receiver), leg.receiver])).values()];
  for (const receiver of receivers) {
    if (done.has(accountKey(receiver))) continue;
    const allocation = live.find(
      (a) =>
        a.authorizer === receiver.owner &&
        a.settlementId === rec.lastFundingId &&
        !hasRunway(a.nextIterationFunding) &&
        !usedIds.has(a.meta['cantonstreams.dev/recipient-authorization-id']),
    );
    const authorizationId = allocation?.meta['cantonstreams.dev/recipient-authorization-id'];
    if (!authorizationId) continue;
    const current = await record(rec.streamId);
    await proxyOk(
      'POST',
      `/api/distributions/${current.contractId}/record-recipient-authorization`,
      { receiverAccount: { owner: receiver.owner, id: receiver.id ?? '' }, authorizationId, allocationCid: allocation.cid },
      SERVICE_TOKEN,
      'record-recipient-authorization',
    );
    done.add(accountKey(receiver));
    log(`${rec.streamId}: recorded authorization from ${receiver.owner.split('::')[0]}`);
  }
  if (receivers.every((receiver) => done.has(accountKey(receiver)))) {
    const current = await record(rec.streamId);
    await proxyOk('POST', `/api/distributions/${current.contractId}/activate`, {}, SERVICE_TOKEN, 'activate');
    log(`${rec.streamId}: every recipient authorized, distribution active`);
  }
}

async function settleIfDue(rec) {
  const prepared = await proxy('POST', `/api/distributions/${rec.contractId}/prepare-settlement`, {}, SERVICE_TOKEN);
  if (prepared.status !== 200) return prepared.json?.reason ?? `HTTP ${prepared.status}`;
  const period = rec.settlementCount + 1;
  const updateId = await submit(OPERATOR, prepared.json, `${rec.streamId}-settle-${period}`);
  log(`${rec.streamId}: period ${period} settled (update ${updateId})`);
  if (CRASH_AFTER_SUBMIT) {
    log(`${rec.streamId}: exiting before record-settlement (--crash-after-submit)`);
    process.exit(3);
  }
  const body = { grossAmount: rec.grossAmountPerPeriod, settlementId: updateId };
  await proxyOk('POST', `/api/distributions/${rec.contractId}/record-settlement`, body, SERVICE_TOKEN, 'record-settlement');
  log(`${rec.streamId}: period ${period} recorded`);
  return 'settled';
}

const RECONCILED_STATUSES = new Set(['AwaitingRecipients', 'DistributionActive', 'DistributionPaused']);

async function reconcile(rec) {
  if (!RECONCILED_STATUSES.has(rec.status) || !rec.currentAllocationCid) return 'idle';
  const res = await proxy('POST', `/api/distributions/${rec.contractId}/reconcile`, {}, SERVICE_TOKEN);
  if (res.status !== 200) {
    log(`${rec.streamId}: reconcile HTTP ${res.status} ${res.json?.reason ?? ''} ${res.json?.error ?? ''}`.trim());
    return 'blocked';
  }
  if (res.json.state === 'recorded') log(`${rec.streamId}: recovered settlement ${res.json.settlementUpdateId}`);
  if (res.json.state === 'released') log(`${rec.streamId}: allocations released (${res.json.reason}); batch cancelled`);
  return res.json.state;
}

const QUIET_SETTLE_REASONS = new Set([undefined, 'settled', 'distribution_not_due']);

const memberFinished = (rec) =>
  rec.status === 'DistributionCancelled' ||
  rec.status === 'DistributionCompleted' ||
  (rec.status === 'AwaitingFunding' && Number(rec.totalFunded) > 0 && Number(rec.totalFunded) === Number(rec.totalGrossSettled));

async function batchRecords(batchId) {
  return (await records()).filter((rec) => batchOf(rec) === batchId);
}

async function tickBatch(batchId, members, live, problems) {
  if (members.every(memberFinished) && !live.some((a) => a.batchId === batchId)) return 'idle';
  const reconciled = await proxy('POST', `/api/batches/${batchId}/reconcile`, {}, SERVICE_TOKEN);
  if (reconciled.status !== 200) {
    log(`${batchId}: reconcile HTTP ${reconciled.status} ${reconciled.json?.reason ?? ''} ${reconciled.json?.error ?? ''}`.trim());
    return 'reconcile_blocked';
  }
  const state = reconciled.json.state;
  for (const incident of reconciled.json.incidents ?? []) problems.push({ streamId: batchId, problem: `open_incident ${incident}` });
  for (const streamId of reconciled.json.recorded ?? []) log(`${streamId}: recovered a committed payment`);
  for (const streamId of reconciled.json.activated ?? []) log(`${streamId}: authorization was recorded earlier; payments active`);
  for (const streamId of reconciled.json.repaused ?? []) log(`${streamId}: paused again after recording a payment`);
  if (reconciled.json.incidents?.length) {
    log(`${batchId}: open incident(s) ${reconciled.json.incidents.join(', ')}; needs inspection`);
  }
  if (reconciled.json.reserveShortfall) {
    log(`${batchId}: reserve is ${reconciled.json.reserveShortfall} below what recipients are owed`);
    return 'reserve_shortfall';
  }
  for (const streamId of reconciled.json.funded ?? []) log(`${streamId}: funded from the batch reserve`);
  if (state === 'released') {
    log(`${batchId}: funding released (${reconciled.json.reason})`);
    return 'released';
  }
  let current = state === 'idle' && !reconciled.json.funded ? members : await batchRecords(batchId);
  const payer = current[0]?.payerAccount?.owner;
  if (!current.some((rec) => rec.fundingCount > 0) && current.some((rec) => rec.status === 'AwaitingFunding')) {
    const funding = live.find(
      (a) => a.batchId === batchId && a.authorizer === payer && a.settlementId === `${batchId}:funding:1` && hasRunway(a.nextIterationFunding),
    );
    if (!funding) return 'awaiting_funding';
    const recorded = await proxyOk(
      'POST',
      `/api/batches/${batchId}/record-funding`,
      { allocationCid: funding.cid },
      SERVICE_TOKEN,
      'record-funding',
    );
    log(`${batchId}: recorded payer funding for ${recorded.members?.length ?? 0} recipient(s), ${recorded.periods} period(s)`);
    current = await batchRecords(batchId);
  }
  for (const rec of current) {
    if (rec.status !== 'AwaitingRecipients' || rec.recipientAuthorizations.length > 0) continue;
    const receiver = rec.legs[0].receiver;
    const allocation = live.find(
      (a) =>
        a.memberStreamId === rec.streamId &&
        a.authorizer === receiver.owner &&
        a.settlementId === rec.lastFundingId &&
        !hasRunway(a.nextIterationFunding),
    );
    const authorizationId = allocation?.meta['cantonstreams.dev/recipient-authorization-id'];
    if (!authorizationId) continue;
    const recorded = await proxyOk(
      'POST',
      `/api/distributions/${rec.contractId}/record-recipient-authorization`,
      { receiverAccount: { owner: receiver.owner, id: receiver.id ?? '' }, authorizationId, allocationCid: allocation.cid },
      SERVICE_TOKEN,
      'record-recipient-authorization',
    );
    log(`${rec.streamId}: ${receiver.owner.split('::')[0]} authorized${recorded.activated ? '; payments active' : ''}`);
  }
  current = await batchRecords(batchId);
  if (!current.some((rec) => rec.status === 'DistributionActive')) return 'idle';
  const prepared = await proxy('POST', `/api/batches/${batchId}/prepare-settlement`, {}, SERVICE_TOKEN);
  if (prepared.status !== 200) return prepared.json?.reason ?? `HTTP ${prepared.status}`;
  const payments = prepared.json.payments ?? [];
  const key = createHash('sha256')
    .update(payments.map((p) => `${p.streamId}:${p.sequence}`).join('|'))
    .digest('hex')
    .slice(0, 32);
  let updateId;
  try {
    updateId = await submit(OPERATOR, prepared.json, `${batchId}-settle-${key}`);
  } catch (err) {
    if (err.outcome !== 'rejected') {
      log(`${batchId}: payment outcome unknown (${err.message}); retrying with the same command after reconciling`);
      return 'settlement_outcome_unknown';
    }
    await proxy('POST', `/api/batches/${batchId}/settlement-rejected`, { allocationCid: prepared.json.allocationCid }, SERVICE_TOKEN).catch(() => undefined);
    throw err;
  }
  log(`${batchId}: paid ${payments.map((p) => `${p.legId}#${p.sequence}`).join(', ')} (update ${updateId})`);
  if (CRASH_AFTER_SUBMIT) {
    log(`${batchId}: exiting before record-settlement (--crash-after-submit)`);
    process.exit(3);
  }
  const recorded = await proxyOk(
    'POST',
    `/api/batches/${batchId}/record-settlement`,
    { settlementId: updateId },
    SERVICE_TOKEN,
    'record-settlement',
  );
  log(`${batchId}: recorded ${recorded.recorded?.length ?? 0} payment(s)`);
  if (recorded.unrecordable?.length) {
    log(`${batchId}: paid closed recipient(s) ${recorded.unrecordable.join(', ')}; needs inspection`);
    return 'unrecordable_payment';
  }
  return 'settled';
}

function writeHeartbeat(beat) {
  if (!HEARTBEAT_FILE) return;
  const tmp = `${HEARTBEAT_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(beat));
  renameSync(tmp, HEARTBEAT_FILE);
}

async function tick(only) {
  const all = (await records()).filter((rec) => rec.operator === OPERATOR && (!only || rec.streamId === only));
  const live = all.length ? await allocations() : [];
  const problems = [];
  const batches = new Map();
  for (const rec of all) {
    const batchId = batchOf(rec);
    if (batchId) batches.set(batchId, [...(batches.get(batchId) ?? []), rec]);
  }
  for (const [batchId, members] of batches) {
    try {
      const reason = await tickBatch(batchId, members, live, problems);
      if (['reconcile_blocked', 'reserve_shortfall', 'unrecordable_payment', 'settlement_outcome_unknown'].includes(reason)) {
        problems.push({ streamId: batchId, problem: reason });
      } else if (!QUIET_SETTLE_REASONS.has(reason) && !['idle', 'released', 'awaiting_funding', 'settlement_in_progress'].includes(reason)) {
        problems.push({ streamId: batchId, problem: `settle_${reason}` });
      }
    } catch (err) {
      problems.push({ streamId: batchId, problem: err.message.slice(0, 200) });
      log(`${batchId}: ${err.message}`);
    }
  }
  for (const rec of all) {
    if (batchOf(rec)) continue;
    try {
      const state = await reconcile(rec);
      if (state === 'blocked' || state === 'unknown') problems.push({ streamId: rec.streamId, problem: `reconcile_${state}` });
      if (state !== 'idle' && state !== 'live') continue;
      if (rec.status === 'AwaitingFunding') await recordFundingSeen(rec, live);
      else if (rec.status === 'AwaitingRecipients') await recordAuthorizations(rec, live);
      else if (rec.status === 'DistributionActive') {
        const reason = await settleIfDue(rec);
        if (!QUIET_SETTLE_REASONS.has(reason)) problems.push({ streamId: rec.streamId, problem: `settle_${reason}` });
      }
    } catch (err) {
      problems.push({ streamId: rec.streamId, problem: err.message.slice(0, 200) });
      log(`${rec.streamId}: ${err.message}`);
    }
  }
  writeHeartbeat({ at: new Date().toISOString(), operator: OPERATOR, watched: all.length, problems });
}

async function cancel(streamId) {
  if ((await batchRecords(streamId)).length > 0) {
    const result = await proxyOk('POST', `/api/batches/${streamId}/cancel`, {}, need('PROXY_SERVICE_TOKEN', SERVICE_TOKEN), 'cancel batch');
    log(`${streamId}: released ${result.released.length} allocation(s); ${result.cancelled.length} recipient(s) cancelled`);
    return;
  }
  const rec = await record(streamId);
  const result = await proxyOk('POST', `/api/distributions/${rec.contractId}/cancel`, {}, need('PROXY_SERVICE_TOKEN', SERVICE_TOKEN), 'cancel');
  log(`${streamId}: released ${result.released.length} allocation(s); batch cancelled (update ${result.updateId})`);
}

async function run(flags) {
  need('OPERATOR_PARTY', OPERATOR);
  need('PROXY_SERVICE_TOKEN', SERVICE_TOKEN);
  const interval = Math.max(5, Number(flags.interval ?? 15)) * 1000;
  log(`operator ${OPERATOR.split('::')[0]} watching ${flags.stream ?? 'all distributions'}`);
  for (;;) {
    try {
      await tick(flags.stream);
    } catch (err) {
      log(`tick failed: ${err.message}`);
      writeHeartbeat({ at: new Date().toISOString(), operator: OPERATOR, failed: err.message.slice(0, 200), problems: [] });
    }
    await sleep(interval);
  }
}

async function status(streamId) {
  const list = (await records()).filter((rec) => !streamId || rec.streamId === streamId);
  for (const rec of list) {
    console.log(
      `${rec.streamId}  ${rec.status}  funded=${rec.totalFunded} settled=${rec.totalGrossSettled} ` +
        `periods=${rec.settlementCount} recipients=${rec.recipientAuthorizations.length}/${new Set(rec.legs.map((l) => accountKey(l.receiver))).size}`,
    );
  }
}

const [command, ...rest] = process.argv.slice(2);
const { positional, flags } = parseArgs(rest.filter((arg) => arg !== '--crash-after-submit'));
const CRASH_AFTER_SUBMIT = rest.includes('--crash-after-submit');
try {
  if (command === 'create') await create(positional[0]);
  else if (command === 'fund') await fund(need('streamId', positional[0]), flags);
  else if (command === 'authorize') await authorize(need('streamId', positional[0]), flags);
  else if (command === 'run') await run(flags);
  else if (command === 'status') await status(positional[0]);
  else if (command === 'cancel') await cancel(need('streamId', positional[0]));
  else if (command === 'create-batch') await createBatch(positional[0]);
  else if (command === 'fund-batch') await fundBatch(need('batchId', positional[0]), flags);
  else if (['stop', 'pause', 'resume', 'change-amount'].includes(command)) {
    await memberAction(command, need('streamId', positional[0]), flags);
  } else fail('usage: distribution-operator.mjs <create|create-batch|fund|fund-batch|authorize|run|status|cancel|stop|pause|resume|change-amount> ...');
} catch (err) {
  fail(err.message);
}
