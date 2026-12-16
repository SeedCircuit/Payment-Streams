import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
  createArgs: new Map(),
  updates: new Map(),
  onCancel: null,
  onRecordChoice: null,
  failNext: null,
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

function applyExercise(exercise, commandId) {
  ledger.log.push({ kind: 'exercise', choice: exercise.choice, contractId: exercise.contractId, args: exercise.choiceArgument, commandId });
  if (exercise.choice === 'Allocation_Cancel') {
    if (!ledger.allocations.has(exercise.contractId)) {
      ledger.log.pop();
      return { code: 'CONTRACT_NOT_FOUND', cause: 'allocation not active' };
    }
    if (!ledger.stuck.has(exercise.contractId)) ledger.allocations.delete(exercise.contractId);
    return undefined;
  }
  if (exercise.templateId === STREAM_TID || exercise.choice.includes('Distribution')) {
    if (!ledger.records.has(exercise.contractId)) {
      ledger.log.pop();
      return { code: 'CONTRACT_NOT_FOUND', cause: 'record not active' };
    }
  }
  if (exercise.choice === 'RecordDistributionSettlement') {
    const previous = ledger.records.get(exercise.contractId);
    ledger.records.delete(exercise.contractId);
    const settled = Number(previous.totalGrossSettled ?? 0) + Number(exercise.choiceArgument.grossAmount ?? 0);
    ledger.records.set(`${exercise.contractId}-s${ledger.counter}`, {
      ...previous,
      settlementCount: String(Number(previous.settlementCount) + 1),
      totalGrossSettled: settled.toFixed(10),
      settlementIds: [exercise.choiceArgument.settlementId, ...(previous.settlementIds ?? [])],
      currentAllocationCid: exercise.choiceArgument.newAllocationCid ?? null,
      recipientAuthorizations: exercise.choiceArgument.newRecipientAuthorizations ?? [],
    });
  }
  const evolve = (patch) => {
    const previous = ledger.records.get(exercise.contractId);
    ledger.records.delete(exercise.contractId);
    ledger.records.set(`${exercise.contractId}-v${ledger.counter}`, { ...previous, ...patch(previous) });
  };
  if (exercise.choice === 'RecordDistributionFunding') {
    evolve((previous) => ({
      status: 'AwaitingRecipients',
      fundingCount: String(Number(previous.fundingCount) + 1),
      totalFunded: (Number(previous.totalFunded) + Number(exercise.choiceArgument.amount)).toFixed(10),
      lastFundingId: exercise.choiceArgument.fundingId,
      fundingIds: [exercise.choiceArgument.fundingId, ...(previous.fundingIds ?? [])],
      currentAllocationCid: exercise.choiceArgument.allocationCid,
      currentSettlementDeadline: exercise.choiceArgument.settlementDeadline,
    }));
  }
  if (exercise.choice === 'RecordDistributionRecipientAuthorization') {
    evolve((previous) => ({
      recipientAuthorizations: [
        ...previous.recipientAuthorizations,
        {
          receiver: exercise.choiceArgument.receiver,
          authorizationId: exercise.choiceArgument.authorizationId,
          allocationCid: exercise.choiceArgument.allocationCid,
        },
      ],
    }));
  }
  if (exercise.choice === 'ActivateDistribution' || exercise.choice === 'ResumeDistribution') {
    evolve(() => ({ status: 'DistributionActive' }));
  }
  if (exercise.choice === 'PauseDistribution') evolve(() => ({ status: 'DistributionPaused' }));
  if (exercise.choice === 'CancelDistribution') {
    ledger.records.get(exercise.contractId).status = 'DistributionCancelled';
  }
  return undefined;
}

function handleSubmit(body) {
  if (ledger.failNext?.(body)) {
    ledger.failNext = null;
    return { error: { code: 'INJECTED_FAILURE', cause: 'injected for a test' } };
  }
  for (const command of body.commands ?? []) {
    const exercise = command.ExerciseCommand;
    if (!exercise) continue;
    if (exercise.choice === 'CancelDistribution' && ledger.onRecordChoice?.(exercise.contractId)) {
      return { error: { code: 'LOCAL_VERDICT_INACTIVE_CONTRACTS', cause: 'archived by a concurrent cancel' } };
    }
    if (exercise.choice === 'Allocation_Cancel' && ledger.onCancel?.(exercise.contractId)) {
      return { error: { code: 'CONTRACT_NOT_FOUND', cause: 'consumed by a concurrent settlement' } };
    }
  }
  const updateId = `update-${++ledger.counter}`;
  const snapshot = {
    records: new Map([...ledger.records].map(([cid, record]) => [cid, structuredClone(record)])),
    allocations: new Map(ledger.allocations),
    log: ledger.log.length,
  };
  for (const [index, command] of (body.commands ?? []).entries()) {
    let error;
    if (command.CreateCommand || command.CreateAndExerciseCommand) {
      const create = command.CreateCommand ?? command.CreateAndExerciseCommand;
      const cid = index === 0 ? `record-${ledger.counter}` : `record-${ledger.counter}-${index}`;
      ledger.records.set(cid, { ...create.createArguments });
      ledger.log.push({ kind: 'create', cid, args: create.createArguments, commandId: body.commandId });
      if (command.CreateAndExerciseCommand) {
        error = applyExercise(
          { templateId: create.templateId, contractId: cid, choice: create.choice, choiceArgument: create.choiceArgument },
          body.commandId,
        );
      }
    } else {
      error = applyExercise(command.ExerciseCommand, body.commandId);
    }
    if (error) {
      ledger.records = snapshot.records;
      ledger.allocations = snapshot.allocations;
      ledger.log.length = snapshot.log;
      return { error };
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
    const createArgument = ledger.createArgs.get(body.contractId);
    const created = createArgument ? { createdEvent: { createArgument } } : {};
    if (fate === 'archived' || fate?.offset) {
      return json(res, 200, { created, archived: { archivedEvent: { offset: fate?.offset ?? 42 } } });
    }
    if (ledger.allocations.has(body.contractId) || fate === 'live') return json(res, 200, { created });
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
  if (req.url === '/registry/allocation-instruction/v2/allocation-factory' || req.url === '/registry/allocation/v2/settlement-factory') {
    ledger.log.push({ kind: 'factory', url: req.url, args: body.choiceArguments });
    return json(res, 200, { factoryId: 'factory-1', choiceContext: { choiceContextData: { values: {} }, disclosedContracts: [] } });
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
  await startProxy();
});

async function startProxy() {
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
}

async function restartProxy() {
  const exited = new Promise((resolve) => proxy.once('exit', resolve));
  proxy.kill('SIGKILL');
  await exited;
  await startProxy();
}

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
  firstStreamId = res.body.batchId;
  assert.equal(res.body.streamId, firstStreamId);
  const created = creates();
  assert.equal(created.length, 2);
  assert.deepEqual(created.map((entry) => entry.args.streamId), [`${firstStreamId}.r1`, `${firstStreamId}.r2`]);
  assert.deepEqual(created.map((entry) => entry.args.grossAmountPerPeriod), ['0.2500000000', '0.5000000000']);
  assert.ok(created.every((entry) => entry.args.payerAccount.owner === PAYER && entry.args.legs.length === 1));
  assert.deepEqual(created.map((entry) => entry.args.legs[0].legId), ['r1', 'r2']);
  assert.deepEqual(res.body.members.map((member) => member.receiver), [ALICE, BOB]);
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
  assert.equal(res.body.batchId, firstStreamId);
  assert.equal(res.body.members.length, 2);
  assert.equal(res.body.name, 'December engineering payroll');
  assert.equal(creates().length, 2);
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
  assert.equal(creates().length, 2);
});

