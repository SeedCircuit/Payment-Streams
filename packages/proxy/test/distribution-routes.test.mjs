import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as jose from 'jose';

const ISSUER = 'https://streams-idp.example';
const AUDIENCE = 'canton-streams';
const SERVICE_TOKEN = 'service-token-0123456789abcdef0123';
const OPERATOR = 'streams-operator::1220aaaaaaaa';
const CC_ADMIN = 'dso::1220dddddddd';
const PAYER = 'payer::1220bbbbbbbb';
const OTHER = 'intruder::1220cccccccc';
const ALICE = 'alice::1220eeeeeeee';
const BOB = 'bob::1220ffffffff';
const STREAM_TID = '#canton-streams:CantonStreams.Stream.DistributionStream:DistributionStreamRecord';
const CC = { admin: CC_ADMIN, id: 'Amulet' };

const ledger = {
  records: new Map(),
  allocations: new Map(),
  stuck: new Set(),
  fates: new Map(),
  updates: new Map(),
  onCancel: null,
  onRecordChoice: null,
  log: [],
  counter: 0,
};

function seedRecord(cid, overrides = {}) {
  const base = {
    streamId: `seed-${cid}`,
    operator: OPERATOR,
    payerAccount: { owner: PAYER, provider: null, id: '' },
    instrumentId: CC,
    grossAmountPerPeriod: '12.0000000000',
    periodSeconds: '600',
    startTime: new Date(Date.now() - 3_600_000).toISOString(),
    endTime: null,
    legs: [
      { legId: 'r1', receiver: { owner: ALICE, provider: null, id: '' }, rule: { tag: 'FixedAmountPerPeriod', value: { amount: '5.0000000000' } } },
      { legId: 'r2', receiver: { owner: BOB, provider: null, id: '' }, rule: { tag: 'FixedAmountPerPeriod', value: { amount: '7.0000000000' } } },
    ],
    fundingMode: 'EscrowFunding',
    totalFunded: '24.0000000000',
    totalGrossSettled: '0.0000000000',
    fundingCount: '1',
    settlementCount: '0',
    currentAllocationCid: `${cid}-payer-alloc`,
    originalAllocationId: null,
    lastFundingId: `seed-${cid}:funding:1`,
    lastSettlementId: null,
    fundingIds: [`seed-${cid}:funding:1`],
    settlementIds: [],
    recipientAuthorizations: [
      { receiver: { owner: ALICE, provider: null, id: '' }, authorizationId: 'auth-a', allocationCid: `${cid}-alice-alloc` },
      { receiver: { owner: BOB, provider: null, id: '' }, authorizationId: 'auth-b', allocationCid: `${cid}-bob-alloc` },
    ],
    recipientAuthorizationIds: ['auth-a', 'auth-b'],
    currentSettlementDeadline: new Date(Date.now() + 86_400_000).toISOString(),
    status: 'DistributionActive',
    observers: [],
  };
  ledger.records.set(cid, { ...base, ...overrides });
}