test('names are validated and shown to payer and recipients', async () => {
  for (const name of ['x'.repeat(81), 'Payroll <script>', 'bell\u0007name', 42]) {
    const res = await call('POST', '/api/distributions', { party: PAYER, body: batch({ name }) });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(res.body.reason, 'invalid_batch_stream');
  }
  const forPayer = await call('GET', `/api/distributions?streamId=${firstStreamId}.r2`, { party: PAYER });
  assert.equal(forPayer.body[0].name, 'December engineering payroll');
  assert.equal(forPayer.body[0].batchId, firstStreamId);
  const forRecipient = await call('GET', `/api/distributions?streamId=${firstStreamId}.r1`, { party: ALICE });
  assert.equal(forRecipient.body[0].name, 'December engineering payroll');
  const notTheirs = await call('GET', `/api/distributions?streamId=${firstStreamId}.r2`, { party: ALICE });
  assert.deepEqual(notTheirs.body, []);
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

function seedMember(cid, batchId, legId, receiver, amount, { periods = 2, settled = 0, status = 'DistributionActive', authorized = true, startOffsetMs = -3_600_000 } = {}) {
  const streamId = `${batchId}.${legId}`;
  const fundingId = `${batchId}:funding:1`;
  const funded = status === 'AwaitingFunding' ? 0 : Number(amount) * periods;
  ledger.records.set(cid, {
    streamId,
    operator: OPERATOR,
    payerAccount: { owner: PAYER, provider: null, id: '' },
    instrumentId: CC,
    grossAmountPerPeriod: Number(amount).toFixed(10),
    periodSeconds: '600',
    startTime: new Date(Date.now() + startOffsetMs).toISOString(),
    endTime: new Date(Date.now() + startOffsetMs + periods * 600_000).toISOString(),
    legs: [{ legId, receiver: { owner: receiver, provider: null, id: '' }, rule: { tag: 'FixedAmountPerPeriod', value: { amount: Number(amount).toFixed(10) } } }],
    fundingMode: 'EscrowFunding',
    totalFunded: funded.toFixed(10),
    totalGrossSettled: (Number(amount) * settled).toFixed(10),
    fundingCount: status === 'AwaitingFunding' ? '0' : '1',
    settlementCount: String(settled),
    currentAllocationCid: status === 'AwaitingFunding' ? null : `${batchId}-head`,
    originalAllocationId: null,
    lastFundingId: status === 'AwaitingFunding' ? null : fundingId,
    lastSettlementId: null,
    fundingIds: status === 'AwaitingFunding' ? [] : [fundingId],
    settlementIds: [],
    recipientAuthorizations: authorized
      ? [{ receiver: { owner: receiver, provider: null, id: '' }, authorizationId: `${streamId}:receiver`, allocationCid: `${cid}-alloc` }]
      : [],
    recipientAuthorizationIds: authorized ? [`${streamId}:receiver`] : [],
    currentSettlementDeadline: new Date(Date.now() + 86_400_000).toISOString(),
    status,
    observers: [],
  });
  if (authorized) seedBatchAllocation(`${cid}-alloc`, batchId, receiver, { memberStreamId: streamId });
}

function seedBatchAllocation(cid, batchId, authorizer, { reserved, memberStreamId, fundedPeriods, deadline } = {}) {
  ledger.allocations.set(cid, {
    contractId: cid,
    interfaceViews: [
      {
        viewValue: {
          settlement: { id: `${batchId}:funding:1`, meta: { values: { 'cantonstreams.dev/batch-id': batchId } } },
          allocation: {
            authorizer: { owner: authorizer },
            nextIterationFunding: reserved ? { Amulet: reserved } : {},
            settlementDeadline: deadline ?? new Date(Date.now() + 86_400_000).toISOString(),
            meta: {
              values: {
                ...(memberStreamId ? { 'cantonstreams.dev/stream-id': memberStreamId } : {}),
                ...(fundedPeriods ? { 'cantonstreams.dev/funded-periods': String(fundedPeriods) } : {}),
              },
            },
          },
        },
      },
    ],
  });
}

function groupSettlement(updateId, batchId, legs, { periods, delivered = {}, payerNext = `${batchId}-head-next`, head = `${batchId}-head`, payerReturned, payerLocked } = {}) {
  const allocations = [{ allocationCid: head }, ...legs.map((leg) => ({ allocationCid: leg.allocationCid }))];
  const results = [
    { output: { tag: 'AllocationResult_Settled', value: { nextIterationAllocationCid: payerNext } } },
    ...legs.map((leg) => ({
      output: { tag: 'AllocationResult_Settled', value: { nextIterationAllocationCid: leg.continues ? `${leg.allocationCid}-next` : null } },
    })),
  ];
  const created = [
    ...(payerNext ? [{ CreatedEvent: { contractId: payerNext, templateId: 'pkg:Splice.AmuletAllocationV2:AmuletAllocationV2', createArgument: {} } }] : []),
    ...legs
      .filter((leg) => leg.continues)
      .map((leg) => ({ CreatedEvent: { contractId: `${leg.allocationCid}-next`, templateId: 'pkg:Splice.AmuletAllocationV2:AmuletAllocationV2', createArgument: {} } })),
    ...legs.map((leg) => ({
      CreatedEvent: {
        contractId: `${updateId}-${leg.legId}-coin`,
        templateId: 'pkg:Splice.Amulet:Amulet',
        createArgument: { owner: leg.receiver, amount: { initialAmount: delivered[leg.legId] ?? leg.amount } },
      },
    })),
    ...(payerReturned
      ? [{ CreatedEvent: { contractId: `${updateId}-change`, templateId: 'pkg:Splice.Amulet:Amulet', createArgument: { owner: PAYER, amount: { initialAmount: payerReturned } } } }]
      : []),
    ...(payerLocked
      ? [{ CreatedEvent: { contractId: `${updateId}-locked`, templateId: 'pkg:Splice.Amulet:LockedAmulet', createArgument: { amulet: { owner: PAYER, amount: { initialAmount: payerLocked } } } } }]
      : []),
  ];
  return {
    update: {
      Transaction: {
        value: {
          updateId,
          effectiveAt: new Date(Date.now() - 1000).toISOString(),
          events: [
            {
              ExercisedEvent: {
                contractId: 'factory-1',
                choice: 'SettlementFactory_SettleBatch',
                consuming: false,
                choiceArgument: {
                  settlement: { id: `${batchId}:funding:1`, meta: { values: { 'cantonstreams.dev/batch-id': batchId } } },
                  transferLegs: legs.map((leg) => ({
                    transferLegId: leg.legId,
                    sender: { owner: PAYER },
                    receiver: { owner: leg.receiver, id: '' },
                    amount: leg.amount,
                    instrumentId: 'Amulet',
                    meta: { values: { 'cantonstreams.dev/stream-id': `${batchId}.${leg.legId}` } },
                  })),
                  allocations,
                  extraArgs: {
                    meta: {
                      values: {
                        'cantonstreams.dev/batch-id': batchId,
                        'cantonstreams.dev/leg-periods': periods ?? legs.map((leg) => `${leg.legId}:${leg.sequence ?? 1}`).join(','),
                      },
                    },
                  },
                },
                exerciseResult: { allocationSettleResults: results },
              },
            },
            ...allocations.map((allocation) => ({ ExercisedEvent: { contractId: allocation.allocationCid, choice: 'Archive', consuming: true } })),
            ...created,
          ],
        },
      },
    },
  };
}

const memberOf = (streamId) => [...ledger.records.entries()].find(([, record]) => record.streamId === streamId);
const lastFactory = (suffix) => ledger.log.filter((entry) => entry.kind === 'factory' && entry.url.endsWith(suffix)).at(-1);

test('the payer funds a whole batch once and every recipient is recorded in one transaction', async () => {
  const batchId = firstStreamId;
  const deadline = new Date(Date.now() + 7 * 86_400_000).toISOString();
  const stranger = await call('POST', `/api/batches/${batchId}/prepare-funding`, {
    party: OTHER,
    body: { settlementDeadline: deadline, inputHoldingCids: ['holding-1'] },
  });
  assert.equal(stranger.status, 403);
  const partial = await call('POST', `/api/batches/${batchId}/prepare-funding`, {
    party: PAYER,
    body: { settlementDeadline: deadline, inputHoldingCids: ['holding-1'], periods: 1 },
  });
  assert.equal(partial.status, 400);
  assert.equal(partial.body.reason, 'full_funding_required');
  const prepared = await call('POST', `/api/batches/${batchId}/prepare-funding`, {
    party: PAYER,
    body: { settlementDeadline: deadline, inputHoldingCids: ['holding-1'] },
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  assert.equal(prepared.body.periods, 2);
  assert.equal(prepared.body.committedAmount, '1.5000000000');
  assert.deepEqual(prepared.body.members.map((member) => member.amount), ['0.5000000000', '1.0000000000']);
  const factory = lastFactory('/allocation-factory');
  assert.equal(factory.args.settlement.meta.values['cantonstreams.dev/batch-id'], batchId);
  assert.equal(factory.args.allocation.meta.values['cantonstreams.dev/funded-periods'], '2');
  seedBatchAllocation('first-batch-head', batchId, PAYER, { reserved: '1.5', fundedPeriods: 2, deadline });
  const mark = ledger.log.length;
  const recorded = await call('POST', `/api/batches/${batchId}/record-funding`, { service: true, body: {} });
  assert.equal(recorded.status, 200, JSON.stringify(recorded.body));
  const fundings = exercisesSince(mark).filter((entry) => entry.choice === 'RecordDistributionFunding');
  assert.deepEqual(fundings.map((entry) => entry.args.amount), ['0.5000000000', '1.0000000000']);
  assert.equal(new Set(fundings.map((entry) => entry.commandId)).size, 1);
  assert.ok(fundings.every((entry) => entry.args.allocationCid === 'first-batch-head'));
  const [aliceCid] = memberOf(`${batchId}.r1`);
  const auth = await call('POST', `/api/distributions/${aliceCid}/prepare-recipient-authorization`, {
    party: ALICE,
    body: { receiverAccount: { owner: ALICE, id: '' } },
  });
  assert.equal(auth.status, 200, JSON.stringify(auth.body));
  assert.equal(auth.body.authorizationId, `${batchId}.r1:receiver`);
  const authFactory = lastFactory('/allocation-factory');
  assert.equal(authFactory.args.settlement.meta.values['cantonstreams.dev/batch-id'], batchId);
  assert.equal(authFactory.args.settlement.id, `${batchId}:funding:1`);
  assert.equal(authFactory.args.allocation.transferLegSides[0].meta.values['cantonstreams.dev/stream-id'], `${batchId}.r1`);
});

test('a batch pays recipients who authorized without waiting for the others', async () => {
  seedMember('bp-1', 'b-pay', 'r1', ALICE, '5');
  seedMember('bp-2', 'b-pay', 'r2', BOB, '7', { status: 'AwaitingRecipients', authorized: false });
  seedBatchAllocation('b-pay-head', 'b-pay', PAYER, { reserved: '24' });
  const [legacyCid] = memberOf('b-pay.r1');
  const legacy = await call('POST', `/api/distributions/${legacyCid}/prepare-settlement`, { service: true, body: {} });
  assert.equal(legacy.status, 409);
  assert.equal(legacy.body.reason, 'use_batch_route');
  const res = await call('POST', '/api/batches/b-pay/prepare-settlement', { service: true, body: {} });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.payments.map((payment) => [payment.streamId, payment.sequence]), [['b-pay.r1', 1]]);
  const args = lastFactory('/settlement-factory').args;
  assert.equal(args.transferLegs.length, 1);
  assert.equal(args.transferLegs[0].receiver.owner, ALICE);
  assert.equal(args.transferLegs[0].meta.values['cantonstreams.dev/stream-id'], 'b-pay.r1');
  assert.equal(args.allocations[0].allocationCid, 'b-pay-head');
  assert.deepEqual(args.allocations[0].nextIterationFunding, { Amulet: '19.0000000000' });
  assert.equal(args.allocations[1].allocationCid, 'bp-1-alloc');
  assert.deepEqual(args.allocations[1].nextIterationFunding, {});
  assert.equal(args.extraArgs.meta.values['cantonstreams.dev/leg-periods'], 'r1:1');
});

test('a batch settlement is recorded per recipient only after the ledger proves it', async () => {
  const leg = { legId: 'r1', receiver: ALICE, amount: '5', allocationCid: 'bp-1-alloc', continues: true };
  const cases = [
    ['bad-amount', groupSettlement('upd-b-pay-x1', 'b-pay', [{ ...leg, amount: '6' }]), 'leg_mismatch'],
    ['bad-holding', groupSettlement('upd-b-pay-x2', 'b-pay', [leg], { delivered: { r1: '4' } }), 'holding_mismatch'],
    ['bad-period', groupSettlement('upd-b-pay-x3', 'b-pay', [leg], { periods: 'r1:2' }), 'sequence_mismatch'],
    ['bad-roll', groupSettlement('upd-b-pay-x4', 'b-pay', [{ ...leg, continues: false }]), 'replacement_mismatch'],
  ];
  for (const [key, update, check] of cases) {
    ledger.updates.set(key, update);
    const res = await call('POST', '/api/batches/b-pay/record-settlement', {
      service: true,
      body: { settlementId: update.update.Transaction.value.updateId },
    });
    assert.equal(res.status, 409, key);
    assert.equal(res.body.reason, 'settlement_unverified');
    assert.match(res.body.error, new RegExp(check));
  }
  ledger.updates.set('good', groupSettlement('upd-b-pay-1', 'b-pay', [leg]));
  const mark = ledger.log.length;
  const res = await call('POST', '/api/batches/b-pay/record-settlement', { service: true, body: { settlementId: 'upd-b-pay-1' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.recorded, ['b-pay.r1']);
  const [recorded] = exercisesSince(mark).filter((entry) => entry.choice === 'RecordDistributionSettlement');
  assert.equal(recorded.args.newAllocationCid, 'b-pay-head-next');
  assert.equal(recorded.args.newRecipientAuthorizations[0].allocationCid, 'bp-1-alloc-next');
  assert.equal(recorded.args.expectedSequence, '1');
  const again = await call('POST', '/api/batches/b-pay/record-settlement', { service: true, body: { settlementId: 'upd-b-pay-1' } });
  assert.deepEqual(again.body.recorded, []);
  assert.deepEqual(again.body.skipped, ['b-pay.r1']);
  assert.equal(memberOf('b-pay.r2')[1].status, 'AwaitingRecipients');
});

test('the payer can stop one recipient; the last one stopped refunds the reserve at once', async () => {
  seedMember('bs-1', 'b-stop', 'r1', ALICE, '5');
  seedMember('bs-2', 'b-stop', 'r2', BOB, '7', { status: 'AwaitingRecipients', authorized: false });
  seedBatchAllocation('b-stop-head', 'b-stop', PAYER, { reserved: '24' });
  const [bobCid] = memberOf('b-stop.r2');
  const byRecipient = await call('POST', `/api/distributions/${bobCid}/cancel`, { party: BOB, body: {} });
  assert.equal(byRecipient.status, 403);
  const mark = ledger.log.length;
  const first = await call('POST', `/api/distributions/${bobCid}/cancel`, { party: PAYER, body: {} });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.refund, 'next_payment');
  assert.equal(memberOf('b-stop.r2')[1].status, 'DistributionCancelled');
  assert.ok(ledger.allocations.has('b-stop-head'));
  assert.equal(memberOf('b-stop.r1')[1].status, 'DistributionActive');
  const [aliceCid] = memberOf('b-stop.r1');
  const second = await call('POST', `/api/distributions/${aliceCid}/cancel`, { party: PAYER, body: {} });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.refund, 'now');
  const cancelled = exercisesSince(mark).filter((entry) => entry.choice === 'Allocation_Cancel').map((entry) => entry.contractId);
  assert.deepEqual(cancelled.sort(), ['b-stop-head', 'bs-1-alloc']);
  assert.equal(ledger.allocations.has('b-stop-head'), false);
});

test('the payer can pause and resume one recipient', async () => {
  seedMember('bq-1', 'b-pause', 'r1', ALICE, '5');
  seedMember('bq-2', 'b-pause', 'r2', BOB, '7');
  seedBatchAllocation('b-pause-head', 'b-pause', PAYER, { reserved: '24' });
  let [cid] = memberOf('b-pause.r1');
  assert.equal((await call('POST', `/api/distributions/${cid}/pause`, { party: ALICE, body: {} })).status, 403);
  const paused = await call('POST', `/api/distributions/${cid}/pause`, { party: PAYER, body: {} });
  assert.equal(paused.status, 200, JSON.stringify(paused.body));
  assert.equal(memberOf('b-pause.r1')[1].status, 'DistributionPaused');
  assert.equal(memberOf('b-pause.r2')[1].status, 'DistributionActive');
  const plan = await call('POST', '/api/batches/b-pause/prepare-settlement', { service: true, body: {} });
  assert.deepEqual(plan.body.payments.map((payment) => payment.streamId), ['b-pause.r2']);
  assert.deepEqual(lastFactory('/settlement-factory').args.allocations[0].nextIterationFunding, { Amulet: '17.0000000000' });
  [cid] = memberOf('b-pause.r1');
  assert.equal((await call('POST', `/api/distributions/${cid}/pause`, { party: PAYER, body: {} })).status, 409);
  assert.equal((await call('POST', `/api/distributions/${cid}/resume`, { party: PAYER, body: {} })).status, 200);
  assert.equal(memberOf('b-pause.r1')[1].status, 'DistributionActive');
  const all = await call('POST', '/api/batches/b-pause/state', { party: PAYER, body: { action: 'pause' } });
  assert.deepEqual(all.body.updated.sort(), ['b-pause.r1', 'b-pause.r2']);
});

test('changing one recipient amount replaces it within the reserve', async () => {
  seedMember('bc-1', 'b-chg', 'r1', ALICE, '5', { periods: 4, settled: 1 });
  seedMember('bc-2', 'b-chg', 'r2', BOB, '7', { periods: 4, settled: 1 });
  seedBatchAllocation('b-chg-head', 'b-chg', PAYER, { reserved: '36' });
  const [aliceCid, alice] = memberOf('b-chg.r1');
  const tooMuch = await call('POST', `/api/distributions/${aliceCid}/change-amount`, { party: PAYER, body: { amountPerPeriod: '6' } });
  assert.equal(tooMuch.status, 409);
  assert.equal(tooMuch.body.reason, 'insufficient_reserve');
  const mark = ledger.log.length;
  const res = await call('POST', `/api/distributions/${aliceCid}/change-amount`, { party: PAYER, body: { amountPerPeriod: '4' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.newStreamId, 'b-chg.r1-2');
  assert.equal(res.body.periods, 3);
  assert.equal(res.body.startTime, new Date(Date.parse(alice.startTime) + 600_000).toISOString());
  const created = ledger.log.slice(mark).find((entry) => entry.kind === 'create');
  assert.equal(created.args.grossAmountPerPeriod, '4.0000000000');
  assert.equal(created.args.legs[0].legId, 'r1-2');
  const exercises = exercisesSince(mark);
  const cancel = exercises.find((entry) => entry.choice === 'CancelDistribution');
  assert.equal(cancel.contractId, aliceCid);
  assert.equal(cancel.commandId, created && exercises.find((entry) => entry.choice === 'CancelDistribution').commandId);
  assert.ok(exercises.some((entry) => entry.choice === 'Allocation_Cancel' && entry.contractId === 'bc-1-alloc'));
  const funding = exercises.find((entry) => entry.choice === 'RecordDistributionFunding');
  assert.equal(funding.args.amount, '12.0000000000');
  assert.equal(funding.args.allocationCid, 'b-chg-head');
  const listed = await call('GET', '/api/distributions', { party: PAYER });
  const old = listed.body.find((record) => record.streamId === 'b-chg.r1');
  const replacement = listed.body.find((record) => record.streamId === 'b-chg.r1-2');
  assert.equal(old.replacedBy, 'b-chg.r1-2');
  assert.equal(replacement.replaces, 'b-chg.r1');
  assert.equal(replacement.status, 'AwaitingRecipients');
});

test('reconcile records a batch payment that committed but was never recorded', async () => {
  seedMember('br-1', 'b-rec', 'r1', ALICE, '5');
  seedMember('br-2', 'b-rec', 'r2', BOB, '7');
  seedBatchAllocation('b-rec-head-next', 'b-rec', PAYER, { reserved: '14' });
  ledger.allocations.delete('br-1-alloc');
  ledger.allocations.delete('br-2-alloc');
  ledger.fates.set('br-1-alloc', 'archived');
  ledger.fates.set('br-2-alloc', 'archived');
  const legs = [
    { legId: 'r1', receiver: ALICE, amount: '5', allocationCid: 'br-1-alloc', continues: true },
    { legId: 'r2', receiver: BOB, amount: '7', allocationCid: 'br-2-alloc', continues: true },
  ];
  ledger.updates.set('42', groupSettlement('upd-b-rec-1', 'b-rec', legs));
  const res = await call('POST', '/api/batches/b-rec/reconcile', { service: true, body: {} });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.recorded.sort(), ['b-rec.r1', 'b-rec.r2']);
  assert.equal(memberOf('b-rec.r1')[1].settlementCount, '1');
  assert.equal(memberOf('b-rec.r2')[1].currentAllocationCid, 'b-rec-head-next');
  ledger.fates.delete('br-1-alloc');
  ledger.fates.delete('br-2-alloc');
});

test('cancelling a batch releases every allocation and closes every recipient', async () => {
  seedMember('bx-1', 'b-cancel', 'r1', ALICE, '5');
  seedMember('bx-2', 'b-cancel', 'r2', BOB, '7', { status: 'AwaitingRecipients', authorized: false });
  seedBatchAllocation('b-cancel-head', 'b-cancel', PAYER, { reserved: '24' });
  assert.equal((await call('POST', '/api/batches/b-cancel/cancel', { party: ALICE, body: {} })).status, 403);
  const res = await call('POST', '/api/batches/b-cancel/cancel', { party: PAYER, body: {} });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.released.sort(), ['b-cancel-head', 'bx-1-alloc']);
  assert.deepEqual(res.body.cancelled.sort(), ['b-cancel.r1', 'b-cancel.r2']);
  assert.equal(memberOf('b-cancel.r1')[1].status, 'DistributionCancelled');
  assert.equal(memberOf('b-cancel.r2')[1].status, 'DistributionCancelled');
});

test('an authorization recorded before a crash is activated by the next reconcile', async () => {
  seedMember('ba-1', 'b-act', 'r1', ALICE, '5', { status: 'AwaitingRecipients', authorized: true });
  seedMember('ba-2', 'b-act', 'r2', BOB, '7', { status: 'AwaitingRecipients', authorized: false });
  seedBatchAllocation('b-act-head', 'b-act', PAYER, { reserved: '24' });
  const res = await call('POST', '/api/batches/b-act/reconcile', { service: true, body: {} });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.activated, ['b-act.r1']);
  assert.equal(memberOf('b-act.r1')[1].status, 'DistributionActive');
  assert.equal(memberOf('b-act.r2')[1].status, 'AwaitingRecipients');
  seedBatchAllocation('ba-2-alloc', 'b-act', BOB, { memberStreamId: 'b-act.r2' });
  const [bobCid] = memberOf('b-act.r2');
  const recorded = await call('POST', `/api/distributions/${bobCid}/record-recipient-authorization`, {
    service: true,
    body: { receiverAccount: { owner: BOB, id: '' }, authorizationId: 'b-act.r2:receiver', allocationCid: 'ba-2-alloc' },
  });
  assert.equal(recorded.status, 200, JSON.stringify(recorded.body));
  assert.equal(recorded.body.activated, true);
  assert.equal(memberOf('b-act.r2')[1].status, 'DistributionActive');
});

test('stopping a recipient releases its authorization and closes it in one transaction', async () => {
  seedMember('bt-1', 'b-atom', 'r1', ALICE, '5');
  seedMember('bt-2', 'b-atom', 'r2', BOB, '7');
  seedBatchAllocation('b-atom-head', 'b-atom', PAYER, { reserved: '24' });
  const [aliceCid] = memberOf('b-atom.r1');
  let attempts = 0;
  ledger.failNext = (body) => body.commands.some((command) => command.ExerciseCommand?.choice === 'CancelDistribution') && ++attempts === 1;
  const mark = ledger.log.length;
  const res = await call('POST', `/api/distributions/${aliceCid}/cancel`, { party: PAYER, body: {} });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.refund, 'next_payment');
  const steps = exercisesSince(mark);
  assert.deepEqual(steps.map((entry) => entry.choice), ['Allocation_Cancel', 'CancelDistribution']);
  assert.equal(new Set(steps.map((entry) => entry.commandId)).size, 1);
  assert.equal(ledger.allocations.has('bt-1-alloc'), false);
  assert.equal(memberOf('b-atom.r1')[1].status, 'DistributionCancelled');
  const again = await call('POST', `/api/distributions/${memberOf('b-atom.r1')[0]}/cancel`, { party: PAYER, body: {} });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.alreadyStopped, true);
});

test('a stopped recipient whose authorization outlived the record is released on retry', async () => {
  seedMember('bo-1', 'b-orph', 'r1', ALICE, '5', { status: 'DistributionCancelled', authorized: false });
  seedMember('bo-2', 'b-orph', 'r2', BOB, '7');
  seedBatchAllocation('b-orph-head', 'b-orph', PAYER, { reserved: '14' });
  seedBatchAllocation('bo-1-left', 'b-orph', ALICE, { memberStreamId: 'b-orph.r1' });
  const res = await call('POST', `/api/distributions/${memberOf('b-orph.r1')[0]}/cancel`, { party: PAYER, body: {} });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.notEqual(res.body.alreadyStopped, true);
  assert.equal(ledger.allocations.has('bo-1-left'), false);
  assert.ok(ledger.allocations.has('b-orph-head'));
});

test('funds left after every recipient closed are released by reconcile', async () => {
  seedMember('bl-1', 'b-left', 'r1', ALICE, '5', { status: 'DistributionCancelled', authorized: false });
  seedMember('bl-2', 'b-left', 'r2', BOB, '7', { status: 'DistributionCancelled', authorized: false });
  seedBatchAllocation('b-left-head', 'b-left', PAYER, { reserved: '7' });
  const res = await call('POST', '/api/batches/b-left/reconcile', { service: true, body: {} });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.state, 'released');
  assert.equal(res.body.reason, 'nothing_left_to_pay');
  assert.equal(ledger.allocations.has('b-left-head'), false);
  const retry = await call('POST', '/api/batches/b-left/cancel', { party: PAYER, body: {} });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.deepEqual(retry.body.released, []);
});