function seedAllocation(cid, streamId, authorizer, { runway = false, settlementId } = {}) {
  ledger.allocations.set(cid, {
    contractId: cid,
    interfaceViews: [
      {
        viewValue: {
          settlement: { id: settlementId ?? `${streamId}:funding:1`, meta: { values: { 'cantonstreams.dev/stream-id': streamId } } },
          allocation: {
            authorizer: { owner: authorizer },
            nextIterationFunding: runway ? { Amulet: '12.0' } : {},
            meta: { values: {} },
          },
        },
      },
    ],
  });
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function handleSubmit(body) {
  const updateId = `update-${++ledger.counter}`;
  for (const command of body.commands ?? []) {
    if (command.CreateCommand) {
      const cid = `record-${ledger.counter}`;
      ledger.records.set(cid, { ...command.CreateCommand.createArguments });
      ledger.log.push({ kind: 'create', cid, args: command.CreateCommand.createArguments });
      continue;
    }
    const exercise = command.ExerciseCommand;
    ledger.log.push({ kind: 'exercise', choice: exercise.choice, contractId: exercise.contractId, args: exercise.choiceArgument, commandId: body.commandId });
    if (exercise.choice === 'CancelDistribution' && ledger.onRecordChoice?.(exercise.contractId)) {
      ledger.log.pop();
      return { error: { code: 'LOCAL_VERDICT_INACTIVE_CONTRACTS', cause: 'archived by a concurrent cancel' } };
    }
    if (exercise.choice === 'Allocation_Cancel' && ledger.onCancel?.(exercise.contractId)) {
      ledger.log.pop();
      return { error: { code: 'CONTRACT_NOT_FOUND', cause: 'consumed by a concurrent settlement' } };
    }
    if (exercise.choice === 'Allocation_Cancel' && !ledger.stuck.has(exercise.contractId)) {
      ledger.allocations.delete(exercise.contractId);
    }
    if (exercise.choice === 'RecordDistributionSettlement') {
      const previous = ledger.records.get(exercise.contractId);
      ledger.records.delete(exercise.contractId);
      ledger.records.set(`${exercise.contractId}-s${ledger.counter}`, {
        ...previous,
        settlementCount: String(Number(previous.settlementCount) + 1),
        currentAllocationCid: exercise.choiceArgument.newAllocationCid ?? null,
        recipientAuthorizations: exercise.choiceArgument.newRecipientAuthorizations ?? [],
      });
    }
    if (exercise.choice === 'CancelDistribution') {
      ledger.records.get(exercise.contractId).status = 'DistributionCancelled';
    }
  }
  return { updateId };
}

function handleLedger(req, res, body) {
  if (req.url === '/v2/state/ledger-end') return json(res, 200, { offset: 100 });
  if (req.url === '/v2/state/active-contracts') {
    const filter = Object.values(body.eventFormat.filtersByParty)[0].cumulative[0].identifierFilter;
    if (filter.TemplateFilter) {
      return json(res, 200, [...ledger.records.entries()].map(([contractId, createArgument]) => ({
        contractEntry: { JsActiveContract: { createdEvent: { contractId, templateId: STREAM_TID, createArgument } } },
      })));
    }
    return json(res, 200, [...ledger.allocations.values()].map((createdEvent) => ({
      contractEntry: { JsActiveContract: { createdEvent } },
    })));
  }
  if (req.url === '/v2/commands/submit-and-wait') {
    const result = handleSubmit(body);
    return result.error ? json(res, 409, result.error) : json(res, 200, result);
  }
  if (req.url === '/v2/events/events-by-contract-id') {
    const fate = ledger.fates.get(body.contractId);
    if (fate === 'archived') return json(res, 200, { created: {}, archived: { archivedEvent: { offset: 42 } } });
    if (ledger.allocations.has(body.contractId) || fate === 'live') return json(res, 200, { created: {} });
    return json(res, 404, { code: 'NOT_FOUND' });
  }
  if (req.url === '/v2/updates/update-by-id') {
    const update = [...ledger.updates.values()].find((candidate) => candidate.update?.Transaction?.value?.updateId === body.updateId);
    return update ? json(res, 200, update) : json(res, 404, { code: 'NOT_FOUND' });
  }
  if (req.url === '/v2/updates/update-by-offset') {
    const update = ledger.updates.get(String(body.offset));
    return update ? json(res, 200, update) : json(res, 404, { code: 'NOT_FOUND' });
  }
  if (req.url?.startsWith('/registry/allocations/v2/')) {
    ledger.log.push({ kind: 'registry', url: req.url });
    return json(res, 200, { choiceContextData: { values: {} }, disclosedContracts: [] });
  }
  return json(res, 404, { code: 'NOT_FOUND' });
}

const stub = createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => handleLedger(req, res, raw ? JSON.parse(raw) : {}));
});

async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