test('a payment committing while a recipient is stopped is recorded first and the books balance', async () => {
  seedMember('bk-1', 'b-race', 'r1', ALICE, '5');
  seedMember('bk-2', 'b-race', 'r2', BOB, '7');
  seedBatchAllocation('b-race-head', 'b-race', PAYER, { reserved: '24' });
  let fired = false;
  ledger.onCancel = (cid) => {
    if (fired || cid !== 'bk-1-alloc') return false;
    fired = true;
    ledger.allocations.delete('b-race-head');
    ledger.allocations.delete('bk-1-alloc');
    seedBatchAllocation('b-race-head-next', 'b-race', PAYER, { reserved: '19' });
    seedBatchAllocation('bk-1-alloc-next', 'b-race', ALICE, { memberStreamId: 'b-race.r1' });
    ledger.fates.set('bk-1-alloc', 'archived');
    ledger.updates.set('42', groupSettlement('upd-b-race-1', 'b-race', [
      { legId: 'r1', receiver: ALICE, amount: '5', allocationCid: 'bk-1-alloc', continues: true },
    ], { payerNext: 'b-race-head-next' }));
    return true;
  };
  try {
    const res = await call('POST', `/api/distributions/${memberOf('b-race.r1')[0]}/cancel`, { party: PAYER, body: {} });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const alice = memberOf('b-race.r1')[1];
    assert.equal(alice.status, 'DistributionCancelled');
    assert.equal(alice.settlementCount, '1');
    assert.equal(ledger.allocations.has('bk-1-alloc-next'), false);
    const books = await call('GET', '/api/batches/b-race/accounting', { party: PAYER });
    assert.equal(books.status, 200, JSON.stringify(books.body));
    assert.deepEqual(
      [books.body.funded, books.body.paid, books.body.reserved, books.body.owedToRecipients, books.body.awaitingRefund, books.body.consistent],
      ['24.0000000000', '5.0000000000', '19.0000000000', '14.0000000000', '5.0000000000', true],
    );
    const stranger = await call('GET', '/api/batches/b-race/accounting', { party: ALICE });
    assert.equal(stranger.status, 403);
  } finally {
    ledger.onCancel = null;
    ledger.fates.delete('bk-1-alloc');
  }
});

test('a verified payment to a closed recipient is reported, not silently skipped', async () => {
  seedMember('bu-1', 'b-unrec', 'r1', ALICE, '5', { status: 'DistributionCancelled' });
  seedMember('bu-2', 'b-unrec', 'r2', BOB, '7');
  ledger.updates.set('unrec', groupSettlement('upd-b-unrec-1', 'b-unrec', [
    { legId: 'r1', receiver: ALICE, amount: '5', allocationCid: 'bu-1-alloc', continues: true },
    { legId: 'r2', receiver: BOB, amount: '7', allocationCid: 'bu-2-alloc', continues: true },
  ]));
  const res = await call('POST', '/api/batches/b-unrec/record-settlement', { service: true, body: { settlementId: 'upd-b-unrec-1' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.recorded, ['b-unrec.r2']);
  assert.deepEqual(res.body.unrecordable, ['b-unrec.r1']);
});

test('a pause interrupted by a crash while recording is restored by reconcile', async () => {
  seedMember('bh-1', 'b-hold', 'r1', ALICE, '5', { status: 'DistributionPaused' });
  seedBatchAllocation('b-hold-head', 'b-hold', PAYER, { reserved: '10' });
  ledger.updates.set('hold', groupSettlement('upd-b-hold-1', 'b-hold', [
    { legId: 'r1', receiver: ALICE, amount: '5', allocationCid: 'bh-1-alloc', continues: true },
  ], { payerNext: 'b-hold-head-next' }));
  ledger.failNext = (body) => body.commands.some((command) => command.ExerciseCommand?.choice === 'RecordDistributionSettlement');
  const crashed = await call('POST', '/api/batches/b-hold/record-settlement', { service: true, body: { settlementId: 'upd-b-hold-1' } });
  assert.equal(crashed.status, 500);
  assert.equal(memberOf('b-hold.r1')[1].status, 'DistributionActive');
  ledger.allocations.delete('bh-1-alloc');
  ledger.allocations.delete('b-hold-head');
  seedBatchAllocation('b-hold-head-next', 'b-hold', PAYER, { reserved: '5' });
  seedBatchAllocation('bh-1-alloc-next', 'b-hold', ALICE, { memberStreamId: 'b-hold.r1' });
  ledger.fates.set('bh-1-alloc', 'archived');
  ledger.updates.set('42', ledger.updates.get('hold'));
  try {
    const res = await call('POST', '/api/batches/b-hold/reconcile', { service: true, body: {} });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.recorded, ['b-hold.r1']);
    assert.deepEqual(res.body.repaused, ['b-hold.r1']);
    const member = memberOf('b-hold.r1')[1];
    assert.equal(member.status, 'DistributionPaused');
    assert.equal(member.settlementCount, '1');
  } finally {
    ledger.fates.delete('bh-1-alloc');
  }
});

test('changing an amount is one transaction and waits for an in-flight payment', async () => {
  seedMember('bz-1', 'b-chg2', 'r1', ALICE, '5', { periods: 3, settled: 1 });
  seedMember('bz-2', 'b-chg2', 'r2', BOB, '7', { periods: 3, settled: 1 });
  seedBatchAllocation('b-chg2-head', 'b-chg2', PAYER, { reserved: '24' });
  const prepared = await call('POST', '/api/batches/b-chg2/prepare-settlement', { service: true, body: {} });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  const [aliceCid] = memberOf('b-chg2.r1');
  const busy = await call('POST', `/api/distributions/${aliceCid}/change-amount`, { party: PAYER, body: { amountPerPeriod: '4' } });
  assert.equal(busy.status, 409);
  assert.equal(busy.body.reason, 'settlement_in_progress');
  ledger.allocations.delete('b-chg2-head');
  seedBatchAllocation('b-chg2-head-2', 'b-chg2', PAYER, { reserved: '24' });
  let attempts = 0;
  ledger.failNext = (body) => body.commands.some((command) => command.CreateAndExerciseCommand) && ++attempts === 1;
  const mark = ledger.log.length;
  const res = await call('POST', `/api/distributions/${aliceCid}/change-amount`, { party: PAYER, body: { amountPerPeriod: '4' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const entries = ledger.log.slice(mark).filter((entry) => entry.kind === 'exercise' || entry.kind === 'create');
  assert.deepEqual(entries.map((entry) => entry.choice ?? entry.kind), ['Allocation_Cancel', 'CancelDistribution', 'create', 'RecordDistributionFunding']);
  assert.equal(new Set(entries.map((entry) => entry.commandId)).size, 1);
  const replacement = memberOf('b-chg2.r1-2')[1];
  assert.equal(replacement.status, 'AwaitingRecipients');
  assert.equal(replacement.totalFunded, '8.0000000000');
  assert.equal(replacement.currentAllocationCid, 'b-chg2-head-2');
  const books = await call('GET', '/api/batches/b-chg2/accounting', { service: true });
  assert.equal(books.body.consistent, true);
  assert.equal(books.body.owedToRecipients, '22.0000000000');
});

function patchMember(streamId, fields) {
  const [cid, record] = memberOf(streamId);
  ledger.records.set(cid, { ...record, ...fields });
}

test('accounting traces payments and refunds through the ledger and flags what the records miss', async () => {
  seedMember('bv-1', 'b-ver', 'r1', ALICE, '5', { authorized: false });
  seedMember('bv-2', 'b-ver', 'r2', BOB, '7', { authorized: false });
  patchMember('b-ver.r1', {
    status: 'DistributionCompleted', settlementCount: '2', totalGrossSettled: '10.0000000000', currentAllocationCid: null, originalAllocationId: 'b-ver-head',
  });
  patchMember('b-ver.r2', {
    status: 'DistributionCancelled', settlementCount: '1', totalGrossSettled: '7.0000000000', currentAllocationCid: null, originalAllocationId: 'b-ver-head',
  });
  ledger.createArgs.set('b-ver-head', { allocation: { nextIterationFunding: { Amulet: '24.0000000000' } } });
  ledger.fates.set('b-ver-head', { offset: '101' });
  ledger.fates.set('b-ver-head-2', { offset: '102' });
  ledger.updates.set('101', groupSettlement('upd-b-ver-1', 'b-ver', [
    { legId: 'r1', receiver: ALICE, amount: '5', allocationCid: 'bv-1-alloc', continues: true },
    { legId: 'r2', receiver: BOB, amount: '7', allocationCid: 'bv-2-alloc', continues: true },
  ], { payerNext: 'b-ver-head-2', payerLocked: '12' }));
  ledger.updates.set('102', groupSettlement('upd-b-ver-2', 'b-ver', [
    { legId: 'r1', receiver: ALICE, amount: '5', allocationCid: 'bv-1-alloc-next', sequence: 2 },
  ], { head: 'b-ver-head-2', payerNext: null, payerReturned: '7' }));
  try {
    const books = await call('GET', '/api/batches/b-ver/accounting', { service: true });
    assert.equal(books.status, 200, JSON.stringify(books.body));
    assert.deepEqual(books.body.refunded, { calculated: '7.0000000000', verified: '7.0000000000' });
    assert.equal(books.body.verification.status, 'verified');
    assert.deepEqual(
      [books.body.verification.funded, books.body.verification.paid, books.body.verification.reserved],
      ['24.0000000000', '17.0000000000', '0.0000000000'],
    );
    assert.deepEqual(books.body.verification.transactions.map((step) => [step.kind, step.paid, step.refunded]), [
      ['settlement', '12.0000000000', '0.0000000000'],
      ['settlement', '5.0000000000', '7.0000000000'],
    ]);
    assert.deepEqual(books.body.verification.discrepancies, []);
    assert.equal(books.body.reconciled, true);

    patchMember('b-ver.r1', { settlementCount: '1', totalGrossSettled: '5.0000000000' });
    const missed = await call('GET', '/api/batches/b-ver/accounting', { service: true });
    assert.equal(missed.body.reconciled, false);
    assert.deepEqual(missed.body.refunded, { calculated: '12.0000000000', verified: '7.0000000000' });
    assert.ok(missed.body.verification.discrepancies.some((entry) => entry.streamId === 'b-ver.r1' && entry.recorded === '5.0000000000' && entry.ledger === '10.0000000000'));
    assert.ok(missed.body.verification.discrepancies.some((entry) => entry.field === 'refunded'));
  } finally {
    for (const cid of ['b-ver-head', 'b-ver-head-2']) ledger.fates.delete(cid);
    ledger.updates.delete('101');
    ledger.updates.delete('102');
  }
});

test('a payment to a closed recipient opens an incident that survives a restart until it is resolved', async () => {
  seedMember('bi-1', 'b-inc', 'r1', ALICE, '5', { status: 'DistributionCancelled' });
  seedMember('bi-2', 'b-inc', 'r2', BOB, '7');
  seedBatchAllocation('b-inc-head', 'b-inc', PAYER, { reserved: '14' });
  ledger.updates.set('inc', groupSettlement('upd-b-inc-1', 'b-inc', [
    { legId: 'r1', receiver: ALICE, amount: '5', allocationCid: 'bi-1-alloc', continues: true },
    { legId: 'r2', receiver: BOB, amount: '7', allocationCid: 'bi-2-alloc', continues: true },
  ]));
  const recorded = await call('POST', '/api/batches/b-inc/record-settlement', { service: true, body: { settlementId: 'upd-b-inc-1' } });
  assert.equal(recorded.status, 200, JSON.stringify(recorded.body));
  assert.deepEqual(recorded.body.unrecordable, ['b-inc.r1']);
  ledger.allocations.delete('b-inc-head');
  ledger.allocations.delete('bi-2-alloc');
  seedBatchAllocation('b-inc-head-next', 'b-inc', PAYER, { reserved: '7' });
  seedBatchAllocation('bi-2-alloc-next', 'b-inc', BOB, { memberStreamId: 'b-inc.r2' });
  await restartProxy();
  const id = 'b-inc:upd-b-inc-1:unrecordable_payment';
  const listed = await call('GET', '/api/batches/incidents', { service: true });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(listed.body.find((incident) => incident.id === id)?.streamIds, ['b-inc.r1']);
  assert.equal((await call('GET', '/api/batches/incidents', { party: PAYER })).status, 403);
  const reconciled = await call('POST', '/api/batches/b-inc/reconcile', { service: true, body: {} });
  assert.equal(reconciled.status, 200, JSON.stringify(reconciled.body));
  assert.deepEqual(reconciled.body.incidents, [id]);
  const books = await call('GET', '/api/batches/b-inc/accounting', { service: true });
  assert.equal(books.body.incidents.length, 1);
  assert.equal(books.body.reconciled, false);
  const path = `/api/batches/b-inc/incidents/${encodeURIComponent(id)}/resolve`;
  assert.equal((await call('POST', path, { party: PAYER, body: { resolution: 'checked' } })).status, 403);
  assert.equal((await call('POST', path, { service: true, body: {} })).status, 400);
  const resolved = await call('POST', path, { service: true, body: { resolution: 'Recipient confirmed the extra payment; payer settled off-ledger' } });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
  assert.ok(resolved.body.resolvedAt);
  assert.equal((await call('GET', '/api/batches/incidents', { service: true })).body.some((incident) => incident.id === id), false);
  assert.equal((await call('GET', '/api/batches/b-inc/accounting', { service: true })).body.incidents.length, 0);
});

test('a prepared payment still blocks amount changes after a restart until its outcome is known', async () => {
  seedMember('bp-1', 'b-pend', 'r1', ALICE, '5', { periods: 3, settled: 1 });
  seedMember('bp-2', 'b-pend', 'r2', BOB, '7', { periods: 3, settled: 1 });
  seedBatchAllocation('b-pend-head', 'b-pend', PAYER, { reserved: '24' });
  const prepared = await call('POST', '/api/batches/b-pend/prepare-settlement', { service: true, body: {} });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  await restartProxy();
  const [aliceCid] = memberOf('b-pend.r1');
  const busy = await call('POST', `/api/distributions/${aliceCid}/change-amount`, { party: PAYER, body: { amountPerPeriod: '4' } });
  assert.equal(busy.status, 409);
  assert.equal(busy.body.reason, 'settlement_in_progress');
  const rejected = (body, opts = { service: true }) => call('POST', '/api/batches/b-pend/settlement-rejected', { ...opts, body });
  assert.equal((await rejected({ allocationCid: 'b-pend-head' }, { party: PAYER })).status, 403);
  assert.deepEqual((await rejected({ allocationCid: 'other' })).body, { cleared: false });
  assert.deepEqual((await rejected({ allocationCid: 'b-pend-head' })).body, { cleared: true });
  const changed = await call('POST', `/api/distributions/${aliceCid}/change-amount`, { party: PAYER, body: { amountPerPeriod: '4' } });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
});

test('amount changes can be turned off for a deployment', async () => {
  seedMember('bd-1', 'b-off', 'r1', ALICE, '5', { periods: 3, settled: 1 });
  seedBatchAllocation('b-off-head', 'b-off', PAYER, { reserved: '10' });
  proxyEnv.PROXY_BATCH_AMOUNT_CHANGES = 'disabled';
  await restartProxy();
  try {
    const res = await call('POST', `/api/distributions/${memberOf('b-off.r1')[0]}/change-amount`, { party: PAYER, body: { amountPerPeriod: '4' } });
    assert.equal(res.status, 409);
    assert.equal(res.body.reason, 'amount_changes_disabled');
  } finally {
    delete proxyEnv.PROXY_BATCH_AMOUNT_CHANGES;
    await restartProxy();
  }
});

test('the shortest period is 5 minutes unless the deployment allows 1 minute', async () => {
  const payer = 'minute-payer::1220abcdef01';
  const minute = () => {
    const start = new Date(Date.now() + 60_000);
    return batch({ periodSeconds: 60, startTime: start.toISOString(), endTime: new Date(start.getTime() + 3 * 60_000).toISOString() });
  };
  const refused = await call('POST', '/api/distributions', { party: payer, body: minute() });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /every 5 minutes at the shortest and every 31 days at the longest/);
  proxyEnv.PROXY_BATCH_MIN_PERIOD_SECONDS = '60';
  const limit = proxyEnv.PROXY_DISTRIBUTION_DAILY_CREATE_LIMIT;
  proxyEnv.PROXY_DISTRIBUTION_DAILY_CREATE_LIMIT = '100';
  await restartProxy();
  try {
    const accepted = await call('POST', '/api/distributions', { party: payer, body: minute() });
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    assert.equal(accepted.body.periods, 3);
    const tooShort = await call('POST', '/api/distributions', { party: payer, body: batch({ periodSeconds: 30, endTime: undefined }) });
    assert.equal(tooShort.status, 400);
  } finally {
    delete proxyEnv.PROXY_BATCH_MIN_PERIOD_SECONDS;
    proxyEnv.PROXY_DISTRIBUTION_DAILY_CREATE_LIMIT = limit;
    await restartProxy();
  }
});

test('a schedule has at most 80 payments unless the deployment changes it', async () => {
  const payer = 'periods-payer::1220abcdef03';
  const schedule = (periods) => {
    const start = new Date(Date.now() + 60_000);
    return batch({ periodSeconds: 300, startTime: start.toISOString(), endTime: new Date(start.getTime() + periods * 300_000).toISOString() });
  };
  const limit = proxyEnv.PROXY_DISTRIBUTION_DAILY_CREATE_LIMIT;
  proxyEnv.PROXY_DISTRIBUTION_DAILY_CREATE_LIMIT = '100';
  await restartProxy();
  try {
    const tooMany = await call('POST', '/api/distributions', { party: payer, body: schedule(81) });
    assert.equal(tooMany.status, 400);
    assert.match(tooMany.body.error, /between 1 and 80/);
    const most = await call('POST', '/api/distributions', { party: payer, body: schedule(80) });
    assert.equal(most.status, 201, JSON.stringify(most.body));
    assert.equal(most.body.periods, 80);
    proxyEnv.PROXY_BATCH_MAX_PERIODS = '10';
    await restartProxy();
    const capped = await call('POST', '/api/distributions', { party: payer, body: schedule(11) });
    assert.equal(capped.status, 400);
    assert.match(capped.body.error, /between 1 and 10/);
  } finally {
    delete proxyEnv.PROXY_BATCH_MAX_PERIODS;
    proxyEnv.PROXY_DISTRIBUTION_DAILY_CREATE_LIMIT = limit;
    await restartProxy();
  }
});

test('a stream is a one-recipient reservation that keeps its kind across a restart', async () => {
  const payer = 'stream-payer::1220abcdef02';
  const limit = proxyEnv.PROXY_DISTRIBUTION_DAILY_CREATE_LIMIT;
  proxyEnv.PROXY_DISTRIBUTION_DAILY_CREATE_LIMIT = '100';
  await restartProxy();
  try {
    const two = await call('POST', '/api/distributions', { party: payer, body: batch({ kind: 'stream' }) });
    assert.equal(two.status, 400);
    assert.match(two.body.error, /exactly one recipient/);
    const unknown = await call('POST', '/api/distributions', { party: payer, body: batch({ kind: 'escrow' }) });
    assert.equal(unknown.status, 400);
    const single = batch({
      kind: 'stream',
      legs: [{ legId: 'x', receiver: { owner: ALICE }, rule: { type: 'fixed', amountPerPeriod: '0.25' } }],
    });
    const created = await call('POST', '/api/distributions', { party: payer, body: single, headers: { 'Idempotency-Key': 'stream-kind-1' } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.kind, 'stream');
    await restartProxy();
    const replay = await call('POST', '/api/distributions', { party: payer, body: single, headers: { 'Idempotency-Key': 'stream-kind-1' } });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.kind, 'stream');
    const seen = await call('GET', '/api/distributions', { party: ALICE });
    const mine = seen.body.filter((record) => record.batchId === created.body.batchId);
    assert.equal(mine.length, 1);
    assert.equal(mine[0].kind, 'stream');
    assert.equal(mine[0].fundedPeriods, 0);
    const asBatch = await call('POST', '/api/distributions', {
      party: payer,
      body: { ...single, kind: undefined },
      headers: { 'Idempotency-Key': 'stream-kind-1' },
    });
    assert.equal(asBatch.status, 409);
    const statePath = proxyEnv.PROXY_DISTRIBUTION_STATE_FILE;
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    delete state.layouts[created.body.batchId];
    writeFileSync(statePath, JSON.stringify(state));
    await restartProxy();
    const lost = await call('GET', '/api/distributions', { party: ALICE });
    assert.equal(lost.body.find((record) => record.batchId === created.body.batchId).kind, undefined);
    const restored = await call('POST', '/api/distributions', { party: payer, body: single, headers: { 'Idempotency-Key': 'stream-kind-1' } });
    assert.equal(restored.status, 200);
    assert.equal(restored.body.kind, 'stream');
    const again = await call('GET', '/api/distributions', { party: ALICE });
    assert.equal(again.body.find((record) => record.batchId === created.body.batchId).kind, 'stream');
    const batchCreated = await call('POST', '/api/distributions', { party: payer, body: batch() });
    const batchSeen = await call('GET', '/api/distributions', { party: payer });
    assert.ok(batchSeen.body.filter((record) => record.batchId === batchCreated.body.batchId).every((record) => record.kind === undefined));
  } finally {
    proxyEnv.PROXY_DISTRIBUTION_DAILY_CREATE_LIMIT = limit;
    await restartProxy();
  }
});