const { publicKey, privateKey } = await jose.generateKeyPair('RS256');
const workdir = mkdtempSync(join(tmpdir(), 'dist-routes-'));
const jwksPath = join(workdir, 'jwks.json');
writeFileSync(jwksPath, JSON.stringify({ keys: [{ ...(await jose.exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] }));

let proxy;
let proxyEnv;
let base;
let output = '';

before(async () => {
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const ledgerUrl = `http://127.0.0.1:${stub.address().port}`;
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  proxyEnv = {
    PATH: process.env.PATH,
    PROXY_PORT: String(port),
    PROXY_BIND_HOST: '127.0.0.1',
    PROXY_AUTH_MODE: 'jwt',
    PROXY_JWT_ISSUER: ISSUER,
    PROXY_JWT_AUDIENCE: AUDIENCE,
    PROXY_JWT_JWKS_FILE: jwksPath,
    PROXY_SERVICE_TOKEN: SERVICE_TOKEN,
    PROXY_ESCROW_OPERATOR: OPERATOR,
    PROXY_DISTRIBUTION_OPERATOR: OPERATOR,
    PROXY_DISTRIBUTION_MAX_PENDING_PER_PAYER: '2',
    PROXY_DISTRIBUTION_DAILY_CREATE_LIMIT: '5',
    PROXY_DISTRIBUTION_STATE_FILE: join(workdir, 'distribution-state.json'),
    PROXY_RATE_LIMIT_DISABLE: 'true',
    CANTON_JSON_API_URL: ledgerUrl,
    REGISTRY_API_URL: ledgerUrl,
    CC_ADMIN_PARTY: CC_ADMIN,
  };
  proxy = spawn(process.execPath, [fileURLToPath(new URL('../dist/index.js', import.meta.url))], {
    env: proxyEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proxy.stdout.on('data', (chunk) => (output += chunk));
  proxy.stderr.on('data', (chunk) => (output += chunk));
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`proxy did not start:\n${output}`);
});

after(async () => {
  if (proxy && proxy.exitCode === null) {
    const exited = new Promise((resolve) => proxy.once('exit', resolve));
    proxy.kill('SIGKILL');
    await exited;
  }
  stub.closeAllConnections();
  stub.close();
});

function tokenFor(party) {
  return new jose.SignJWT({ party })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
}

async function call(method, path, { party, service, body, headers = {} } = {}) {
  const auth = service ? SERVICE_TOKEN : party ? await tokenFor(party) : undefined;
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

function batch(overrides = {}) {
  const start = new Date(Date.now() + 60_000);
  return {
    instrumentId: CC,
    periodSeconds: 600,
    startTime: start.toISOString(),
    endTime: new Date(start.getTime() + 2 * 600_000).toISOString(),
    grossAmountPerPeriod: '999',
    legs: [
      { legId: 'x', receiver: { owner: ALICE }, rule: { type: 'fixed', amountPerPeriod: '0.25' } },
      { legId: 'y', receiver: { owner: BOB }, rule: { type: 'fixed', amountPerPeriod: '0.5' } },
    ],
    ...overrides,
  };
}

const creates = () => ledger.log.filter((entry) => entry.kind === 'create');

test('rejects a signed-in caller naming another party as payer', async () => {
  const res = await call('POST', '/api/distributions', {
    party: OTHER,
    body: batch({ payerAccount: { owner: PAYER } }),
  });
  assert.equal(res.status, 403);
  assert.equal(res.body.reason, 'role_mismatch');
  assert.equal(creates().length, 0);
});

test('rejects unauthenticated create', async () => {
  const res = await call('POST', '/api/distributions', { body: batch() });
  assert.equal(res.status, 401);
});

test('validates self-serve batches', async () => {
  const cases = [
    batch({ legs: [{ legId: 'x', receiver: { owner: ALICE }, rule: { type: 'percentage', basisPoints: 10000 } }] }),
    batch({ legs: [{ legId: 'x', receiver: { owner: PAYER }, rule: { type: 'fixed', amountPerPeriod: '1' } }] }),
    batch({ legs: [
      { legId: 'x', receiver: { owner: ALICE }, rule: { type: 'fixed', amountPerPeriod: '1' } },
      { legId: 'y', receiver: { owner: ALICE }, rule: { type: 'fixed', amountPerPeriod: '1' } },
    ] }),
    batch({ legs: [{ legId: 'x', receiver: { owner: ALICE }, rule: { type: 'fixed', amountPerPeriod: '0.00000000001' } }] }),
    batch({ periodSeconds: 60, endTime: undefined }),
    batch({ startTime: new Date(Date.now() - 3_600_000).toISOString() }),
    batch({ endTime: undefined }),
    { ...batch(), endTime: new Date(Date.parse(batch().startTime) + 900_000).toISOString() },
  ];
  for (const body of cases) {
    const res = await call('POST', '/api/distributions', { party: PAYER, body });
    assert.equal(res.status, 400, JSON.stringify(res.body));
  }
  assert.equal(creates().length, 0);
});

let firstStreamId;
let firstBody;

test('creates a batch with server-computed totals and fixed leg ids', async () => {
  firstBody = batch({ name: '  December   engineering payroll ' });
  const res = await call('POST', '/api/distributions', {
    party: PAYER,
    body: firstBody,
    headers: { 'Idempotency-Key': 'payroll-dec-1' },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.name, 'December engineering payroll');
  assert.equal(res.body.periods, 2);
  firstStreamId = res.body.streamId;
  const [created] = creates();
  assert.equal(created.args.streamId, firstStreamId);
  assert.equal(created.args.grossAmountPerPeriod, '0.7500000000');
  assert.equal(created.args.payerAccount.owner, PAYER);
  assert.deepEqual(created.args.legs.map((leg) => leg.legId), ['r1', 'r2']);
});

test('an idempotent retry returns the same batch without creating again', async () => {
  const res = await call('POST', '/api/distributions', {
    party: PAYER,
    body: firstBody,
    headers: { 'Idempotency-Key': 'payroll-dec-1' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.streamId, firstStreamId);
  assert.equal(res.body.existing, true);
  assert.equal(res.body.name, 'December engineering payroll');
  assert.equal(creates().length, 1);
});

test('reusing an idempotency key with different terms is a conflict', async () => {
  const changedAmount = {
    ...firstBody,
    legs: [firstBody.legs[0], { ...firstBody.legs[1], rule: { type: 'fixed', amountPerPeriod: '0.6' } }],
  };
  const changedRecipients = { ...firstBody, legs: [firstBody.legs[1], firstBody.legs[0]] };
  const changedSchedule = { ...firstBody, periodSeconds: 300, endTime: new Date(Date.parse(firstBody.startTime) + 4 * 300_000).toISOString() };
  const renamed = { ...firstBody, name: 'January payroll' };
  for (const body of [changedAmount, changedRecipients, changedSchedule, renamed]) {
    const res = await call('POST', '/api/distributions', {
      party: PAYER,
      body,
      headers: { 'Idempotency-Key': 'payroll-dec-1' },
    });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.reason, 'idempotency_key_reused');
  }
  assert.equal(creates().length, 1);
});

test('names are validated and shown to payer and recipients', async () => {
  for (const name of ['x'.repeat(81), 'Payroll <script>', 'bell\u0007name', 42]) {
    const res = await call('POST', '/api/distributions', { party: PAYER, body: batch({ name }) });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(res.body.reason, 'invalid_batch_stream');
  }
  const forPayer = await call('GET', `/api/distributions?streamId=${firstStreamId}`, { party: PAYER });
  assert.equal(forPayer.body[0].name, 'December engineering payroll');
  const forRecipient = await call('GET', `/api/distributions?streamId=${firstStreamId}`, { party: ALICE });
  assert.equal(forRecipient.body[0].name, 'December engineering payroll');
});

test('limits unfunded batches per payer', async () => {
  assert.equal((await call('POST', '/api/distributions', { party: PAYER, body: batch() })).status, 201);
  const res = await call('POST', '/api/distributions', { party: PAYER, body: batch() });
  assert.equal(res.status, 429);
  assert.equal(res.body.reason, 'batch_stream_pending_limit');
});

test('concurrent creates from one payer cannot exceed the pending limit', async () => {
  const party = 'p3::1220a0000003';
  const results = await Promise.all(
    [1, 2, 3].map((n) => call('POST', '/api/distributions', { party, body: batch(), headers: { 'Idempotency-Key': `burst-${n}` } })),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 201, 429]);
  assert.equal(results.find((r) => r.status === 429).body.reason, 'batch_stream_pending_limit');
});

test('concurrent creates cannot exceed the deployment-wide daily limit', async () => {
  const parties = ['p4::1220a0000004', 'p5::1220a0000005', 'p6::1220a0000006'];
  const results = await Promise.all(parties.map((party) => call('POST', '/api/distributions', { party, body: batch() })));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 429, 429]);
  assert.ok(results.filter((r) => r.status === 429).every((r) => r.body.reason === 'batch_stream_daily_limit'));
});

test('concurrent retries with one idempotency key create once', async () => {
  const before = creates().length;
  const results = await Promise.all(
    [1, 2].map(() => call('POST', '/api/distributions', { party: PAYER, body: firstBody, headers: { 'Idempotency-Key': 'payroll-dec-1' } })),
  );
  assert.deepEqual(results.map((r) => r.status), [200, 200]);
  assert.equal(creates().length, before);
});

test('a second proxy cannot share the distribution state file', async () => {
  const second = spawn(process.execPath, [fileURLToPath(new URL('../dist/index.js', import.meta.url))], {
    env: { ...proxyEnv, PROXY_PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  second.stdout.on('data', (chunk) => (output += chunk));
  second.stderr.on('data', (chunk) => (output += chunk));
  const code = await new Promise((resolve) => second.on('exit', resolve));
  assert.notEqual(code, 0);
  assert.match(output, /in use by process/);
});

test('the service token keeps the operator create path', async () => {
  const body = {
    ...batch(),
    payerAccount: { owner: PAYER },
    grossAmountPerPeriod: '0.75',
  };
  assert.equal((await call('POST', '/api/distributions', { service: true, body })).status, 201);
});

test('a recipient sees only its own leg', async () => {
  seedRecord('rec-privacy');
  const list = await call('GET', '/api/distributions?streamId=seed-rec-privacy', { party: ALICE });
  assert.equal(list.status, 200);
  assert.equal(list.body.length, 1);
  const view = list.body[0];
  assert.equal(view.viewerRole, 'recipient');
  assert.deepEqual(view.legs.map((leg) => leg.receiver.owner), [ALICE]);
  assert.equal(view.ownAmountPerPeriod, '5');
  for (const hidden of ['grossAmountPerPeriod', 'totalFunded', 'totalGrossSettled', 'currentAllocationCid', 'fundingIds', 'lastFundingId', 'settlementIds']) {
    assert.equal(view[hidden], undefined, hidden);
  }
  assert.ok(!JSON.stringify(view).includes(BOB));
  assert.ok(!JSON.stringify(view).includes('alloc'));

  const single = await call('GET', '/api/distributions/rec-privacy', { party: ALICE });
  assert.equal(single.status, 200);
  assert.ok(!JSON.stringify(single.body).includes(BOB));

  const payer = await call('GET', '/api/distributions/rec-privacy', { party: PAYER });
  assert.equal(payer.body.viewerRole, 'payer');
  assert.equal(payer.body.legs.length, 2);

  assert.equal((await call('GET', '/api/distributions/rec-privacy', { party: OTHER })).status, 403);
});

test('only the payer can cancel; allocations are released before the record', async () => {
  seedRecord('rec-cancel');
  for (const [cid, owner, runway] of [
    ['rec-cancel-payer-alloc', PAYER, true],
    ['rec-cancel-alice-alloc', ALICE, false],
    ['rec-cancel-bob-alloc', BOB, false],
  ]) {
    seedAllocation(cid, 'seed-rec-cancel', owner, { runway });
  }
  assert.equal((await call('POST', '/api/distributions/rec-cancel/cancel', { party: ALICE })).status, 403);

  const mark = ledger.log.length;
  const res = await call('POST', '/api/distributions/rec-cancel/cancel', { party: PAYER });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.released.length, 3);
  const steps = ledger.log.slice(mark).filter((entry) => entry.kind === 'exercise').map((entry) => entry.choice);
  assert.deepEqual(steps, ['Allocation_Cancel', 'Allocation_Cancel', 'Allocation_Cancel', 'CancelDistribution']);
  assert.equal(ledger.log.slice(mark).filter((entry) => entry.kind === 'registry').length, 3);
  assert.equal(ledger.records.get('rec-cancel').status, 'DistributionCancelled');
});

test('does not cancel the record while an allocation is still active', async () => {
  seedRecord('rec-stuck');
  seedAllocation('rec-stuck-payer-alloc', 'seed-rec-stuck', PAYER, { runway: true });
  ledger.stuck.add('rec-stuck-payer-alloc');
  const mark = ledger.log.length;
  const res = await call('POST', '/api/distributions/rec-stuck/cancel', { party: PAYER });
  assert.equal(res.status, 409);
  assert.equal(res.body.reason, 'allocation_release_incomplete');
  assert.ok(!ledger.log.slice(mark).some((entry) => entry.choice === 'CancelDistribution'));
  assert.equal(ledger.records.get('rec-stuck').status, 'DistributionActive');
});

test('prepare-settlement refuses a consumed allocation', async () => {
  seedRecord('rec-consumed');
  ledger.fates.set('rec-consumed-payer-alloc', 'archived');
  const res = await call('POST', '/api/distributions/rec-consumed/prepare-settlement', { service: true, body: {} });
  assert.equal(res.status, 409);
  assert.equal(res.body.reason, 'needs_reconcile');
});

test('reconcile records a settlement that committed but was never recorded', async () => {
  seedRecord('rec-crash');
  ledger.fates.set('rec-crash-payer-alloc', 'archived');
  ledger.updates.set('42', committedSettlement('rec-crash', 'settle-update-1'));
  seedAllocation('rec-crash-payer-next', 'seed-rec-crash', PAYER, { runway: true, settlementId: 'seed-rec-crash:funding:1' });
  seedAllocation('rec-crash-alice-next', 'seed-rec-crash', ALICE, { settlementId: 'seed-rec-crash:funding:1' });
  seedAllocation('rec-crash-bob-next', 'seed-rec-crash', BOB, { settlementId: 'seed-rec-crash:funding:1' });

  assert.equal((await call('POST', '/api/distributions/rec-crash/reconcile', { party: PAYER })).status, 403);
  const mark = ledger.log.length;
  const res = await call('POST', '/api/distributions/rec-crash/reconcile', { service: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.state, 'recorded');
  const recorded = ledger.log.slice(mark).find((entry) => entry.choice === 'RecordDistributionSettlement');
  assert.ok(recorded);
  assert.equal(recorded.args.settlementId, 'settle-update-1');
  assert.equal(recorded.args.newAllocationCid, 'rec-crash-payer-next');
  assert.deepEqual(
    recorded.args.newRecipientAuthorizations.map((auth) => auth.allocationCid),
    ['rec-crash-alice-next', 'rec-crash-bob-next'],
  );
  assert.equal(recorded.args.expectedSequence, '1');
});

function committedSettlement(cid, updateId, { sequence = 1, amounts = { r1: '5', r2: '7' }, delivered, exhausted = false } = {}) {
  const streamId = `seed-${cid}`;
  const legs = [
    { id: 'r1', owner: ALICE },
    { id: 'r2', owner: BOB },
  ];
  const allocations = [`${cid}-payer-alloc`, `${cid}-alice-alloc`, `${cid}-bob-alloc`];
  const next = exhausted ? [null, null, null] : [`${cid}-payer-next`, `${cid}-alice-next`, `${cid}-bob-next`];
  const account = (owner) => ({ owner, provider: null, id: '' });
  return {
    update: {
      Transaction: {
        value: {
          updateId,
          effectiveAt: new Date(Date.now() - 30_000).toISOString(),
          events: [
            {
              ExercisedEvent: {
                contractId: 'settlement-factory',
                choice: 'SettlementFactory_SettleBatch',
                consuming: false,
                choiceArgument: {
                  transferLegs: legs.map((leg) => ({
                    transferLegId: leg.id,
                    sender: account(PAYER),
                    receiver: account(leg.owner),
                    amount: `${amounts[leg.id]}.0000000000`,
                    instrumentId: 'Amulet',
                    meta: { values: {} },
                  })),
                  allocations: allocations.map((allocationCid) => ({ allocationCid })),
                  extraArgs: {
                    meta: {
                      values: {
                        'cantonstreams.dev/stream-id': streamId,
                        'cantonstreams.dev/settlement-sequence': String(sequence),
                      },
                    },
                  },
                },
                exerciseResult: {
                  allocationSettleResults: next.map((nextCid) => ({
                    output: { tag: 'AllocationResult_Settled', value: { nextIterationAllocationCid: nextCid } },
                  })),
                },
              },
            },
            ...allocations.map((contractId) => ({ ExercisedEvent: { contractId, choice: 'Archive', consuming: true } })),
            ...legs.map((leg) => ({
              CreatedEvent: {
                contractId: `${cid}-${leg.id}-holding`,
                templateId: '#splice-amulet:Splice.Amulet:Amulet',
                createArgument: { owner: leg.owner, amount: { initialAmount: `${(delivered ?? amounts)[leg.id]}.0000000000` } },
              },
            })),
            ...next.filter(Boolean).map((contractId) => ({
              CreatedEvent: { contractId, templateId: '#splice-amulet:Splice.AmuletAllocationV2:AmuletAllocationV2', createArgument: {} },
            })),
          ],
        },
      },
    },
  };
}

function seedRolled(prefix, streamId) {
  seedAllocation(`${prefix}-payer-next`, streamId, PAYER, { runway: true, settlementId: `${streamId}:funding:1` });
  seedAllocation(`${prefix}-alice-next`, streamId, ALICE, { settlementId: `${streamId}:funding:1` });
  seedAllocation(`${prefix}-bob-next`, streamId, BOB, { settlementId: `${streamId}:funding:1` });
}

function exercisesSince(mark) {
  return ledger.log.slice(mark).filter((entry) => entry.kind === 'exercise');
}

test('cancel records a settlement that committed just before it, then refunds the rest', async () => {
  seedRecord('rec-race1');
  ledger.fates.set('rec-race1-payer-alloc', 'archived');
  ledger.updates.set('42', committedSettlement('rec-race1', 'settle-race-1'));
  seedRolled('rec-race1', 'seed-rec-race1');
  const mark = ledger.log.length;
  const res = await call('POST', '/api/distributions/rec-race1/cancel', { party: PAYER });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.recordedSettlements, ['settle-race-1']);
  const steps = exercisesSince(mark);
  assert.deepEqual(steps.map((entry) => entry.choice), [
    'RecordDistributionSettlement',
    'Allocation_Cancel',
    'Allocation_Cancel',
    'Allocation_Cancel',
    'CancelDistribution',
  ]);
  assert.deepEqual(
    steps.filter((entry) => entry.choice === 'Allocation_Cancel').map((entry) => entry.contractId).sort(),
    ['rec-race1-alice-next', 'rec-race1-bob-next', 'rec-race1-payer-next'],
  );
  const closed = [...ledger.records.values()].find((record) => record.streamId === 'seed-rec-race1');
  assert.equal(closed.status, 'DistributionCancelled');
  assert.equal(closed.settlementCount, '1');
});

test('a settlement committing in the middle of a cancel is recorded before the refund', async () => {
  seedRecord('rec-race2');
  seedAllocation('rec-race2-payer-alloc', 'seed-rec-race2', PAYER, { runway: true });
  seedAllocation('rec-race2-alice-alloc', 'seed-rec-race2', ALICE);
  seedAllocation('rec-race2-bob-alloc', 'seed-rec-race2', BOB);
  let settled = false;
  ledger.onCancel = (cid) => {
    if (settled || cid !== 'rec-race2-payer-alloc') return false;
    settled = true;
    for (const consumed of ['rec-race2-payer-alloc', 'rec-race2-alice-alloc', 'rec-race2-bob-alloc']) {
      ledger.allocations.delete(consumed);
    }
    ledger.fates.set('rec-race2-payer-alloc', 'archived');
    ledger.updates.set('42', committedSettlement('rec-race2', 'settle-race-2'));
    seedRolled('rec-race2', 'seed-rec-race2');
    return true;
  };
  try {
    const mark = ledger.log.length;
    const res = await call('POST', '/api/distributions/rec-race2/cancel', { party: PAYER });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.recordedSettlements, ['settle-race-2']);
    const steps = exercisesSince(mark);
    const recordIndex = steps.findIndex((entry) => entry.choice === 'RecordDistributionSettlement');
    const cancelIndex = steps.findIndex((entry) => entry.choice === 'CancelDistribution');
    assert.ok(recordIndex >= 0 && cancelIndex > recordIndex);
    assert.deepEqual(
      steps.slice(recordIndex).filter((entry) => entry.choice === 'Allocation_Cancel').map((entry) => entry.contractId).sort(),
      ['rec-race2-alice-next', 'rec-race2-bob-next', 'rec-race2-payer-next'],
    );
    assert.ok(![...ledger.allocations.values()].some((allocation) => allocation.contractId.startsWith('rec-race2')));
    const closed = [...ledger.records.values()].find((record) => record.streamId === 'seed-rec-race2');
    assert.equal(closed.status, 'DistributionCancelled');
    assert.equal(closed.settlementCount, '1');
  } finally {
    ledger.onCancel = null;
  }
});

test('reconcile reports a record closed by a concurrent cancel instead of failing', async () => {
  seedRecord('rec-dup', { streamId: 'seed-rec-dup' });
  ledger.fates.set('rec-dup-payer-alloc', 'archived');
  ledger.updates.set('42', {
    update: {
      Transaction: {
        value: {
          updateId: 'cancel-update',
          events: [{ ExercisedEvent: { contractId: 'rec-dup-payer-alloc', choice: 'Allocation_Cancel', consuming: true } }],
        },
      },
    },
  });
  ledger.onRecordChoice = (contractId) => {
    if (contractId !== 'rec-dup') return false;
    const record = ledger.records.get('rec-dup');
    ledger.records.delete('rec-dup');
    ledger.records.set('rec-dup-closed', { ...record, status: 'DistributionCancelled' });
    return true;
  };
  try {
    const res = await call('POST', '/api/distributions/rec-dup/reconcile', { service: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.state, 'superseded');
    assert.equal(res.body.status, 'DistributionCancelled');
  } finally {
    ledger.onRecordChoice = null;
  }
});

test('record-settlement records only what the committed settlement proves', async () => {
  seedRecord('rec-verify');
  ledger.updates.set('51', committedSettlement('rec-verify', 'settle-verify-1'));
  const mark = ledger.log.length;
  const res = await call('POST', '/api/distributions/rec-verify/record-settlement', {
    service: true,
    body: { settlementId: 'settle-verify-1' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const recorded = ledger.log.slice(mark).find((entry) => entry.choice === 'RecordDistributionSettlement');
  assert.equal(recorded.args.newAllocationCid, 'rec-verify-payer-next');
  assert.deepEqual(
    recorded.args.newRecipientAuthorizations.map((auth) => auth.allocationCid),
    ['rec-verify-alice-next', 'rec-verify-bob-next'],
  );
  assert.equal(recorded.args.grossAmount, '12.0000000000');
});

test('record-settlement rejects a settlement that differs from the batch or the claim', async () => {
  const cases = [
    ['rec-wrong-amount', { amounts: { r1: '6', r2: '6' } }, {}, 'leg_mismatch'],
    ['rec-short-holding', { delivered: { r1: '5', r2: '6' } }, {}, 'holding_mismatch'],
    ['rec-wrong-seq', { sequence: 2 }, {}, 'sequence_mismatch'],
    ['rec-early-stop', { exhausted: true }, {}, 'replacement_mismatch'],
    ['rec-bad-claim', {}, { grossAmount: '13' }, 'settlement_mismatch'],
  ];
  for (const [cid, settlement, claim, expected] of cases) {
    seedRecord(cid);
    ledger.updates.set(`u-${cid}`, committedSettlement(cid, `settle-${cid}`, settlement));
    const mark = ledger.log.length;
    const res = await call('POST', `/api/distributions/${cid}/record-settlement`, {
      service: true,
      body: { settlementId: `settle-${cid}`, ...claim },
    });
    assert.equal(res.status, 409, `${cid}: ${JSON.stringify(res.body)}`);
    assert.ok(JSON.stringify(res.body).includes(expected), `${cid}: ${JSON.stringify(res.body)}`);
    assert.ok(!ledger.log.slice(mark).some((entry) => entry.choice === 'RecordDistributionSettlement'));
  }
});
