/**
 * @canton-streams/proxy
 *
 * Thin REST proxy that bridges the browser dashboard to the Canton ledger.
 *
 * The SDK's gRPC transport requires Node.js (@grpc/grpc-js, node:path,
 * node:url). This proxy runs as a Node process, wraps the SDK, and
 * exposes a simple REST API that the browser dashboard consumes via fetch.
 *
 * Architecture:
 *   Browser (Dashboard) ──fetch──▶ Proxy (Express) ──gRPC──▶ Canton Participant
 *
 * Routes:
 *   GET    /api/stream-requests                      → listPendingStreamRequests
 *   GET    /api/streams                              → listStreams
 *   GET    /api/streams/:sender/:streamId             → getStream
 *   GET    /api/streams/:sender/:streamId/history     → getStreamHistory
 *   POST   /api/streams                              → createStream
 *   POST   /api/streams/:sender/:streamId/accept      → acceptStream
 *   POST   /api/streams/:sender/:streamId/withdraw    → withdraw
 *   POST   /api/streams/:sender/:streamId/cancel      → cancel
 *   POST   /api/streams/:sender/:streamId/mutual-cancel → mutualCancel
 *   POST   /api/streams/:sender/:streamId/renew       → renew
 *   POST   /api/streams/:sender/:streamId/finalize    → finalize (service-only)
 *   GET    /api/flows                                 → listFlows
 *   POST   /api/flows                                 → createFlow
 *   POST   /api/flows/:sender/:flowId/top-up          → topUpFlow
 *   POST   /api/flows/:sender/:flowId/withdraw        → withdrawFlow
 *   POST   /api/flows/:sender/:flowId/stop            → stopFlow
 *   GET    /api/policies                              → listPolicies
 *   POST   /api/policies/:contractId/revoke           → revokePolicy
 *   GET    /api/execution-logs                        → listExecutionLogs
 *
 * Environment variables:
 *   PROXY_PORT            — Port to listen on (default: 4000)
 *   CANTON_HOST           — Canton participant host (default: localhost)
 *   CANTON_PORT           — Canton participant port (default: 6865)
 *   CANTON_USE_TLS        — Whether to use TLS (default: false)
 *   PROXY_USER_PARTIES    — Comma-separated user-party allowlist (unset = open access)
 *   PROXY_SERVICE_PARTIES — Comma-separated service-party allowlist
 *   PROXY_SERVICE_TOKEN   — JWT for the escrow operator service account
 *   PROXY_ESCROW_OPERATOR — Party ID for the escrow operator
 */

import path from 'node:path';

import express from 'express';
import cors from 'cors';
import Decimal from 'decimal.js';
import {
  CantonStreamsClient,
  validateTemplateRegistry,
  createDefaultOrchestrator,
  createLogger,
  TEMPLATE_TOKEN_STANDARD_ACCEPTED_REQUEST,
  validateDistribution,
} from '@canton-streams/sdk';
import type {
  ClientConfig,
  StreamFilter,
  PendingStreamRequestFilter,
  CreateStreamParams,
  CreateFlowParams,
  FlowFilter,
  RenewParams,
  DistributionLeg,
  AccountV2,
  InstrumentIdV2,
  DistributionFundingMode,
} from '@canton-streams/sdk';
import { AssetType, VestingMode, SettlementMode } from '@canton-streams/sdk';

/** Module-level structured logger for proxy operations. */
const logger = createLogger('proxy', (process.env['LOG_LEVEL'] as any) ?? 'info');

/** Shared settlement orchestrator — stateless, safe to reuse across requests. */
const orchestrator = createDefaultOrchestrator();
import {
  type Action,
  type AuthConfig,
  type AuthResult,
  AuthError,
  parseAuthConfig,
  assertAuthConfigSafe,
  authorizeRequest,
  getRequiredRole,
  enforceRole,
  isServiceTokenRequest,
  logAuthConfig,
} from './auth.js';
import {
  createReadinessConfig,
  runStartupReadinessChecks,
  type ReadinessReport,
} from './readiness.js';
import { assertMainnetConfigSafe } from './mainnet.js';
import {
  parseAutoWithdrawConfig,
  runTokenStandardAutoWithdrawCycle,
  startTokenStandardAutoWithdrawWorker,
} from './auto-withdraw.js';
import {
  requireNonEmptyObject,
  requireAmount,
  optionalAmount,
  requireNonNegativeAmount,
  requirePartyId,
  optionalPartyId,
  requireId,
  optionalId,
} from './validation.js';
import {
  parseV1LaneConfig,
  V1LaneService,
  V1LaneError,
  type CreateV1StreamInput,
  type TransferProof,
} from './v1-lane.js';
import {
  listStreamsViaJson,
  getStreamViaJson,
  getFlowViaJson,
  listPendingRequestsViaJson,
  listFlowsViaJson,
  listPoliciesViaJson,
  listExecutionLogsViaJson,
  synthesizeStreamHistory,
} from './v2-read.js';
import {
  createStreamAdminViaJson,
  revokePolicyViaJson,
  vestingModeToDaJson,
  createFlowAdminViaJson,
  topUpFlowAdminViaJson,
  syncIterationFlowViaJson,
  markCancelledFlowAdminViaJson,
  createCommand,
  exerciseCommand,
  submitViaJson,
} from './v2-write.js';
import {
  getSupportedAssets,
  resolveAssetForInstrument,
  resolveInstrumentRegistry,
  resolveStreamAsset,
} from './assets.js';
import {
  EscrowLane,
  startEscrowStreamer,
  startEscrowSolvencyMonitor,
  ensureEscrowPreapproval,
} from './escrow.js';
import {
  DEFAULT_DISTRIBUTION_ALLOCATION_FACTORY_INTERFACE_ID,
  DEFAULT_DISTRIBUTION_SETTLEMENT_FACTORY_INTERFACE_ID,
  DISTRIBUTION_STREAM_TID,
  activateDistributionViaJson,
  buildDistributionCreateArguments,
  calculateDistributionAccruedGross,
  changeDistributionStateViaJson,
  createDistributionsViaJson,
  createDistributionViaJson,
  fundingArgument,
  prepareDistributionGroupSettlement,
  settlementArgument,
  submitRecordChoicesViaJson,
  type RecordChoice,
  listDistributionsViaJson,
  prepareDistributionFunding,
  prepareDistributionRecipientAuthorization,
  prepareDistributionSettlement,
  recordDistributionFundingViaJson,
  recordDistributionRecipientAuthorizationViaJson,
  recordDistributionSettlementViaJson,
  projectDistributionFor,
  selfServeStreamId,
  validateSelfServeDistribution,
  type DistributionRecordView,
  readBatchName,
  readStreamLayout,
  sameSelfServeTerms,
} from './distribution.js';
import {
  cancelStreamAllocation,
  classifyAllocationConsumption,
  contractCreateArgument,
  contractFate,
  listBatchAllocations,
  allocationCancelCommand,
  mergeDisclosures,
  listStreamAllocations,
  SettlementVerificationError,
  type StreamAllocation,
  updateById,
  updateByOffset,
  verifySettlementTransaction,
  type VerifiedSettlement,
} from './distribution-ledger.js';
import { DistributionStore, loadIntegratorRegistry } from './distribution-store.js';
import {
  BATCH_ID_META,
  LEG_PERIODS_META,
  batchFundingId,
  batchIdOf,
  batchSettlementInfo,
  formatLegPeriods,
  isBatchMember,
  isClosedMember,
  memberLeg,
  memberReserved,
  memberStreamId,
  membersOf,
  nextLegId,
  planBatchSettlement,
  scheduledPeriods,
  summarizeGroupSettlement,
  traceFundingStep,
  verifyMemberSettlement,
} from './distribution-batch.js';
import { featureForPath, featureMap, parseFeatures } from './features.js';
import { WalletLogin, WalletLoginError, walletLoginEnabled } from './wallet-login.js';

// ---------------------------------------------------------------------------
// Configuration from environment
// ---------------------------------------------------------------------------

const PROXY_PORT = parseInt(process.env['PROXY_PORT'] ?? '4000', 10);
// Interface to bind. Unset binds all interfaces (0.0.0.0). In dev auth mode
// assertAuthConfigSafe requires this to be loopback, so it must reach app.listen.
const PROXY_BIND_HOST = process.env['PROXY_BIND_HOST']?.trim() || undefined;
const CANTON_HOST = process.env['CANTON_HOST'] ?? 'localhost';
const CANTON_PORT = parseInt(process.env['CANTON_PORT'] ?? '6865', 10);
const CANTON_USE_TLS = process.env['CANTON_USE_TLS'] === 'true';
// Allow forwarding a bearer token over a plaintext gRPC channel to the
// participant. Default false (SEC hardening). Set true ONLY on a trusted
// private network — here the participant is on the validator's internal docker
// network and its ledger-API auth is disabled, so the token is unused there.
const CANTON_ALLOW_INSECURE_TOKEN = process.env['CANTON_ALLOW_INSECURE_TOKEN'] === 'true';
const CANTON_SYNCHRONIZER_ID = process.env['CANTON_SYNCHRONIZER_ID'];
const STREAMS_APP_ID = process.env['CANTON_STREAMS_APP_ID']?.trim() || undefined;
const autoWithdrawConfig = parseAutoWithdrawConfig(process.env);

/** Auth configuration parsed from environment. */
const authConfig: AuthConfig = parseAuthConfig();
// Fail closed at boot: refuse to start with a spoofable dev-auth
// posture unless it is explicitly acknowledged AND loopback-bound.
assertAuthConfigSafe(authConfig);

const DISTRIBUTION_OPERATOR =
  process.env['PROXY_DISTRIBUTION_OPERATOR']?.trim() || authConfig.escrowOperator || '';
const DISTRIBUTION_REGISTRY_API_URL = (
  process.env['DISTRIBUTION_REGISTRY_API_URL'] ??
  process.env['REGISTRY_API_URL'] ??
  ''
).replace(/\/+$/, '');
const DISTRIBUTION_ALLOCATION_FACTORY_INTERFACE_ID =
  process.env['V2_ALLOCATION_FACTORY_INTERFACE_ID']?.trim() ||
  DEFAULT_DISTRIBUTION_ALLOCATION_FACTORY_INTERFACE_ID;
const DISTRIBUTION_SETTLEMENT_FACTORY_INTERFACE_ID =
  process.env['V2_SETTLEMENT_FACTORY_INTERFACE_ID']?.trim() ||
  DEFAULT_DISTRIBUTION_SETTLEMENT_FACTORY_INTERFACE_ID;

function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

const V1_STATE_FILE_ENV = process.env['V1_STATE_FILE']?.trim();
const DISTRIBUTION_STATE_FILE =
  process.env['PROXY_DISTRIBUTION_STATE_FILE']?.trim() ||
  (V1_STATE_FILE_ENV ? path.join(path.dirname(V1_STATE_FILE_ENV), 'distribution-state.json') : undefined);
const distributionStore = new DistributionStore(DISTRIBUTION_STATE_FILE);
const INTEGRATOR_BY_PARTY = loadIntegratorRegistry(
  process.env['PROXY_INTEGRATORS_FILE']?.trim() || undefined,
);
const DISTRIBUTION_CREATES_PER_HOUR = positiveIntEnv('PROXY_DISTRIBUTION_CREATES_PER_HOUR', 10);
const DISTRIBUTION_MAX_PENDING_PER_PAYER = positiveIntEnv('PROXY_DISTRIBUTION_MAX_PENDING_PER_PAYER', 3);
const DISTRIBUTION_DAILY_CREATE_LIMIT = positiveIntEnv('PROXY_DISTRIBUTION_DAILY_CREATE_LIMIT', 50);
let selfServeCreateQueue: Promise<unknown> = Promise.resolve();

function serializeSelfServeCreate<T>(task: () => Promise<T>): Promise<T> {
  const run = selfServeCreateQueue.then(task, task);
  selfServeCreateQueue = run.catch(() => undefined);
  return run;
}

function distributionRegistryFor(instrument: { admin: string; id: string }): {
  registryApiUrl: string;
  registryToken?: string;
} {
  const route = resolveInstrumentRegistry(instrument, {
    url: DISTRIBUTION_REGISTRY_API_URL,
    token: process.env['DISTRIBUTION_REGISTRY_TOKEN'],
  });
  if (!route) {
    throw new AuthError(
      400,
      'distribution_asset_unsupported',
      `Instrument ${instrument.id} (${instrument.admin}) is not a configured asset on this deployment`,
    );
  }
  if (!route.registryApiUrl) {
    throw new AuthError(
      503,
      'distribution_registry_not_configured',
      'This asset has no registry configured; set DISTRIBUTION_REGISTRY_API_URL or REGISTRY_API_URL',
    );
  }
  return route.registryToken
    ? { registryApiUrl: route.registryApiUrl, registryToken: route.registryToken }
    : { registryApiUrl: route.registryApiUrl };
}

/**
 * V1 transfer-instruction lane service — ports the proven settle/create logic
 * from scripts/interest-stream-scheduler.mjs. Wired from the V1 lane env
 * (CANTON_JSON_API_URL, REGISTRY_API_URL, CC_ADMIN_PARTY, the StreamAdmin
 * template / TransferFactory interface ids, operator/user id) with the spec's
 * defaults. Parallel to the SDK-backed V2 /api/streams group.
 */
const v1LaneConfig = parseV1LaneConfig(process.env);
const v1Lane = new V1LaneService(v1LaneConfig);
/** Operator-custodied escrow lane — the "sign once" path for wallets that
 * cannot vet the streams DAR. Holds deposited funds in a dedicated escrow party
 * and streams them out on a schedule. Inert unless ESCROW_PARTY is set. */
const escrowLane = new EscrowLane(v1LaneConfig);
let startupReadiness: ReadinessReport | null = null;
let stopAutoWithdrawWorker: (() => void) | null = null;
let stopEscrowStreamer: (() => void) | null = null;
let stopEscrowSolvencyMonitor: (() => void) | null = null;

// ---------------------------------------------------------------------------
// Express app
// ---------------------------------------------------------------------------

const app = express();

// CORS is allow-list only by default. Do not expose authenticated proxy
// routes to arbitrary browser origins.
const PROXY_ALLOWED_ORIGINS = (process.env['ALLOWED_ORIGINS'] ?? '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, cb) => {
      // No Origin header: server-to-server (curl, service-account) — allowed
      // because those flows authenticate via Tier-2 service token, not session.
      if (!origin) return cb(null, true);
      if (PROXY_ALLOWED_ORIGINS.length === 0) {
        // Dev safety: when no allow-list is configured AND we're in the
        // effective dev-auth posture, permit localhost only. Production
        // (jwt mode) must set ALLOWED_ORIGINS. Use the resolved
        // `authConfig.mode`, not the raw env, so a downgraded dev request
        // doesn't accidentally widen CORS.
        if (
          authConfig.mode === 'dev' &&
          /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
        ) {
          return cb(null, true);
        }
        return cb(new Error(`CORS: no ALLOWED_ORIGINS configured; origin ${origin} rejected`));
      }
      if (PROXY_ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
      cb(new Error(`CORS: origin ${origin} not in ALLOWED_ORIGINS allow-list`));
    },
    credentials: false,
  }),
);

// Cap request bodies. Stream-create / batch payloads are small JSON;
// 64kb is generous and stops memory-exhaustion via oversized POSTs.
app.use(express.json({ limit: process.env['PROXY_BODY_LIMIT'] ?? '64kb' }));

// Lightweight in-process rate limiter (no external dependency). A
// fixed-window per-IP counter — enough to blunt brute-force / credential-
// exhaustion against this fund-moving surface. Operators fronting the proxy
// with a real gateway (nginx, API gateway) can disable it via
// PROXY_RATE_LIMIT_DISABLE=true. Tune with PROXY_RATE_LIMIT_MAX (requests)
// and PROXY_RATE_LIMIT_WINDOW_MS (window).
// Behind a reverse proxy the real client IP is in X-Forwarded-For. Set
// PROXY_TRUST_PROXY to the number of trusted hops so the rate limiter keys on the
// client IP without trusting a spoofed XFF; unset keeps the socket address.
const TRUST_PROXY = process.env['PROXY_TRUST_PROXY'];
if (TRUST_PROXY) {
  const hops = Number(TRUST_PROXY);
  app.set('trust proxy', Number.isInteger(hops) && hops > 0 ? hops : TRUST_PROXY);
}

const RATE_LIMIT_DISABLED = process.env['PROXY_RATE_LIMIT_DISABLE'] === 'true';
const RATE_LIMIT_MAX = parseInt(process.env['PROXY_RATE_LIMIT_MAX'] ?? '120', 10);
const RATE_LIMIT_WINDOW_MS = parseInt(
  process.env['PROXY_RATE_LIMIT_WINDOW_MS'] ?? '60000',
  10,
);
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
if (!RATE_LIMIT_DISABLED) {
  app.use((req, res, next) => {
    // Health/readiness probes are exempt so monitors don't get throttled.
    if (req.path === '/api/health' || req.path === '/api/readyz') return next();
    const key = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    const now = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      rateBuckets.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
      return next();
    }
    bucket.count += 1;
    if (bucket.count > RATE_LIMIT_MAX) {
      res.setHeader('Retry-After', Math.ceil((bucket.resetAt - now) / 1000));
      return res.status(429).json({ error: 'rate_limit_exceeded' });
    }
    next();
  });
  // Evict stale buckets every window so the map can't grow without bound.
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, b] of rateBuckets) if (now >= b.resetAt) rateBuckets.delete(k);
  }, RATE_LIMIT_WINDOW_MS);
  sweep.unref?.();
}

const ENABLED_FEATURES = parseFeatures(process.env);
app.use((req, res, next) => {
  const feature = featureForPath(req.path);
  if (feature && !ENABLED_FEATURES.has(feature)) {
    return res.status(404).json({ error: 'feature_disabled', feature });
  }
  next();
});

let walletLogin: WalletLogin | null = null;
const LOGIN_RATE_LIMIT_MAX = parseInt(process.env['PROXY_LOGIN_RATE_LIMIT_MAX'] ?? '20', 10);
const loginBuckets = new Map<string, { count: number; resetAt: number }>();
app.use('/api/auth', (req, res, next) => {
  if (!walletLogin) return res.status(404).json({ error: 'wallet_login_disabled' });
  const key = req.ip ?? req.socket.remoteAddress ?? 'unknown';
  const now = Date.now();
  const bucket = loginBuckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    if (loginBuckets.size > 50_000) loginBuckets.clear();
    loginBuckets.set(key, { count: 1, resetAt: now + 60_000 });
    return next();
  }
  bucket.count += 1;
  if (bucket.count > LOGIN_RATE_LIMIT_MAX) {
    res.setHeader('Retry-After', Math.ceil((bucket.resetAt - now) / 1000));
    return res.status(429).json({ error: 'rate_limit_exceeded' });
  }
  next();
});

function sendLoginError(res: express.Response, err: unknown, operation: string): void {
  if (err instanceof WalletLoginError) {
    res.status(err.statusCode).json({ error: err.message, reason: err.reason });
    return;
  }
  handleError(res, err, operation);
}

app.post('/api/auth/challenge', (req, res) => {
  try {
    res.json(walletLogin!.challenge(String(req.body?.party ?? '')));
  } catch (err) {
    sendLoginError(res, err, 'auth-challenge');
  }
});

app.post('/api/auth/verify', async (req, res) => {
  try {
    const body = req.body ?? {};
    const session = await walletLogin!.verify({
      challengeId: String(body.challengeId ?? ''),
      party: String(body.party ?? ''),
      publicKey: String(body.publicKey ?? ''),
      signature: body.signature,
      signingProviderId: body.signingProviderId ? String(body.signingProviderId) : undefined,
      walletKind: body.walletKind ? String(body.walletKind) : undefined,
    });
    logger.info({ walletKind: body.walletKind ?? 'unknown', variant: session.variant }, 'wallet sign-in');
    res.json({ token: session.token, party: session.party, expiresAt: session.expiresAt });
  } catch (err) {
    if (err instanceof WalletLoginError) {
      logger.warn({ walletKind: req.body?.walletKind ?? 'unknown', reason: err.reason }, 'wallet sign-in rejected');
    }
    sendLoginError(res, err, 'auth-verify');
  }
});

app.get('/api/auth/session', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'query', authConfig);
    res.json({ party: auth.party });
  } catch (err) {
    handleError(res, err, 'auth-session');
  }
});

/**
 * Authorize a request and return both the ledger client and resolved caller.
 */
async function createAuthorizedClientWithParty(
  req: express.Request,
  action: Action,
  additionalParties: string[] = [],
): Promise<{ client: CantonStreamsClient; party: string }> {
  const auth: AuthResult = await authorizeRequest(req, action, authConfig);

  const config: ClientConfig = {
    host: CANTON_HOST,
    port: CANTON_PORT,
    useTls: CANTON_USE_TLS,
    allowInsecureToken: CANTON_ALLOW_INSECURE_TOKEN,
    synchronizerId: CANTON_SYNCHRONIZER_ID,
    token: auth.token,
    actAs: [...new Set([...auth.actAs, ...additionalParties.filter(Boolean)])],
  };

  return { client: new CantonStreamsClient(config), party: auth.actAs[0] ?? '' };
}

/**
 * Parties allowed to read across other parties' streams (operators,
 * dashboards run by the dApp). Defaults to the service-party allow-list,
 * extensible via PROXY_OPERATOR_READERS. When empty, NO party may read
 * streams it does not participate in.
 */
const OPERATOR_READERS: Set<string> = new Set(
  [
    ...(process.env['PROXY_SERVICE_PARTIES']?.split(',') ?? []),
    ...(process.env['PROXY_OPERATOR_READERS']?.split(',') ?? []),
    process.env['PROXY_ESCROW_OPERATOR'] ?? '',
    DISTRIBUTION_OPERATOR,
  ]
    .map((p) => p.trim())
    .filter(Boolean),
);

/**
 * Enforce that a read request is scoped to the caller's own party.
 *
 * The ledger's own visibility is NOT a sufficient authorization boundary
 * for a multi-tenant proxy: if the proxy's actAs identity can see other
 * parties' contracts (operator/escrow readAs, sub-party grants), a caller
 * could pass `?sender=Victim` and read streams they don't participate in.
 *
 * Rule: any provided `sender`/`recipient` filter MUST equal the caller's
 * party, UNLESS the caller is a configured operator-reader. When no filter
 * is provided, we pin BOTH to the caller party so list results are scoped
 * to streams the caller participates in.
 *
 * Returns the (possibly defaulted) filter to use.
 */
function scopeReadFilter(
  caller: string,
  provided: { sender?: string; recipient?: string },
): { sender?: string; recipient?: string } {
  if (OPERATOR_READERS.has(caller)) return provided; // operator: unrestricted
  const offendsSender = provided.sender && provided.sender !== caller;
  const offendsRecipient = provided.recipient && provided.recipient !== caller;
  if (offendsSender || offendsRecipient) {
    throw new AuthError(
      403,
      'read_scope_violation',
      'You may only query streams where you are the sender or recipient.',
    );
  }
  // No explicit filter → no extra filter. The JSON-Ledger-API reads
  // (v2-read.ts) query `filtersByParty[caller]`, so the ledger's own
  // visibility already scopes results to streams where the caller is a
  // stakeholder (sender OR recipient) — both directions, no leakage. (The
  // old gRPC path defaulted to recipient-scoped because it couldn't express
  // "sender OR recipient" in one filter; that's no longer needed.)
  return provided;
}

/**
 * Create a service-authorized client for custody finalization.
 *
 * Builds actAs from the service identity plus any additional parties a route
 * genuinely needs. Token-standard finalize/withdraw now runs with the escrow
 * operator alone so the service can stay least-privilege.
 */
async function createServiceClient(
  req: express.Request,
  additionalParties: string[],
): Promise<CantonStreamsClient> {
  const auth: AuthResult = await authorizeRequest(req, 'finalize', authConfig);

  const config: ClientConfig = {
    host: CANTON_HOST,
    port: CANTON_PORT,
    useTls: CANTON_USE_TLS,
    allowInsecureToken: CANTON_ALLOW_INSECURE_TOKEN,
    synchronizerId: CANTON_SYNCHRONIZER_ID,
    token: auth.token,
    actAs: [...auth.actAs, ...additionalParties],
  };

  return new CantonStreamsClient(config);
}

function createInternalServiceClient(additionalParties: string[]): CantonStreamsClient {
  if (!authConfig.serviceToken) {
    throw new AuthError(
      503,
      'service_token_not_configured',
      'Custody finalization requires PROXY_SERVICE_TOKEN to be configured on the proxy',
    );
  }

  if (!authConfig.escrowOperator) {
    throw new AuthError(
      503,
      'escrow_operator_not_configured',
      'Custody finalization requires PROXY_ESCROW_OPERATOR to be configured on the proxy',
    );
  }

  const config: ClientConfig = {
    host: CANTON_HOST,
    port: CANTON_PORT,
    useTls: CANTON_USE_TLS,
    allowInsecureToken: CANTON_ALLOW_INSECURE_TOKEN,
    synchronizerId: CANTON_SYNCHRONIZER_ID,
    token: authConfig.serviceToken,
    actAs: [...new Set([authConfig.escrowOperator, ...additionalParties.filter(Boolean)])],
  };

  return new CantonStreamsClient(config);
}

function createTokenStandardExecutionClient(auth: AuthResult): CantonStreamsClient {
  if (!authConfig.escrowOperator) {
    throw new AuthError(
      503,
      'escrow_operator_not_configured',
      'Token-standard settlement requires PROXY_ESCROW_OPERATOR to be configured on the proxy',
    );
  }

  if (authConfig.serviceToken) {
    return createInternalServiceClient([]);
  }

  return createClientForAuthWithParties(auth, [authConfig.escrowOperator]);
}

function createClientForAuth(auth: AuthResult): CantonStreamsClient {
  const config: ClientConfig = {
    host: CANTON_HOST,
    port: CANTON_PORT,
    useTls: CANTON_USE_TLS,
    allowInsecureToken: CANTON_ALLOW_INSECURE_TOKEN,
    synchronizerId: CANTON_SYNCHRONIZER_ID,
    token: auth.token,
    actAs: auth.actAs,
  };

  return new CantonStreamsClient(config);
}

function createClientForAuthWithParties(
  auth: AuthResult,
  additionalParties: string[],
): CantonStreamsClient {
  const config: ClientConfig = {
    host: CANTON_HOST,
    port: CANTON_PORT,
    useTls: CANTON_USE_TLS,
    allowInsecureToken: CANTON_ALLOW_INSECURE_TOKEN,
    synchronizerId: CANTON_SYNCHRONIZER_ID,
    token: auth.token,
    actAs: [...new Set([...auth.actAs, ...additionalParties.filter(Boolean)])],
  };

  return new CantonStreamsClient(config);
}

function utilityExtraPartiesFromInstrument(
  instrumentRef: { issuer: string; depository?: string } | undefined,
): string[] {
  if (!instrumentRef) {
    return [];
  }

  return [...new Set([instrumentRef.issuer, instrumentRef.depository ?? ''].filter(Boolean))];
}

function utilityMutationParties(stream: Awaited<ReturnType<typeof getStreamOrThrow>>): string[] {
  if (stream.config.settlementMode === SettlementMode.TokenStandardCustody) {
    return [stream.config.recipient, stream.escrowRef?.escrowOperator ?? ''].filter(Boolean);
  }

  if (stream.config.settlementMode !== SettlementMode.UtilityHoldingCustody) {
    return [];
  }

  return [
    stream.config.recipient,
    stream.escrowRef?.escrowOperator ?? '',
    stream.escrowRef?.registrar ?? stream.config.instrumentRef?.issuer ?? '',
    stream.escrowRef?.provider ?? stream.config.instrumentRef?.depository ?? '',
  ].filter(Boolean);
}

async function getPendingRequestOrThrow(
  client: CantonStreamsClient,
  sender: string,
  streamId: string,
) {
  const requests = await client.listPendingStreamRequests({ sender });
  const request = requests.find(
    (candidate) => candidate.config.sender === sender && candidate.config.streamId === streamId,
  );

  if (!request) {
    // The SDK currently builds a StreamAdmin directly (V2 metadata +
    // wallet-driven AllocationFactory_Allocate), so there is no
    // intermediate CreateStreamRequest contract for the recipient to
    // accept. /accept and /reject therefore return 404 by design until
    // the future V2 StreamAdminRequest template lands. Surface that
    // architectural context so API users do not have to chase it down
    // from the route name alone.
    throw new AuthError(
      404,
      'request_not_found',
      `No pending stream-request contract for sender=${sender}, streamId=${streamId}. ` +
        'The dashboard creates V2 StreamAdmin directly (no propose/accept ceremony at this layer); ' +
        'the /accept and /reject routes are reserved for the future V2 StreamAdminRequest template. ' +
        'Recipient preapproval today happens in the Amulet wallet.',
    );
  }

  return request;
}

async function getAcceptedTokenStandardRequestOrThrow(
  client: CantonStreamsClient,
  actAs: string[],
  sender: string,
  streamId: string,
  acceptedRequestContractId?: string,
) {
  const results = await client._transport.query<any>(
    TEMPLATE_TOKEN_STANDARD_ACCEPTED_REQUEST,
    undefined,
    actAs,
    undefined,
  );

  const match = results.find((candidate) => {
    const contractId = candidate.contractId ?? candidate.contract_id ?? '';
    const config = candidate.config ?? candidate;
    if (acceptedRequestContractId) {
      return contractId === acceptedRequestContractId;
    }
    return config.sender === sender && config.streamId === streamId;
  });

  if (!match) {
    throw new AuthError(
      404,
      'accepted_request_not_found',
      `Accepted token-standard request not found: sender=${sender}, streamId=${streamId}`,
    );
  }

  const config = match.config ?? match;
  return {
    contractId: match.contractId ?? match.contract_id ?? '',
    config: {
      recipient: config.recipient ?? '',
      instrumentRef: config.instrumentRef
        ? {
            issuer: config.instrumentRef.issuer ?? '',
            depository: config.instrumentRef.depository ?? '',
          }
        : undefined,
    },
  };
}

async function getStreamOrThrow(client: CantonStreamsClient, sender: string, streamId: string) {
  try {
    return await client.getStream(sender, streamId);
  } catch {
    throw new AuthError(
      404,
      'stream_not_found',
      `Stream not found: sender=${sender}, streamId=${streamId}`,
    );
  }
}

// ---------------------------------------------------------------------------
// JSON serialization helpers for Decimal
// ---------------------------------------------------------------------------

/**
 * Recursively convert Decimal instances to strings for JSON serialization.
 */
function readExternalRef(req: express.Request): string | undefined {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const query = (req.query ?? {}) as Record<string, unknown>;
  const raw = body['externalRef'] ?? body['ref'] ?? query['externalRef'] ?? query['ref'];
  return typeof raw === 'string' && raw !== '' ? raw : undefined;
}

function serializeForJson(obj: unknown): unknown {
  if (obj instanceof Decimal) return obj.toString();
  if (obj instanceof Date) return obj.toISOString();
  if (Array.isArray(obj)) return obj.map(serializeForJson);
  if (obj !== null && typeof obj === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      result[key] = serializeForJson(value);
    }
    return result;
  }
  return obj;
}

/**
 * Parse CreateStreamParams from a JSON request body.
 * Converts string amounts back to Decimal instances.
 */
function parseCreateParams(
  body: Record<string, unknown>,
  callerParty?: string,
): CreateStreamParams {
  const rawRef = body['instrumentRef'] as
    | { depository: string; issuer: string; instrumentId: string; instrumentVersion: string }
    | undefined;
  // Validate before any Decimal/Date construction.
  const sender = requirePartyId(body['sender'] ?? callerParty, 'sender');
  const recipient = requirePartyId(body['recipient'], 'recipient');
  const totalDeposited = requireAmount(body['totalDeposited'], 'totalDeposited');
  return {
    streamId: (body['streamId'] as string | undefined) ?? crypto.randomUUID(),
    sender,
    recipient,
    totalDeposited,
    startTime: new Date(body['startTime'] as string),
    endTime: new Date(body['endTime'] as string),
    vestingMode: parseVestingMode(body['vestingMode'] as Record<string, unknown>),
    assetType: (body['assetType'] as AssetType) ?? AssetType.GlobalCip56,
    instrumentRef: rawRef
      ? {
          depository: rawRef.depository,
          issuer: rawRef.issuer,
          instrumentId: rawRef.instrumentId,
          instrumentVersion: rawRef.instrumentVersion,
        }
      : undefined,
    holdingCid: body['holdingCid'] as string,
    fundingReference: body['fundingReference'] as string,
    senderAccount: body['senderAccount'] as CreateStreamParams['senderAccount'],
    recipientAccount: body['recipientAccount'] as CreateStreamParams['recipientAccount'],
    cancellable: body['cancellable'] as boolean,
    settlementMode:
      (body['settlementMode'] as SettlementMode) ?? SettlementMode.TokenStandardCustody,
    escrowOperator: body['escrowOperator'] as string | undefined,
    escrowAccount: body['escrowAccount'] as CreateStreamParams['escrowAccount'],
  };
}

function parseVestingMode(raw: Record<string, unknown>): CreateStreamParams['vestingMode'] {
  const mode = raw['mode'] as string;
  switch (mode) {
    case VestingMode.CliffLinear:
      return { mode: VestingMode.CliffLinear, cliffTime: new Date(raw['cliffTime'] as string) };
    case VestingMode.Stepped:
      return {
        mode: VestingMode.Stepped,
        stepInterval: raw['stepInterval'] as number,
        amountPerStep: requireAmount(raw['amountPerStep'], 'amountPerStep'),
      };
    case VestingMode.RenewableTerm:
      return { mode: VestingMode.RenewableTerm, termDuration: raw['termDuration'] as number };
    case VestingMode.Linear:
    default:
      return { mode: VestingMode.Linear };
  }
}

function parseRenewParams(body: Record<string, unknown>): RenewParams {
  return {
    additionalAmount: requireAmount(body['additionalAmount'], 'additionalAmount'),
    newEndTime: new Date(body['newEndTime'] as string),
    holdingCid: body['holdingCid'] as string,
    senderAccount: body['senderAccount'] as RenewParams['senderAccount'],
    fundingReference: body['fundingReference'] as string | undefined,
    settlementReference: body['settlementReference'] as string | undefined,
    confirmedAdditionalAmount: optionalAmount(
      body['confirmedAdditionalAmount'],
      'confirmedAdditionalAmount',
    ),
  };
}

function requireDate(value: unknown, field: string): Date {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new AuthError(400, 'invalid_input', `Invalid ${field}: expected an ISO-8601 timestamp`);
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new AuthError(400, 'invalid_input', `Invalid ${field}: expected an ISO-8601 timestamp`);
  }
  return date;
}

function optionalDate(value: unknown, field: string): Date | undefined {
  return value === undefined || value === null ? undefined : requireDate(value, field);
}

function parseDistributionLegs(value: unknown): DistributionLeg[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new AuthError(400, 'invalid_input', 'Invalid legs: expected at least one destination');
  }
  return value.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new AuthError(400, 'invalid_input', `Invalid legs[${index}]: expected an object`);
    }
    const leg = raw as Record<string, unknown>;
    const receiverRaw = leg['receiver'];
    const ruleRaw = leg['rule'];
    if (!receiverRaw || typeof receiverRaw !== 'object' || Array.isArray(receiverRaw)) {
      throw new AuthError(400, 'invalid_input', `Invalid legs[${index}].receiver`);
    }
    if (!ruleRaw || typeof ruleRaw !== 'object' || Array.isArray(ruleRaw)) {
      throw new AuthError(400, 'invalid_input', `Invalid legs[${index}].rule`);
    }
    const receiver = receiverRaw as Record<string, unknown>;
    const rule = ruleRaw as Record<string, unknown>;
    const accountId = receiver['id'];
    if (accountId !== undefined && typeof accountId !== 'string') {
      throw new AuthError(400, 'invalid_input', `Invalid legs[${index}].receiver.id`);
    }
    const parsedRule: DistributionLeg['rule'] =
      rule['type'] === 'percentage'
        ? {
            type: 'percentage',
            basisPoints: Number(rule['basisPoints']),
          }
        : rule['type'] === 'fixed'
          ? {
              type: 'fixed',
              amountPerPeriod: requireAmount(
                rule['amountPerPeriod'],
                `legs[${index}].rule.amountPerPeriod`,
              ),
            }
          : (() => {
              throw new AuthError(
                400,
                'invalid_input',
                `Invalid legs[${index}].rule.type: expected percentage or fixed`,
              );
            })();
    if (
      parsedRule.type === 'percentage' &&
      (!Number.isSafeInteger(parsedRule.basisPoints) || parsedRule.basisPoints <= 0)
    ) {
      throw new AuthError(
        400,
        'invalid_input',
        `Invalid legs[${index}].rule.basisPoints: expected a positive integer`,
      );
    }
    return {
      legId: requireId(leg['legId'], `legs[${index}].legId`),
      receiver: {
        owner: requirePartyId(receiver['owner'], `legs[${index}].receiver.owner`),
        provider: optionalPartyId(receiver['provider'], `legs[${index}].receiver.provider`),
        id: accountId ?? '',
      },
      rule: parsedRule,
    };
  });
}

function parseDistributionAccount(
  value: unknown,
  field: string,
): AccountV2 & { readonly owner: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AuthError(400, 'invalid_input', `Invalid ${field}: expected an account object`);
  }
  const account = value as Record<string, unknown>;
  const id = account['id'];
  if (id !== undefined && typeof id !== 'string') {
    throw new AuthError(400, 'invalid_input', `Invalid ${field}.id: expected text`);
  }
  return {
    owner: requirePartyId(account['owner'], `${field}.owner`),
    provider: optionalPartyId(account['provider'], `${field}.provider`),
    id: id ?? '',
  };
}

function parseInstrumentId(value: unknown): InstrumentIdV2 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AuthError(400, 'invalid_input', 'Invalid instrumentId: expected an object');
  }
  const instrument = value as Record<string, unknown>;
  return {
    admin: requirePartyId(instrument['admin'], 'instrumentId.admin'),
    id: requireId(instrument['id'], 'instrumentId.id'),
  };
}

function parseFundingMode(value: unknown): DistributionFundingMode {
  const mode = value ?? 'EscrowFunding';
  if (mode !== 'MandateFunding' && mode !== 'PerCycleFunding' && mode !== 'EscrowFunding') {
    throw new AuthError(400, 'invalid_input', 'Invalid fundingMode');
  }
  return mode;
}

function parseAmountMap(value: unknown, field: string): Record<string, Decimal> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new AuthError(400, 'invalid_input', `Invalid ${field}: expected an amount map`);
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, amount]) => [
      requireId(key, `${field} key`),
      requireNonNegativeAmount(amount, `${field}.${key}`),
    ]),
  );
}

function validateDistributionInput(
  grossAmountPerPeriod: Decimal.Value,
  legs: ReadonlyArray<DistributionLeg>,
): void {
  try {
    validateDistribution(grossAmountPerPeriod, legs);
  } catch (err) {
    throw new AuthError(
      400,
      'invalid_distribution',
      err instanceof Error ? err.message : 'Invalid distribution configuration',
    );
  }
}

function requireDistributionOperator(): string {
  if (!DISTRIBUTION_OPERATOR) {
    throw new AuthError(
      503,
      'distribution_operator_not_configured',
      'Distribution streams require PROXY_DISTRIBUTION_OPERATOR or PROXY_ESCROW_OPERATOR',
    );
  }
  try {
    return requirePartyId(DISTRIBUTION_OPERATOR, 'PROXY_DISTRIBUTION_OPERATOR');
  } catch {
    throw new AuthError(
      503,
      'distribution_operator_invalid',
      'The configured distribution operator is not a valid Canton party id',
    );
  }
}

async function getDistributionOrThrow(contractId: string): Promise<DistributionRecordView> {
  const records = await listDistributionsViaJson(requireDistributionOperator());
  const record = records.find((candidate) => candidate.contractId === contractId);
  if (!record) {
    throw new AuthError(404, 'distribution_not_found', 'Distribution stream not found');
  }
  return record;
}

function canReadDistribution(caller: string, record: DistributionRecordView): boolean {
  return (
    OPERATOR_READERS.has(caller) ||
    record.payerAccount.owner === caller ||
    record.legs.some((leg) => leg.receiver.owner === caller)
  );
}

function sameDistributionAccount(left: AccountV2, right: AccountV2): boolean {
  return (
    left.owner === right.owner &&
    (left.provider ?? undefined) === (right.provider ?? undefined) &&
    left.id === right.id
  );
}

function configuredDistributionReceiverAccounts(
  record: DistributionRecordView,
): Array<AccountV2 & { readonly owner: string }> {
  const accounts: Array<AccountV2 & { readonly owner: string }> = [];
  for (const leg of record.legs) {
    const receiver = leg.receiver as AccountV2 & { readonly owner: string };
    if (!accounts.some((account) => sameDistributionAccount(account, receiver))) {
      accounts.push(receiver);
    }
  }
  return accounts;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/** GET /api/stream-requests — list pending stream requests visible to the caller */
app.get('/api/stream-requests', async (req, res) => {
  let client: CantonStreamsClient | undefined;
  try {
    const authed = await createAuthorizedClientWithParty(req, 'query');
    client = authed.client;
    // Scope the sender/recipient filter to the caller's own party.
    const scoped = scopeReadFilter(authed.party, {
      sender: req.query['sender'] as string | undefined,
      recipient: req.query['recipient'] as string | undefined,
    });
    const filter: {
      sender?: string;
      recipient?: string;
      assetType?: PendingStreamRequestFilter['assetType'];
    } = {};
    if (scoped.sender) filter.sender = scoped.sender;
    if (scoped.recipient) filter.recipient = scoped.recipient;
    if (req.query['assetType'])
      filter.assetType = req.query['assetType'] as PendingStreamRequestFilter['assetType'];

    // gRPC read is not functional on this deploy — read over JSON (v2-read.ts).
    let requests = await listPendingRequestsViaJson(authed.party);
    if (filter.sender) requests = requests.filter((r: any) => r.config?.sender === filter.sender);
    if (filter.recipient) requests = requests.filter((r: any) => r.config?.recipient === filter.recipient);
    res.json(serializeForJson(requests));
  } catch (err) {
    handleError(res, err, 'listPendingStreamRequests');
  } finally {
    await client?.close();
  }
});

/** GET /api/streams — list all visible streams, optionally filtered */
app.get('/api/streams', async (req, res) => {
  let client: CantonStreamsClient | undefined;
  try {
    const authed = await createAuthorizedClientWithParty(req, 'query');
    client = authed.client;
    // Scope the sender/recipient filter to the caller's own party.
    const scoped = scopeReadFilter(authed.party, {
      sender: req.query['sender'] as string | undefined,
      recipient: req.query['recipient'] as string | undefined,
    });
    const filter: {
      sender?: string;
      recipient?: string;
      status?: StreamFilter['status'];
      vestingMode?: StreamFilter['vestingMode'];
      settlementMode?: StreamFilter['settlementMode'];
    } = {};
    if (scoped.sender) filter.sender = scoped.sender;
    if (scoped.recipient) filter.recipient = scoped.recipient;
    if (req.query['status']) filter.status = req.query['status'] as StreamFilter['status'];
    if (req.query['vestingMode'])
      filter.vestingMode = req.query['vestingMode'] as StreamFilter['vestingMode'];
    if (req.query['settlementMode'])
      filter.settlementMode = req.query['settlementMode'] as StreamFilter['settlementMode'];

    // The SDK gRPC read path is not functional on this deploy (see v2-read.ts);
    // read StreamAdmin over the JSON Ledger API instead, scoped to the caller.
    const streams = await listStreamsViaJson(authed.party, filter);
    res.json(serializeForJson(streams));
  } catch (err) {
    handleError(res, err, 'listStreams');
  } finally {
    await client?.close();
  }
});

/** GET /api/streams/:sender/:streamId — get a specific stream by key */
app.get('/api/streams/:sender/:streamId', async (req, res) => {
  let client: CantonStreamsClient | undefined;
  try {
    const authed = await createAuthorizedClientWithParty(req, 'query');
    client = authed.client;
    // gRPC read is not functional on this deploy — read over JSON (v2-read.ts).
    const stream = await getStreamViaJson(
      authed.party,
      req.params['sender']!,
      req.params['streamId']!,
    );
    if (!stream) {
      // Graceful 404 (not a 500) so a missing stream doesn't wall the detail
      // page in a red error.
      res.status(404).json({ error: 'stream not found', reason: 'stream_not_found' });
      return;
    }
    const cfg = stream['config'] as { sender?: string; recipient?: string };
    // A specific stream is only readable by its participants (or a
    // configured operator-reader).
    const isParticipant = cfg.sender === authed.party || cfg.recipient === authed.party;
    if (!isParticipant && !OPERATOR_READERS.has(authed.party)) {
      throw new AuthError(
        403,
        'read_scope_violation',
        'You may only read a stream where you are the sender or recipient.',
      );
    }
    res.json(serializeForJson(stream));
  } catch (err) {
    handleError(res, err, 'getStream');
  } finally {
    await client?.close();
  }
});

/** GET /api/streams/:sender/:streamId/history — stream event history */
app.get('/api/streams/:sender/:streamId/history', async (req, res) => {
  let client: CantonStreamsClient | undefined;
  try {
    const authed = await createAuthorizedClientWithParty(req, 'query');
    client = authed.client;
    // History exposes the same stream data as the getter, so apply the
    // same participation check: only the sender, recipient, or a
    // configured operator-reader may read it.
    // gRPC read is not functional on this deploy — read over JSON + synthesize
    // history from current state (v2-read.ts).
    const stream = await getStreamViaJson(
      authed.party,
      req.params['sender']!,
      req.params['streamId']!,
    );
    if (!stream) {
      res.json([]);
      return;
    }
    const cfg = stream['config'] as { sender?: string; recipient?: string };
    const isParticipant = cfg.sender === authed.party || cfg.recipient === authed.party;
    if (!isParticipant && !OPERATOR_READERS.has(authed.party)) {
      throw new AuthError(
        403,
        'read_scope_violation',
        'You may only read a stream where you are the sender or recipient.',
      );
    }
    const events = synthesizeStreamHistory(stream);
    res.json(serializeForJson(events));
  } catch (err) {
    handleError(res, err, 'getStreamHistory');
  } finally {
    await client?.close();
  }
});

/** POST /api/streams — create a new stream */
app.post('/api/streams', async (req, res) => {
  let client: CantonStreamsClient | undefined;
  try {
    const auth = await authorizeRequest(req, 'create', authConfig);
    // Enforce: caller must be the sender. If the body specifies a sender,
    // verify it matches the caller. Otherwise the caller IS the sender.
    const bodySender = requirePartyId(req.body?.['sender'] ?? auth.party, 'sender');
    enforceRole(auth.party, getRequiredRole('create'), bodySender);

    const params = parseCreateParams(req.body, auth.party);
    // gRPC submit is not functional on this deploy — create the StreamAdmin
    // over the JSON Ledger API (v2-write.ts; proven working).
    const instrumentAdmin = params.instrumentRef?.issuer ?? process.env['CC_ADMIN_PARTY'] ?? '';
    if (!instrumentAdmin) {
      throw new AuthError(400, 'missing_instrument', 'instrumentRef.issuer (or CC_ADMIN_PARTY) is required to create a stream');
    }
    const created = await createStreamAdminViaJson({
      streamId: params.streamId,
      sender: params.sender,
      recipient: params.recipient,
      operator: params.escrowOperator ?? params.sender,
      instrumentAdmin,
      instrumentId: params.instrumentRef?.instrumentId ?? 'Amulet',
      totalDeposited: params.totalDeposited.toString(),
      vestingMode: vestingModeToDaJson(params.vestingMode),
      startTime: params.startTime,
      endTime: params.endTime,
      cancellable: params.cancellable ?? false,
    });
    res.status(201).json({
      requestContractId: created.updateId,
      updateId: created.updateId,
      streamId: params.streamId,
    });
  } catch (err) {
    handleError(res, err, 'createStream');
  } finally {
    await client?.close();
  }
});

/** POST /api/streams/:sender/:streamId/accept — recipient accepts a CreateStreamRequest */
app.post('/api/streams/:sender/:streamId/accept', async (req, res) => {
  let client: CantonStreamsClient | undefined;
  let serviceClient: CantonStreamsClient | undefined;
  try {
    const auth = await authorizeRequest(req, 'accept', authConfig);
    const sender = requirePartyId(req.params['sender'], 'sender');
    const streamId = requireId(req.params['streamId'], 'streamId');
    client = createClientForAuth(auth);
    const request = await getPendingRequestOrThrow(client, sender, streamId);
    enforceRole(
      auth.party,
      getRequiredRole('accept'),
      request.config.sender,
      request.config.recipient,
    );
    const accepted = await client.acceptStream(sender, streamId);

    if (
      request.config.settlementMode === SettlementMode.UtilityHoldingCustody ||
      request.config.settlementMode === SettlementMode.LocalAssetCustody
    ) {
      const additionalParties = [
        sender,
        request.config.recipient,
        request.escrowOperator ?? authConfig.escrowOperator ?? '',
        ...utilityExtraPartiesFromInstrument(request.config.instrumentRef),
      ];

      serviceClient =
        authConfig.mode === 'dev'
          ? createClientForAuthWithParties(auth, additionalParties)
          : createInternalServiceClient(additionalParties);
      const finalized = await serviceClient.finalizeEscrow(
        sender,
        streamId,
        accepted.escrowContractId,
        request.config.settlementMode,
      );
      res.json(finalized);
      return;
    }

    res.json(accepted);
  } catch (err) {
    handleError(res, err, 'acceptStream');
  } finally {
    await client?.close();
    await serviceClient?.close();
  }
});

/** POST /api/streams/:sender/:streamId/withdraw */
app.post('/api/streams/:sender/:streamId/withdraw', async (req, res) => {
  let lookupClient: CantonStreamsClient | undefined;
  let client: CantonStreamsClient | undefined;
  let serviceClient: CantonStreamsClient | undefined;
  try {
    const auth = await authorizeRequest(req, 'withdraw', authConfig);
    const sender = requirePartyId(req.params['sender'], 'sender');
    const streamId = requireId(req.params['streamId'], 'streamId');
    lookupClient = createClientForAuth(auth);
    const stream = await getStreamOrThrow(lookupClient, sender, streamId);
    enforceRole(
      auth.party,
      getRequiredRole('withdraw'),
      stream.config.sender,
      stream.config.recipient,
    );
    client = createClientForAuthWithParties(auth, utilityMutationParties(stream));

    // TokenStandardCustody: auto-orchestrate if no settlement reference supplied
    if (stream.config.settlementMode === SettlementMode.TokenStandardCustody) {
      const manualRef = optionalId(req.body?.['settlementReference'], 'settlementReference');
      serviceClient = createTokenStandardExecutionClient(auth);

      if (manualRef) {
        // Manual mode: caller already executed the external transfer and supplies the ref.
        // We must pass the SAME withdrawTime used to compute settledAmount, so that the
        // Daml contract's accrual check (settledAmount == withdrawable(withdrawTime)) passes.
        //
        // If the caller explicitly supplies settledAmount, honour it (they know what they
        // transferred).  If not, auto-compute the currently-withdrawable amount using the
        // stream config — both the amount and the timestamp are fixed at this instant and
        // threaded through to the SDK so Daml sees consistent values.
        const withdrawTime = new Date();
        let settledAmount: Decimal;
        const suppliedSettledAmount = optionalAmount(req.body?.['settledAmount'], 'settledAmount');
        if (suppliedSettledAmount) {
          settledAmount = suppliedSettledAmount;
        } else {
          // Auto-compute: linearAccrual(totalDeposited, start, end, withdrawTime) − totalWithdrawn
          const nowMicros = BigInt(withdrawTime.getTime()) * 1000n;
          const startMicros = BigInt(stream.config.startTime.getTime()) * 1000n;
          const endMicros = BigInt(stream.config.endTime.getTime()) * 1000n;
          const elapsed =
            nowMicros <= startMicros
              ? 0n
              : nowMicros >= endMicros
                ? endMicros - startMicros
                : nowMicros - startMicros;
          const duration = endMicros - startMicros;
          // Replicate Daml's Numeric 10 arithmetic (mul FIRST, then div — matches
          // Daml left-to-right evaluation of `totalDeposited * elapsed / duration`).
          // Daml LF uses Java BigDecimal with HALF_EVEN rounding for division,
          // NOT truncation toward zero despite the Accrual.daml comment.
          const accrued = stream.config.totalDeposited
            .times(new Decimal(elapsed.toString()))
            .dividedBy(new Decimal(duration.toString()))
            .toDecimalPlaces(10, Decimal.ROUND_HALF_EVEN);
          settledAmount = Decimal.max(0, accrued.sub(stream.state.totalWithdrawn)).toDecimalPlaces(
            10,
            Decimal.ROUND_DOWN,
          );
          logger.info(
            {
              withdrawTimeMs: withdrawTime.getTime(),
              nowMicros: nowMicros.toString(),
              startMicros: startMicros.toString(),
              elapsed: elapsed.toString(),
              duration: duration.toString(),
              accrued: accrued.toString(),
              totalWithdrawn: stream.state.totalWithdrawn.toString(),
              settledAmount: settledAmount.toString(),
            },
            '[TokenStandard withdraw] auto-computed settledAmount',
          );
        }
        const result = await serviceClient.withdraw(sender, streamId, {
          settlementReference: manualRef,
          settledAmount,
          withdrawTime,
        });
        res.json(serializeForJson(result));
      } else {
        // Orchestrated mode: the proxy service executes the payout and updates the stream.
        const result = await orchestrator.withdraw(
          serviceClient._transport,
          sender,
          streamId,
          [authConfig.escrowOperator!],
          logger,
        );
        res.json(serializeForJson(result));
      }
      return;
    }

    const result = await client.withdraw(sender, streamId, undefined);
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'withdraw');
  } finally {
    await lookupClient?.close();
    await client?.close();
    await serviceClient?.close();
  }
});

/** POST /api/streams/:sender/:streamId/cancel */
app.post('/api/streams/:sender/:streamId/cancel', async (req, res) => {
  let client: CantonStreamsClient | undefined;
  let lookupClient: CantonStreamsClient | undefined;
  try {
    const auth = await authorizeRequest(req, 'cancel', authConfig);
    const sender = requirePartyId(req.params['sender'], 'sender');
    const streamId = requireId(req.params['streamId'], 'streamId');
    // Enforce: caller must be the sender (cancel is sender-only)
    enforceRole(auth.party, getRequiredRole('cancel'), sender);
    lookupClient = createClientForAuth(auth);
    const stream = await getStreamOrThrow(lookupClient, sender, streamId);
    client = createClientForAuthWithParties(auth, utilityMutationParties(stream));

    if (stream.config.settlementMode === SettlementMode.TokenStandardCustody) {
      const recipientSettlementReference = optionalId(
        req.body?.['recipientSettlementReference'],
        'recipientSettlementReference',
      );
      const senderRefundReference = optionalId(
        req.body?.['senderRefundReference'],
        'senderRefundReference',
      );
      const hasManualRefs =
        recipientSettlementReference !== undefined || senderRefundReference !== undefined;

      if (hasManualRefs) {
        // Manual mode: caller supplies settlement refs for both legs
        const tokenStandardParams = {
          recipientSettlementReference,
          senderRefundReference,
          recipientAmountSettled: requireAmount(
            req.body?.['recipientAmountSettled'],
            'recipientAmountSettled',
          ),
          senderRefundSettled: requireAmount(
            req.body?.['senderRefundSettled'],
            'senderRefundSettled',
          ),
        };
        const result = await client.cancel(sender, streamId, tokenStandardParams);
        res.json(serializeForJson(result));
      } else {
        // Orchestrated mode: compute amounts and execute transfers automatically
        const actAs = utilityMutationParties(stream).concat([auth.party]);
        const result = await orchestrator.cancel(
          client._transport,
          sender,
          streamId,
          actAs,
          logger,
          false,
        );
        res.json(serializeForJson(result));
      }
      return;
    }

    const result = await client.cancel(sender, streamId, undefined);
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'cancel');
  } finally {
    await lookupClient?.close();
    await client?.close();
  }
});

/** POST /api/streams/:sender/:streamId/mutual-cancel */
app.post('/api/streams/:sender/:streamId/mutual-cancel', async (req, res) => {
  let lookupClient: CantonStreamsClient | undefined;
  let client: CantonStreamsClient | undefined;
  try {
    const auth = await authorizeRequest(req, 'mutual-cancel', authConfig);
    const sender = requirePartyId(req.params['sender'], 'sender');
    const streamId = requireId(req.params['streamId'], 'streamId');
    lookupClient = createClientForAuth(auth);
    const stream = await getStreamOrThrow(lookupClient, sender, streamId);
    enforceRole(
      auth.party,
      getRequiredRole('mutual-cancel'),
      stream.config.sender,
      stream.config.recipient,
    );
    // Mutual cancel requires both sender + recipient as authorizers.
    // For UtilityHoldingCustody, utilityMutationParties already includes recipient;
    // for NumericLegacy we must add both parties explicitly.
    const mutualParties = [
      stream.config.sender,
      stream.config.recipient,
      ...utilityMutationParties(stream),
    ];
    client = createClientForAuthWithParties(auth, mutualParties);

    if (stream.config.settlementMode === SettlementMode.TokenStandardCustody) {
      const recipientSettlementReference = optionalId(
        req.body?.['recipientSettlementReference'],
        'recipientSettlementReference',
      );
      const senderRefundReference = optionalId(
        req.body?.['senderRefundReference'],
        'senderRefundReference',
      );
      const hasManualRefs =
        recipientSettlementReference !== undefined || senderRefundReference !== undefined;

      if (hasManualRefs) {
        // Manual mode: caller supplies settlement refs for both legs
        const tokenStandardParams = {
          recipientSettlementReference,
          senderRefundReference,
          recipientAmountSettled: requireAmount(
            req.body?.['recipientAmountSettled'],
            'recipientAmountSettled',
          ),
          senderRefundSettled: requireAmount(
            req.body?.['senderRefundSettled'],
            'senderRefundSettled',
          ),
        };
        const result = await client.mutualCancel(sender, streamId, tokenStandardParams);
        res.json(serializeForJson(result));
      } else {
        // Orchestrated mode: compute amounts and execute both transfer legs automatically
        const actAs = [...mutualParties, auth.party].filter(Boolean);
        const result = await orchestrator.cancel(
          client._transport,
          sender,
          streamId,
          actAs,
          logger,
          true,
        );
        res.json(serializeForJson(result));
      }
      return;
    }

    const result = await client.mutualCancel(sender, streamId, undefined);
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'mutualCancel');
  } finally {
    await lookupClient?.close();
    await client?.close();
  }
});

/** POST /api/streams/:sender/:streamId/renew */
app.post('/api/streams/:sender/:streamId/renew', async (req, res) => {
  let client: CantonStreamsClient | undefined;
  let lookupClient: CantonStreamsClient | undefined;
  try {
    const auth = await authorizeRequest(req, 'renew', authConfig);
    const sender = requirePartyId(req.params['sender'], 'sender');
    const streamId = requireId(req.params['streamId'], 'streamId');
    // Enforce: caller must be the sender (renew is sender-only)
    enforceRole(auth.party, getRequiredRole('renew'), sender);
    lookupClient = createClientForAuth(auth);
    const stream = await getStreamOrThrow(lookupClient, sender, streamId);
    client = createClientForAuthWithParties(auth, utilityMutationParties(stream));

    if (stream.config.settlementMode === SettlementMode.TokenStandardCustody) {
      const manualRef = optionalId(req.body?.['settlementReference'], 'settlementReference');

      const params = parseRenewParams(req.body);

      if (manualRef) {
        // Manual mode: caller already executed the top-up transfer and supplies the ref
        const result = await client.renew(sender, streamId, params);
        res.json(serializeForJson(result));
      } else {
        // Orchestrated mode: execute sender → escrow transfer, then renew on-ledger
        const actAs = utilityMutationParties(stream).concat([auth.party]);
        const result = await orchestrator.renew(
          client._transport,
          sender,
          streamId,
          params,
          actAs,
          logger,
        );
        res.json(serializeForJson(result));
      }
      return;
    }

    const params = parseRenewParams(req.body);
    const result = await client.renew(sender, streamId, params);
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'renew');
  } finally {
    await lookupClient?.close();
    await client?.close();
  }
});

/**
 * POST /api/streams/:sender/:streamId/finalize — service-only custody finalization.
 *
 * This route is reserved for custody workflows. The escrow operator
 * service uses this to finalize accepted stream requests by locking, splitting,
 * and transferring real holdings into escrow custody.
 *
 * Requires PROXY_SERVICE_TOKEN authentication.
 */
app.post('/api/streams/:sender/:streamId/finalize', async (req, res) => {
  let requestClient: CantonStreamsClient | undefined;
  let client: CantonStreamsClient | undefined;
  try {
    const sender = requirePartyId(req.params['sender'], 'sender');
    const streamId = requireId(req.params['streamId'], 'streamId');
    const acceptedRequestContractId = optionalId(
      req.body?.['acceptedRequestContractId'],
      'acceptedRequestContractId',
    );
    const settlementMode =
      typeof req.body?.['settlementMode'] === 'string'
        ? (req.body['settlementMode'] as SettlementMode)
        : undefined;

    if (settlementMode === SettlementMode.TokenStandardCustody) {
      const escrowOperator = authConfig.escrowOperator;
      if (!escrowOperator) {
        throw new AuthError(
          503,
          'service_not_configured',
          'TokenStandardCustody finalization requires PROXY_ESCROW_OPERATOR to be configured',
        );
      }

      const serviceActAs = [escrowOperator];
      requestClient = await createServiceClient(req, []);
      const acceptedRequest = await getAcceptedTokenStandardRequestOrThrow(
        requestClient,
        serviceActAs,
        sender,
        streamId,
        acceptedRequestContractId,
      );

      if (!acceptedRequest.config.recipient) {
        throw new AuthError(
          500,
          'accepted_request_invalid',
          'Accepted token-standard request is missing recipient',
        );
      }

      const actAs = [escrowOperator];
      client = await createServiceClient(req, []);

      const manualRef = optionalId(req.body?.['settlementReference'], 'settlementReference');

      if (!manualRef) {
        const result = await orchestrator.finalize(
          client._transport,
          sender,
          streamId,
          escrowOperator,
          actAs,
          logger,
          acceptedRequest.contractId || acceptedRequestContractId,
        );
        res.json(serializeForJson(result));
        return;
      }
    } else {
      requestClient = await createServiceClient(req, []);
      const request = await getPendingRequestOrThrow(requestClient, sender, streamId);
      const recipient = request.config.recipient;
      const registrar = request.config.instrumentRef?.issuer ?? '';
      client = await createServiceClient(req, [sender, recipient, registrar]);
    }

    const finalizeParams =
      settlementMode === SettlementMode.TokenStandardCustody
        ? {
            escrowReference: optionalId(req.body?.['escrowReference'], 'escrowReference'),
            settlementReference: optionalId(
              req.body?.['settlementReference'],
              'settlementReference',
            ),
            confirmedEscrowAmount: optionalAmount(
              req.body?.['confirmedEscrowAmount'],
              'confirmedEscrowAmount',
            ),
          }
        : undefined;
    const result = await client.finalizeEscrow(
      sender,
      streamId,
      acceptedRequestContractId,
      settlementMode,
      finalizeParams,
    );
    res.json(result);
  } catch (err) {
    handleError(res, err, 'finalize');
  } finally {
    await requestClient?.close();
    await client?.close();
  }
});

// ---------------------------------------------------------------------------
// V1 transfer-instruction lane routes (/api/v1/streams)
//
// Parallel to the SDK-backed V2 /api/streams group above; does NOT touch the
// gRPC client. The settle path is the proven scheduler code (ported in
// v1-lane.ts). It supports two V1 modes:
//   1. direct delivery: payer holds unlocked Amulet/CC and pays each cycle via
//      TransferFactory_Transfer; and
//   2. receiver-claim: payer funds a V1 Allocation + ReceiverClaimV1 once, then
//      the recipient claims after unlockAt. This second mode needs the V1 shim
//      DAR vetted on the payer participant, so it is for controlled validators,
//      not arbitrary hosted-wallet participants.
// An optional on-ledger StreamAdmin contract remains the per-stream
// observability record, advanced per settled cycle via Sync_Iteration.
// ---------------------------------------------------------------------------

/** POST /api/v1/streams — create a V1 stream (agreement row + optional StreamAdmin). */
app.post('/api/v1/streams', async (req, res) => {
  try {
    // Reuse the existing user-auth + sender-role enforcement: the caller must
    // be the payer (the on-chain sender for both transfer and Sync_Iteration).
    const auth = await authorizeRequest(req, 'create', authConfig);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const payerParty = (body['payerParty'] as string | undefined)
      ?? (body['sender'] as string | undefined)
      ?? auth.party;
    enforceRole(auth.party, getRequiredRole('create'), payerParty);

    // Per-stream asset (whitelist-gated). Absent or 'cc' ⇒ the default CC asset
    // (no per-stream instrument stored, so CC streams settle exactly as before).
    // A non-CC key must resolve to a configured, streamable asset or the create
    // is rejected — a stream is never created against an unroutable instrument.
    const assetKey =
      typeof body['assetKey'] === 'string' ? (body['assetKey'] as string).trim() : undefined;
    let instrument: CreateV1StreamInput['instrument'];
    if (assetKey && assetKey !== 'cc') {
      const asset = resolveStreamAsset(assetKey);
      if (!asset) {
        return res.status(400).json({
          error: `unknown or unconfigured asset "${assetKey}"`,
          reason: 'unknown_asset',
        });
      }
      instrument = {
        admin: asset.instrumentAdmin,
        id: asset.instrumentId,
        holdingTemplateId: asset.holdingTemplateId || undefined,
        registryApiUrl: asset.registryApiUrl || undefined,
        transferVersion: asset.transferVersion,
        decimals: asset.decimals,
      };
    }

    const input: CreateV1StreamInput = {
      streamId: (body['streamId'] as string | undefined) ?? (body['id'] as string | undefined),
      appId: body['appId'] as string | undefined,
      ...(readExternalRef(req) ? { externalRef: readExternalRef(req) } : {}),
      payerParty,
      recipientParty: (body['recipientParty'] as string | undefined)
        ?? (body['recipient'] as string | undefined)
        ?? '',
      ratePerCycle: body['ratePerCycle'] as string | undefined,
      amount: body['amount'] as string | undefined,
      cadence: body['cadence'] as CreateV1StreamInput['cadence'],
      effectiveFrom: body['effectiveFrom'] as string | undefined,
      termEnd: body['termEnd'] as string | undefined,
      arrearsPolicy: body['arrearsPolicy'] as CreateV1StreamInput['arrearsPolicy'],
      totalDeposited: body['totalDeposited'] as string | undefined,
      createAdminRecord: body['createAdminRecord'] === true,
      cancellable: body['cancellable'] as boolean | undefined,
      observers: body['observers'] as string[] | undefined,
      ...(assetKey ? { assetKey } : {}),
      ...(instrument ? { instrument } : {}),
    };

    const view = await v1Lane.createStream(input);
    res.status(201).json(serializeForJson(view));
  } catch (err) {
    handleError(res, err, 'createV1Stream');
  }
});

/** GET /api/v1/streams — list V1 streams (proxy state + on-ledger StreamAdmin progress). */
app.get('/api/v1/streams', async (req, res) => {
  try {
    // Scope the listing to the caller: only streams where they are payer or
    // recipient are returned, so one wallet can't enumerate another's streams.
    const auth = await authorizeRequest(req, 'query', authConfig);
    const streams = await v1Lane.listStreams(auth.party);
    res.json(serializeForJson(streams));
  } catch (err) {
    handleError(res, err, 'listV1Streams');
  }
});

/** GET /api/v1/streams/:id — V1 stream detail incl. settled cycles + on-ledger record. */
app.get('/api/v1/streams/:id', async (req, res) => {
  try {
    // Only the payer or recipient may read a V1 stream's terms/history.
    const auth = await authorizeRequest(req, 'query', authConfig);
    const view = await v1Lane.getStream(req.params['id']!, auth.party);
    res.json(serializeForJson(view));
  } catch (err) {
    handleError(res, err, 'getV1Stream');
  }
});

/** POST /api/v1/streams/:id/settle — trigger one settle cycle now (on-demand). */
app.post('/api/v1/streams/:id/settle', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'create', authConfig);
    // Read-scope check first (payer or recipient); then restrict settle to payer.
    const view = await v1Lane.getStream(req.params['id']!, auth.party);
    // Only the payer may move money out of their own wallet.
    enforceRole(auth.party, 'sender', view.agreement.payerParty);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await v1Lane.settle(req.params['id']!, {
      force: body['force'] === true,
      amount: body['amount'] as string | undefined,
    });
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'settleV1Stream');
  }
});

/**
 * POST /api/v1/streams/:id/stop — halt a stream. Only the payer (sender) may
 * stop their own stream; accrual + settlement cease immediately.
 */
app.post('/api/v1/streams/:id/stop', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'create', authConfig);
    const view = await v1Lane.getStream(req.params['id']!, auth.party);
    enforceRole(auth.party, 'sender', view.agreement.payerParty);
    const result = await v1Lane.stopStream(req.params['id']!);
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'stopV1Stream');
  }
});

/**
 * POST /api/v1/streams/:id/prepare-settle — model 2 (wallet-submitted settle).
 * Forms the cycle's TransferFactory_Transfer (registry choice-context needs the
 * whitelisted egress, so it must happen here) and returns the ready-to-submit
 * command + disclosed contracts for the payer's WALLET to submit through its own
 * participant. Nothing is settled until POST /record-settle confirms the commit.
 */
app.post('/api/v1/streams/:id/prepare-settle', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'create', authConfig);
    const view = await v1Lane.getStream(req.params['id']!, auth.party);
    enforceRole(auth.party, 'sender', view.agreement.payerParty);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await v1Lane.prepareSettle(req.params['id']!, {
      force: body['force'] === true,
      amount: body['amount'] as string | undefined,
      holdings: body['holdings'] as { cid: string; amount: number }[] | undefined,
    });
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'prepareSettleV1Stream');
  }
});

/**
 * POST /api/v1/streams/:id/record-settle — model 2 phase 2. Records a cycle the
 * payer's wallet already committed (idempotent on updateId).
 */
app.post('/api/v1/streams/:id/record-settle', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'create', authConfig);
    const view = await v1Lane.getStream(req.params['id']!, auth.party);
    enforceRole(auth.party, 'sender', view.agreement.payerParty);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const proof = body['transferProof'];
    const result = await v1Lane.recordSettle(req.params['id']!, {
      updateId: body['updateId'] as string,
      amount: body['amount'] as string,
      ref: body['ref'] as string | undefined,
      executeBefore: body['executeBefore'] as string | undefined,
      ...(proof && typeof proof === 'object' ? { transferProof: proof as TransferProof } : {}),
    });
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'recordSettleV1Stream');
  }
});

/**
 * POST /api/v1/streams/:id/recover-pending — self-heal a settle that committed
 * on-ledger but whose record was lost (e.g. the payer's wallet threw a false
 * rejection after the transfer committed). Records any active, untracked offer.
 */
app.post('/api/v1/streams/:id/recover-pending', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'create', authConfig);
    const view = await v1Lane.getStream(req.params['id']!, auth.party);
    enforceRole(auth.party, 'sender', view.agreement.payerParty);
    const result = await v1Lane.recoverPendingOffers(req.params['id']!);
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'recoverPendingV1Stream');
  }
});

/**
 * POST /api/v1/streams/:id/prepare-allocation — receiver-claim phase 1.
 * Forms AllocationFactory_Allocate for Alice's wallet. By default the proxy
 * sets executor == recipient so Bob can later claim solo from his wallet.
 */
app.post('/api/v1/streams/:id/prepare-allocation', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'create', authConfig);
    const view = await v1Lane.getStream(req.params['id']!, auth.party);
    enforceRole(auth.party, 'sender', view.agreement.payerParty);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await v1Lane.prepareReceiverAllocation(req.params['id']!, {
      force: body['force'] === true,
      amount: body['amount'] as string | undefined,
      holdings: body['holdings'] as { cid: string; amount: number }[] | undefined,
      executor: body['executor'] as string | undefined,
      unlockAt: body['unlockAt'] as string | undefined,
      expiresAt: body['expiresAt'] as string | undefined,
    });
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'prepareAllocationV1Stream');
  }
});

/**
 * POST /api/v1/streams/:id/record-allocation — receiver-claim phase 2.
 * Records the Allocation cid Alice's wallet created. The caller supplies the
 * cid because hosted wallet submit responses do not reliably expose created
 * contract ids.
 */
app.post('/api/v1/streams/:id/record-allocation', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'create', authConfig);
    const view = await v1Lane.getStream(req.params['id']!, auth.party);
    enforceRole(auth.party, 'sender', view.agreement.payerParty);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await v1Lane.recordReceiverAllocation(req.params['id']!, {
      allocationCid: body['allocationCid'] as string,
      allocationUpdateId: body['allocationUpdateId'] as string | undefined,
      amount: body['amount'] as string,
      ref: body['ref'] as string | undefined,
      cycle: Number(body['cycle']),
      executor: body['executor'] as string | undefined,
      unlockAt: body['unlockAt'] as string,
      expiresAt: body['expiresAt'] as string,
    });
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'recordAllocationV1Stream');
  }
});

/**
 * POST /api/v1/streams/:id/prepare-receiver-claim — receiver-claim phase 3.
 * Builds the ReceiverClaimV1 create command for Alice's wallet. This is the
 * sender's one-time consent that lets Bob claim later without Alice.
 */
app.post('/api/v1/streams/:id/prepare-receiver-claim', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'create', authConfig);
    const view = await v1Lane.getStream(req.params['id']!, auth.party);
    enforceRole(auth.party, 'sender', view.agreement.payerParty);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await v1Lane.prepareReceiverClaim(req.params['id']!, {
      cycle: body['cycle'] === undefined ? undefined : Number(body['cycle']),
      allocationCid: body['allocationCid'] as string | undefined,
    });
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'prepareReceiverClaimV1Stream');
  }
});

/**
 * POST /api/v1/streams/:id/record-receiver-claim — receiver-claim phase 4.
 * Records the ReceiverClaimV1 cid Alice's wallet created.
 */
app.post('/api/v1/streams/:id/record-receiver-claim', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'create', authConfig);
    const view = await v1Lane.getStream(req.params['id']!, auth.party);
    enforceRole(auth.party, 'sender', view.agreement.payerParty);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await v1Lane.recordReceiverClaim(req.params['id']!, {
      receiverClaimCid: body['receiverClaimCid'] as string,
      cycle: body['cycle'] === undefined ? undefined : Number(body['cycle']),
      allocationCid: body['allocationCid'] as string | undefined,
    });
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'recordReceiverClaimV1Stream');
  }
});

/**
 * POST /api/v1/streams/:id/prepare-claim — receiver-claim phase 5.
 * Fetches the live registry execute-transfer choice-context/disclosures and
 * returns Bob's ready-to-submit ReceiverClaimV1.Claim command.
 */
app.post('/api/v1/streams/:id/prepare-claim', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'withdraw', authConfig);
    const view = await v1Lane.getStream(req.params['id']!, auth.party);
    enforceRole(auth.party, 'recipient', view.agreement.payerParty, view.agreement.recipientParty);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await v1Lane.prepareClaim(req.params['id']!, {
      cycle: body['cycle'] === undefined ? undefined : Number(body['cycle']),
      allocationCid: body['allocationCid'] as string | undefined,
      receiverClaimCid: body['receiverClaimCid'] as string | undefined,
    });
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'prepareClaimV1Stream');
  }
});

/**
 * POST /api/v1/streams/:id/record-claim — receiver-claim phase 6.
 * Records Bob's wallet-submitted claim only after Scan confirms the update.
 */
app.post('/api/v1/streams/:id/record-claim', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'withdraw', authConfig);
    const view = await v1Lane.getStream(req.params['id']!, auth.party);
    enforceRole(auth.party, 'recipient', view.agreement.payerParty, view.agreement.recipientParty);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await v1Lane.recordClaim(req.params['id']!, {
      updateId: body['updateId'] as string,
      cycle: body['cycle'] === undefined ? undefined : Number(body['cycle']),
      allocationCid: body['allocationCid'] as string | undefined,
      receiverClaimCid: body['receiverClaimCid'] as string | undefined,
    });
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'recordClaimV1Stream');
  }
});

// ---------------------------------------------------------------------------
// Pending-offer lane (TransferInstruction Accept / Withdraw)
//
// Direct-delivery (preapproval) settles via /record-settle, which classifies
// the on-chain outcome from the Scan update: a settle that landed as a pending
// TransferInstruction is recorded as a pending offer (not "settled"). The
// recipient accepts it from their own wallet; the sender can withdraw/retry
// after expiry.
// ---------------------------------------------------------------------------

/**
 * POST /api/v1/streams/:id/prepare-accept — recipient accepts a pending offer.
 * Forms TransferInstruction_Accept (registry choice-context + disclosures).
 */
app.post('/api/v1/streams/:id/prepare-accept', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'withdraw', authConfig);
    const view = await v1Lane.getStream(req.params['id']!, auth.party);
    enforceRole(auth.party, 'recipient', view.agreement.payerParty, view.agreement.recipientParty);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await v1Lane.prepareAcceptTransfer(req.params['id']!, {
      transferInstructionCid: body['transferInstructionCid'] as string | undefined,
      cycle: body['cycle'] === undefined ? undefined : Number(body['cycle']),
    });
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'prepareAcceptV1Stream');
  }
});

/**
 * POST /api/v1/streams/:id/record-accept — record the recipient's accepted
 * transfer only after Scan confirms it committed. Advances settled/cycles.
 */
app.post('/api/v1/streams/:id/record-accept', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'withdraw', authConfig);
    const view = await v1Lane.getStream(req.params['id']!, auth.party);
    enforceRole(auth.party, 'recipient', view.agreement.payerParty, view.agreement.recipientParty);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await v1Lane.recordAcceptTransfer(req.params['id']!, {
      updateId: body['updateId'] as string,
      transferInstructionCid: body['transferInstructionCid'] as string | undefined,
      cycle: body['cycle'] === undefined ? undefined : Number(body['cycle']),
    });
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'recordAcceptV1Stream');
  }
});

/**
 * POST /api/v1/streams/:id/accept — model-1 hosted/dev-mode accept. The proxy
 * SUBMITS TransferInstruction_Accept on behalf of a recipient hosted on this
 * participant (no browser wallet, e.g. a validator-local party). Recipient-
 * scoped + Scan-verified, same proof bar as the wallet accept.
 */
app.post('/api/v1/streams/:id/accept', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'withdraw', authConfig);
    const view = await v1Lane.getStream(req.params['id']!, auth.party);
    enforceRole(auth.party, 'recipient', view.agreement.payerParty, view.agreement.recipientParty);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await v1Lane.acceptTransferHosted(req.params['id']!, {
      transferInstructionCid: body['transferInstructionCid'] as string | undefined,
      cycle: body['cycle'] === undefined ? undefined : Number(body['cycle']),
    });
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'acceptHostedV1Stream');
  }
});

/**
 * GET /api/v1/received — ledger-backed incoming view for the caller party:
 * pending offers awaiting accept + CC already delivered. Independent of the
 * proxy JSON store, so it surfaces transfers the proxy never created (raw
 * registry or wallet-sent) that the stream list cannot show.
 */
app.get('/api/v1/received', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'query', authConfig);
    const view = await v1Lane.listReceived(auth.party);
    res.json(serializeForJson(view));
  } catch (err) {
    handleError(res, err, 'listV1Received');
  }
});

/**
 * POST /api/v1/received/accept — recipient accepts a pending incoming offer by
 * contract id (model-1 hosted/dev-mode). The proxy submits
 * TransferInstruction_Accept as the caller; the ledger enforces the caller is
 * the offer's receiver, and the proxy only surfaces offers addressed to them.
 */
app.post('/api/v1/received/accept', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'withdraw', authConfig);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await v1Lane.acceptReceived(auth.party, body['transferInstructionCid'] as string);
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'acceptV1Received');
  }
});

/**
 * POST /api/v1/received/prepare-accept — model-2 (wallet) counterpart: returns
 * the TransferInstruction_Accept command + disclosed contracts for the caller's
 * WALLET to sign and submit on its own participant. Needed when the recipient is
 * NOT hosted on the proxy's participant (e.g. a Loop wallet party), so the proxy
 * can't submit for it but can still build the registry choice-context.
 */
app.post('/api/v1/received/prepare-accept', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'withdraw', authConfig);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const instrument =
      body['instrumentId'] === undefined ? undefined : parseInstrumentId(body['instrumentId']);
    if (instrument && !resolveAssetForInstrument(instrument)) {
      throw new AuthError(
        400,
        'unknown_asset',
        `Instrument ${instrument.id} (${instrument.admin}) is not a configured asset on this deployment`,
      );
    }
    const result = await v1Lane.prepareAcceptReceived(
      auth.party,
      body['transferInstructionCid'] as string,
      instrument,
    );
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'prepareAcceptV1Received');
  }
});

/**
 * POST /api/v1/streams/:id/prepare-withdraw — sender reclaims a pending
 * (unaccepted) offer. Forms TransferInstruction_Withdraw.
 */
app.post('/api/v1/streams/:id/prepare-withdraw', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'create', authConfig);
    const view = await v1Lane.getStream(req.params['id']!, auth.party);
    enforceRole(auth.party, 'sender', view.agreement.payerParty);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await v1Lane.prepareWithdrawTransfer(req.params['id']!, {
      transferInstructionCid: body['transferInstructionCid'] as string | undefined,
      cycle: body['cycle'] === undefined ? undefined : Number(body['cycle']),
    });
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'prepareWithdrawV1Stream');
  }
});

/**
 * POST /api/v1/streams/:id/record-withdraw — record the sender's withdrawal
 * once Scan confirms it. Marks the offer reclaimed (settled is NOT advanced).
 */
app.post('/api/v1/streams/:id/record-withdraw', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'create', authConfig);
    const view = await v1Lane.getStream(req.params['id']!, auth.party);
    enforceRole(auth.party, 'sender', view.agreement.payerParty);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await v1Lane.recordWithdrawTransfer(req.params['id']!, {
      updateId: body['updateId'] as string,
      transferInstructionCid: body['transferInstructionCid'] as string | undefined,
      cycle: body['cycle'] === undefined ? undefined : Number(body['cycle']),
    });
    res.json(serializeForJson(result));
  } catch (err) {
    handleError(res, err, 'recordWithdrawV1Stream');
  }
});

app.get('/api/distributions', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'query', authConfig);
    let records = await listDistributionsViaJson(requireDistributionOperator());
    if (!OPERATOR_READERS.has(auth.party)) {
      records = records.filter((record) => canReadDistribution(auth.party, record));
    }
    const streamId = req.query['streamId'];
    const status = req.query['status'];
    if (typeof streamId === 'string') {
      records = records.filter((record) => record.streamId === streamId);
    }
    if (typeof status === 'string') {
      records = records.filter((record) => record.status === status);
    }
    const fullAccess = OPERATOR_READERS.has(auth.party);
    res.json(
      serializeForJson(
        records.map((record) => withBatchName(projectDistributionFor(record, auth.party, fullAccess), records)),
      ),
    );
  } catch (err) {
    handleError(res, err, 'listDistributions');
  }
});

app.get('/api/distributions/:contractId', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'query', authConfig);
    const record = await getDistributionOrThrow(requireId(req.params['contractId'], 'contractId'));
    if (!canReadDistribution(auth.party, record)) {
      throw new AuthError(403, 'read_scope_violation', 'You are not a participant in this distribution');
    }
    res.json(
      serializeForJson(
        withBatchName(projectDistributionFor(record, auth.party, OPERATOR_READERS.has(auth.party))),
      ),
    );
  } catch (err) {
    handleError(res, err, 'getDistribution');
  }
});

function readIdempotencyKey(req: express.Request, body: Record<string, unknown>): string | undefined {
  const header = req.headers['idempotency-key'];
  const raw = typeof header === 'string' ? header : body['idempotencyKey'];
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || raw.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(raw)) {
    throw new AuthError(400, 'invalid_input', 'Invalid Idempotency-Key: use up to 128 letters, digits, ".", "_", ":" or "-"');
  }
  return raw;
}

function isPendingDistribution(record: DistributionRecordView): boolean {
  return record.status === 'AwaitingFunding' || record.status === 'AwaitingRecipients'
    ? record.settlementCount === 0
    : false;
}

function successorOf(streamId: string, siblings: ReadonlyArray<string>): string | undefined {
  const match = /^(.+)\.(r\d+)(?:-(\d+))?$/.exec(streamId);
  if (!match) return undefined;
  const revision = Number(match[3] ?? 1);
  return siblings
    .map((candidate) => /^(.+)\.(r\d+)(?:-(\d+))?$/.exec(candidate))
    .filter((found): found is RegExpExecArray => !!found && found[1] === match[1] && found[2] === match[2] && Number(found[3] ?? 1) > revision)
    .sort((left, right) => Number(left[3] ?? 1) - Number(right[3] ?? 1))[0]?.[0];
}

function withBatchName<T extends { streamId?: unknown; status?: unknown }>(
  view: T,
  siblings: ReadonlyArray<{ streamId?: unknown; status?: unknown }> = [],
): T & { name?: string } {
  if (typeof view.streamId !== 'string') return view;
  const batchId = batchIdOf(view.streamId);
  const name = distributionStore.name(batchId ?? view.streamId);
  const kind = batchId ? distributionStore.layout(batchId) : undefined;
  const ids = siblings.map((sibling) => sibling.streamId).filter((id): id is string => typeof id === 'string');
  const derivedNext = batchId && view.status === 'DistributionCancelled' ? successorOf(view.streamId, ids) : undefined;
  const derivedPrevious = batchId
    ? siblings.find(
        (sibling) =>
          typeof sibling.streamId === 'string' &&
          sibling.status === 'DistributionCancelled' &&
          successorOf(sibling.streamId, ids) === view.streamId,
      )?.streamId
    : undefined;
  const replacedBy = distributionStore.replacedBy(view.streamId) ?? derivedNext;
  const replaces = distributionStore.replaces(view.streamId) ?? (typeof derivedPrevious === 'string' ? derivedPrevious : undefined);
  return {
    ...view,
    ...(batchId ? { batchId } : {}),
    ...(name ? { name } : {}),
    ...(kind ? { kind } : {}),
    ...(replacedBy ? { replacedBy } : {}),
    ...(replaces ? { replaces } : {}),
  };
}

async function createSelfServeDistribution(
  req: express.Request,
  res: express.Response,
  caller: string,
): Promise<void> {
  const body = requireNonEmptyObject(req.body, 'request body');
  const operator = requireDistributionOperator();
  const now = new Date();
  const plan = validateSelfServeDistribution({
    caller,
    payerAccount:
      body['payerAccount'] === undefined
        ? { owner: caller, id: '' }
        : parseDistributionAccount(body['payerAccount'], 'payerAccount'),
    legs: parseDistributionLegs(body['legs']),
    periodSeconds: Number(body['periodSeconds']),
    startTime: requireDate(body['startTime'], 'startTime'),
    endTime: optionalDate(body['endTime'], 'endTime'),
    now,
  });
  validateDistributionInput(plan.grossAmountPerPeriod, plan.legs);
  const instrumentId = parseInstrumentId(body['instrumentId']);
  const asset = resolveAssetForInstrument(instrumentId);
  if (!asset) {
    throw new AuthError(
      400,
      'distribution_asset_unsupported',
      `Instrument ${instrumentId.id} (${instrumentId.admin}) is not a configured asset on this deployment`,
    );
  }
  distributionRegistryFor(instrumentId);
  plan.legs.forEach((leg, index) => {
    if (
      leg.rule.type === 'fixed' &&
      new Decimal(leg.rule.amountPerPeriod).decimalPlaces() > asset.decimals
    ) {
      throw new AuthError(
        400,
        'invalid_batch_stream',
        `Recipient ${index + 1}: ${asset.displayName} amounts allow at most ${asset.decimals} decimal places`,
      );
    }
  });
  const name = readBatchName(body['name']);
  const layout = readStreamLayout(body['kind'], plan.legs.length);
  const idempotencyKey = readIdempotencyKey(req, body);
  const batchId = idempotencyKey ? selfServeStreamId(caller, idempotencyKey) : crypto.randomUUID();
  const periodSeconds = Number(body['periodSeconds']);
  const startTime = requireDate(body['startTime'], 'startTime');
  const endTime = optionalDate(body['endTime'], 'endTime');
  const memberSummary = (records: ReadonlyArray<DistributionRecordView>) =>
    records.map((record) => ({
      streamId: record.streamId,
      legId: record.legs[0]!.legId,
      receiver: record.legs[0]!.receiver.owner,
    }));
  await serializeSelfServeCreate(async () => {
    const records = await listDistributionsViaJson(operator);
    const originals = membersOf(records, batchId).filter((record) => /^r\d+$/.test(record.legs[0]!.legId));
    const legacy = records.find((record) => record.streamId === batchId);
    if (originals.length > 0 || legacy) {
      const sample = originals[0] ?? legacy!;
      if (sample.payerAccount.owner !== caller) {
        throw new AuthError(409, 'batch_stream_conflict', 'Idempotency-Key is already in use');
      }
      const storedName = distributionStore.name(batchId);
      const storedLayout = distributionStore.layout(batchId);
      const combined = legacy ?? { ...sample, legs: originals.map((record) => record.legs[0]!) };
      const sameTerms = sameSelfServeTerms(combined, {
        instrumentId,
        periodSeconds,
        startTime,
        endTime,
        legs: plan.legs,
      });
      if (
        !sameTerms ||
        (name !== undefined && storedName !== undefined && name !== storedName) ||
        (storedLayout !== undefined && storedLayout !== layout) ||
        (layout !== undefined && legacy !== undefined)
      ) {
        throw new AuthError(
          409,
          'idempotency_key_reused',
          'This Idempotency-Key was already used for a batch stream with different terms; use a new key',
        );
      }
      if (name !== undefined && storedName === undefined) distributionStore.setName(batchId, name);
      if (layout !== undefined && storedLayout === undefined) distributionStore.setLayout(batchId, layout);
      const restoredName = distributionStore.name(batchId);
      const restoredLayout = distributionStore.layout(batchId);
      res.status(200).json({
        batchId,
        streamId: batchId,
        existing: true,
        members: memberSummary(originals),
        ...(legacy ? { contractId: legacy.contractId } : {}),
        ...(restoredName ? { name: restoredName } : {}),
        ...(restoredLayout ? { kind: restoredLayout } : {}),
      });
      return;
    }
    const pendingBatches = new Set(
      records
        .filter((record) => record.payerAccount.owner === caller && isPendingDistribution(record))
        .map((record) => batchIdOf(record.streamId) ?? record.streamId),
    ).size;
    if (pendingBatches >= DISTRIBUTION_MAX_PENDING_PER_PAYER) {
      throw new AuthError(
        429,
        'batch_stream_pending_limit',
        `You already have ${pendingBatches} batch streams waiting for funding or recipients; finish or cancel one first`,
      );
    }
    const nowMs = Date.now();
    if (distributionStore.createsSince(nowMs - 3_600_000, caller) >= DISTRIBUTION_CREATES_PER_HOUR) {
      throw new AuthError(429, 'batch_stream_rate_limited', 'Too many batch streams created in the last hour');
    }
    if (distributionStore.createsSince(nowMs - 86_400_000) >= DISTRIBUTION_DAILY_CREATE_LIMIT) {
      throw new AuthError(
        429,
        'batch_stream_daily_limit',
        'This deployment has reached its daily limit for new batch streams; try again later',
      );
    }
    if (name) distributionStore.setName(batchId, name);
    distributionStore.setLayout(batchId, layout);
    const result = await createDistributionsViaJson(
      plan.legs.map((leg) => ({
        streamId: memberStreamId(batchId, leg.legId),
        operator,
        payerAccount: plan.payerAccount,
        instrumentId,
        grossAmountPerPeriod:
          leg.rule.type === 'fixed' ? new Decimal(leg.rule.amountPerPeriod) : plan.grossAmountPerPeriod,
        periodSeconds,
        startTime,
        endTime,
        legs: [leg],
        fundingMode: 'EscrowFunding' as const,
        observers: [],
      })),
      `batch-create-${batchId}`,
    );
    distributionStore.recordCreate(caller, batchId, now);
    res.status(201).json({
      ...result,
      batchId,
      streamId: batchId,
      members: plan.legs.map((leg) => ({
        streamId: memberStreamId(batchId, leg.legId),
        legId: leg.legId,
        receiver: leg.receiver.owner,
      })),
      periods: plan.periods,
      ...(name ? { name } : {}),
      ...(layout ? { kind: layout } : {}),
    });
  });
}

app.post('/api/distributions', async (req, res) => {
  try {
    if (!isServiceTokenRequest(req, authConfig)) {
      const auth = await authorizeRequest(req, 'create', authConfig);
      await createSelfServeDistribution(req, res, auth.party);
      return;
    }
    await authorizeRequest(req, 'finalize', authConfig);
    const body = requireNonEmptyObject(req.body, 'request body');
    const operator = requireDistributionOperator();
    const streamId = requireId(body['streamId'] ?? crypto.randomUUID(), 'streamId');
    const payerAccount = parseDistributionAccount(body['payerAccount'], 'payerAccount');
    const grossAmountPerPeriod = requireAmount(
      body['grossAmountPerPeriod'],
      'grossAmountPerPeriod',
    );
    const legs = parseDistributionLegs(body['legs']);
    validateDistributionInput(grossAmountPerPeriod, legs);
    const periodSeconds = Number(body['periodSeconds']);
    if (!Number.isSafeInteger(periodSeconds) || periodSeconds <= 0) {
      throw new AuthError(400, 'invalid_input', 'Invalid periodSeconds: expected a positive integer');
    }
    const startTime = requireDate(body['startTime'], 'startTime');
    const endTime = optionalDate(body['endTime'], 'endTime');
    if (endTime && endTime <= startTime) {
      throw new AuthError(400, 'invalid_input', 'Invalid endTime: must be after startTime');
    }
    const instrumentId = parseInstrumentId(body['instrumentId']);
    if (!resolveAssetForInstrument(instrumentId)) {
      throw new AuthError(
        400,
        'distribution_asset_unsupported',
        `Instrument ${instrumentId.id} (${instrumentId.admin}) is not a configured asset on this deployment`,
      );
    }
    const result = await createDistributionViaJson({
      streamId,
      operator,
      payerAccount,
      instrumentId,
      grossAmountPerPeriod,
      periodSeconds,
      startTime,
      endTime,
      legs,
      fundingMode: parseFundingMode(body['fundingMode']),
      observers: [],
    });
    res.status(201).json({ ...result, streamId });
  } catch (err) {
    handleError(res, err, 'createDistribution');
  }
});

const batchLocks = new Map<string, Promise<unknown>>();

async function withBatchLock<T>(batchId: string, fn: () => Promise<T>): Promise<T> {
  const previous = batchLocks.get(batchId) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const tail = run.catch(() => undefined);
  batchLocks.set(batchId, tail);
  try {
    return await run;
  } finally {
    if (batchLocks.get(batchId) === tail) batchLocks.delete(batchId);
  }
}

const SETTLEMENT_SUBMISSION_WINDOW_MS =
  Math.max(60, Number(process.env['PROXY_SETTLEMENT_SUBMISSION_WINDOW_SECONDS'] ?? 600) || 600) * 1000;
const BATCH_AMOUNT_CHANGES_ENABLED = (process.env['PROXY_BATCH_AMOUNT_CHANGES'] ?? 'enabled').trim().toLowerCase() !== 'disabled';

function settlementInFlight(batchId: string, allocations: ReadonlyArray<StreamAllocation>): boolean {
  const pending = distributionStore.pendingSettlement(batchId);
  if (!pending) return false;
  const headLive = allocations.some((allocation) => allocation.cid === pending.headCid);
  if (!headLive || Date.now() - Date.parse(pending.preparedAt) >= SETTLEMENT_SUBMISSION_WINDOW_MS) {
    distributionStore.clearPendingSettlement(batchId, pending.headCid);
    return false;
  }
  return true;
}

function createAndExerciseCommand(
  templateId: string,
  createArguments: Record<string, unknown>,
  choice: string,
  choiceArgument: Record<string, unknown>,
): unknown {
  return { CreateAndExerciseCommand: { templateId, createArguments, choice, choiceArgument } };
}

async function submitBatchTransaction(input: {
  readonly tag: string;
  readonly instrumentId: DistributionRecordView['instrumentId'];
  readonly releases: ReadonlyArray<string>;
  readonly commands: ReadonlyArray<unknown>;
  readonly commandId?: string | undefined;
}): Promise<{ updateId: string }> {
  const operator = requireDistributionOperator();
  const registry = distributionRegistryFor(input.instrumentId);
  const cancels = await Promise.all(
    input.releases.map((allocationCid) =>
      allocationCancelCommand({
        operator,
        allocationCid,
        registryApiUrl: registry.registryApiUrl,
        registryToken: registry.registryToken,
      }),
    ),
  );
  const response = await submitViaJson(
    input.tag,
    [operator],
    [...cancels.map((cancel) => cancel.command), ...input.commands],
    {
      ...(input.commandId ? { commandId: input.commandId } : {}),
      disclosedContracts: mergeDisclosures(cancels.map((cancel) => cancel.disclosedContracts)),
    },
  );
  const updateId = (response as { updateId?: string })?.updateId;
  if (!updateId) throw new Error(`${input.tag} submitted but the ledger returned no updateId`);
  return { updateId };
}

function memberHolding(
  members: ReadonlyArray<DistributionRecordView>,
  except?: string,
): DistributionRecordView[] {
  const batchFunded = members.some((candidate) => candidate.fundingCount > 0);
  return members.filter(
    (candidate) =>
      candidate.streamId !== except &&
      !isClosedMember(candidate) &&
      (memberReserved(candidate).gt(0) ||
        (candidate.status === 'AwaitingFunding' && candidate.fundingCount === 0 && (batchFunded || !except))),
  );
}

async function batchMembers(batchId: string): Promise<DistributionRecordView[]> {
  const members = membersOf(await listDistributionsViaJson(requireDistributionOperator()), batchId);
  if (members.length === 0) throw new AuthError(404, 'batch_not_found', 'Batch stream not found');
  return members;
}

function payerHeadOf(
  allocations: ReadonlyArray<StreamAllocation>,
  members: ReadonlyArray<DistributionRecordView>,
): StreamAllocation | undefined {
  const payer = members[0]!.payerAccount.owner;
  const fundingIds = new Set(members.map((member) => member.lastFundingId).filter(Boolean));
  const heads = allocations.filter((allocation) => allocation.authorizer === payer);
  return heads.find((allocation) => allocation.settlementId && fundingIds.has(allocation.settlementId)) ?? heads[0];
}

function verificationError(err: unknown): unknown {
  if (err instanceof SettlementVerificationError) {
    return new AuthError(409, 'settlement_unverified', `${err.check}: ${err.message}`);
  }
  return err;
}

async function recordBatchSettlement(
  batchId: string,
  updateId: string,
): Promise<{ updateId?: string; recorded: string[]; skipped: string[]; unrecordable?: string[] }> {
  const operator = requireDistributionOperator();
  const update = await updateById(operator, updateId);
  const summary = summarizeGroupSettlement(update, batchId);
  if (!summary) {
    throw new AuthError(409, 'settlement_unverified', `not_a_settlement_of_this_batch: update ${updateId}`);
  }
  let members = await batchMembers(batchId);
  const paused = members.filter(
    (member) =>
      member.status === 'DistributionPaused' &&
      summary.legs.some((leg) => leg.streamId === member.streamId && leg.sequence === member.settlementCount + 1),
  );
  if (paused.length > 0) {
    distributionStore.setHolds(paused.map((member) => member.streamId), true);
    await submitRecordChoicesViaJson(
      'distribution-batch-resume',
      operator,
      paused.map((member) => ({ contractId: member.contractId, choice: 'ResumeDistribution', argument: {} })),
    );
    members = await batchMembers(batchId);
  }
  const choices: RecordChoice[] = [];
  const recorded: string[] = [];
  const skipped: string[] = [];
  const unrecordable: string[] = [];
  for (const leg of summary.legs) {
    const member = members.find((candidate) => candidate.streamId === leg.streamId);
    if (!member) {
      throw new AuthError(409, 'settlement_unverified', `leg_mismatch: ${leg.legId} is not a recipient of this batch`);
    }
    if (member.settlementIds.includes(updateId)) {
      skipped.push(member.streamId);
      continue;
    }
    if (isClosedMember(member)) {
      unrecordable.push(member.streamId);
      continue;
    }
    let verified;
    try {
      verified = verifyMemberSettlement(update, member);
    } catch (err) {
      throw verificationError(err);
    }
    const authorization = member.recipientAuthorizations[0]!;
    choices.push({
      contractId: member.contractId,
      choice: 'RecordDistributionSettlement',
      argument: settlementArgument({
        grossAmount: verified.grossAmount,
        grossAmountPerPeriod: member.grossAmountPerPeriod,
        legs: member.legs,
        settlementId: verified.updateId,
        settledAt: verified.settledAt,
        newAllocationCid: verified.newAllocationCid,
        newRecipientAuthorizations: verified.newRecipientAllocationCid
          ? [{ ...authorization, allocationCid: verified.newRecipientAllocationCid }]
          : [],
        expectedSequence: verified.sequence,
      }),
    });
    recorded.push(member.streamId);
  }
  let result: { updateId: string } | undefined;
  if (choices.length > 0) {
    result = await submitRecordChoicesViaJson(
      'distribution-batch-settlement',
      operator,
      choices,
      `${batchId}-record-${updateId.slice(-40)}`,
    );
  }
  if (paused.length > 0) {
    const refreshed = await batchMembers(batchId);
    const repause = refreshed.filter(
      (member) =>
        member.status === 'DistributionActive' && paused.some((previous) => previous.streamId === member.streamId),
    );
    if (repause.length > 0) {
      await submitRecordChoicesViaJson(
        'distribution-batch-pause',
        operator,
        repause.map((member) => ({ contractId: member.contractId, choice: 'PauseDistribution', argument: {} })),
      );
    }
    distributionStore.setHolds(paused.map((member) => member.streamId), false);
  }
  distributionStore.clearPendingSettlement(batchId, summary.payerAllocationCid);
  if (unrecordable.length > 0) {
    distributionStore.openIncident(
      {
        id: `${batchId}:${updateId}:unrecordable_payment`,
        batchId,
        kind: 'unrecordable_payment',
        updateId,
        streamIds: unrecordable,
        detail: 'A settlement paid recipients whose streams were already closed',
      },
      new Date(),
    );
    logger.error({ batchId, updateId, unrecordable }, 'Batch settlement paid a recipient whose stream is already closed');
  }
  return {
    ...(result ? { updateId: result.updateId } : {}),
    recorded,
    skipped,
    ...(unrecordable.length > 0 ? { unrecordable } : {}),
  };
}

async function releaseBatch(
  batchId: string,
  reason: string,
): Promise<{ released: string[]; cancelled: string[]; reason: string; updateId?: string }> {
  const operator = requireDistributionOperator();
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await reconcilePayments(batchId);
    const members = await batchMembers(batchId);
    const allocations = await listBatchAllocations(operator, batchId);
    const open = members.filter((member) => !isClosedMember(member));
    if (allocations.length === 0 && open.length === 0) return { released: [], cancelled: [], reason };
    try {
      const result = await submitBatchTransaction({
        tag: 'distribution-batch-release',
        instrumentId: members[0]!.instrumentId,
        releases: allocations.map((allocation) => allocation.cid),
        commands: open.map((member) =>
          exerciseCommand(DISTRIBUTION_STREAM_TID, member.contractId, 'CancelDistribution', {
            releasedAllocationCid: member.currentAllocationCid ?? null,
          }),
        ),
      });
      const remaining = await listBatchAllocations(operator, batchId);
      if (remaining.length > 0) {
        throw new AuthError(
          409,
          'allocation_release_incomplete',
          `${remaining.length} allocation(s) for this batch are still active; retry to release them`,
        );
      }
      return {
        released: allocations.map((allocation) => allocation.cid),
        cancelled: open.map((member) => member.streamId),
        reason,
        updateId: result.updateId,
      };
    } catch (err) {
      if (err instanceof AuthError) throw err;
      lastError = err;
    }
  }
  throw lastError;
}

async function pendingSettlements(
  batchId: string,
  members: ReadonlyArray<DistributionRecordView>,
): Promise<{ settlements: Array<[string, number]>; withdrawn: DistributionRecordView[] }> {
  const operator = requireDistributionOperator();
  const settlements = new Map<string, number>();
  const withdrawn: DistributionRecordView[] = [];
  for (const member of members) {
    if (member.status !== 'DistributionActive' && member.status !== 'DistributionPaused') continue;
    const authorization = member.recipientAuthorizations[0];
    if (!authorization) continue;
    const fate = await contractFate(operator, authorization.allocationCid);
    if (fate.kind !== 'archived') continue;
    const consumption = classifyAllocationConsumption(
      await updateByOffset(operator, fate.offset),
      authorization.allocationCid,
      member.streamId,
      batchId,
    );
    if (consumption.kind === 'settled') settlements.set(consumption.updateId, Number(fate.offset));
    else if (consumption.kind === 'released') withdrawn.push(member);
    else {
      throw new AuthError(
        409,
        'reconcile_unclassified',
        `${member.streamId}: authorization consumed by update ${consumption.updateId}, which is not a settlement or release of this batch`,
      );
    }
  }
  return { settlements: [...settlements].sort((left, right) => left[1] - right[1]), withdrawn };
}

async function reconcilePayments(batchId: string): Promise<string[]> {
  const operator = requireDistributionOperator();
  const recorded: string[] = [];
  let members = await batchMembers(batchId);
  for (let pass = 0; pass < 3; pass += 1) {
    const pending = await pendingSettlements(batchId, members);
    if (pending.settlements.length === 0 && pending.withdrawn.length === 0) break;
    for (const [updateId] of pending.settlements) {
      recorded.push(...(await recordBatchSettlement(batchId, updateId)).recorded);
    }
    if (pending.settlements.length === 0 && pending.withdrawn.length > 0) {
      await submitRecordChoicesViaJson(
        'distribution-batch-withdrawn',
        operator,
        pending.withdrawn.map((member) => ({
          contractId: member.contractId,
          choice: 'CancelDistribution',
          argument: { releasedAllocationCid: null },
        })),
      );
    }
    members = await batchMembers(batchId);
  }
  return recorded;
}

async function reconcileBatch(batchId: string): Promise<{ state: string } & Record<string, unknown>> {
  const operator = requireDistributionOperator();
  const recorded = await reconcilePayments(batchId);
  let members = await batchMembers(batchId);
  const activate = members.filter(
    (member) =>
      member.status === 'AwaitingRecipients' &&
      member.fundingCount > 0 &&
      configuredDistributionReceiverAccounts(member).every((account) =>
        member.recipientAuthorizations.some(
          (authorization) =>
            authorization.receiver.owner === account.owner && (authorization.receiver.id ?? '') === (account.id ?? ''),
        ),
      ),
  );
  const held = members.filter(
    (member) => member.status === 'DistributionActive' && distributionStore.held(member.streamId),
  );
  if (activate.length > 0 || held.length > 0) {
    await submitRecordChoicesViaJson('distribution-batch-recover-state', operator, [
      ...activate.map((member) => ({ contractId: member.contractId, choice: 'ActivateDistribution', argument: {} })),
      ...held.map((member) => ({ contractId: member.contractId, choice: 'PauseDistribution', argument: {} })),
    ]);
    for (const member of activate) distributionStore.markActivated(member.streamId, new Date());
    distributionStore.setHolds(held.map((member) => member.streamId), false);
    members = await batchMembers(batchId);
  }
  const openIncidents = distributionStore.incidents({ batchId, open: true }).map((incident) => incident.id);
  const recovered = {
    ...(activate.length > 0 ? { activated: activate.map((member) => member.streamId) } : {}),
    ...(held.length > 0 ? { repaused: held.map((member) => member.streamId) } : {}),
    ...(openIncidents.length > 0 ? { incidents: openIncidents } : {}),
  };
  const allocations = await listBatchAllocations(operator, batchId);
  if (memberHolding(members).length === 0) {
    if (allocations.length === 0) {
      return { state: recorded.length > 0 ? 'recorded' : 'idle', recorded, ...recovered };
    }
    const again = await pendingSettlements(batchId, members);
    if (again.settlements.length > 0) return { state: 'retry', recorded, ...recovered };
    return { state: 'released', recorded, ...recovered, ...(await releaseBatch(batchId, 'nothing_left_to_pay')) };
  }
  const funded = members.filter((member) => member.fundingCount > 0 && !isClosedMember(member));
  if (funded.length === 0) return { state: recorded.length > 0 ? 'recorded' : 'idle', recorded, ...recovered };
  const head = payerHeadOf(allocations, members);
  const reserved = members.reduce((sum, member) => sum.plus(memberReserved(member)), new Decimal(0));
  const deadlines = funded
    .map((member) => (member.currentSettlementDeadline ? Date.parse(member.currentSettlementDeadline) : Number.NaN))
    .filter(Number.isFinite);
  if (!head && reserved.gt(0)) {
    const again = await pendingSettlements(batchId, members);
    if (again.settlements.length === 0) {
      return { state: 'released', recorded, ...recovered, ...(await releaseBatch(batchId, 'allocation_released')) };
    }
    return { state: 'retry', recorded, ...recovered };
  }
  if (head && reserved.gt(0) && deadlines.length > 0 && Math.min(...deadlines) < Date.now()) {
    return { state: 'released', recorded, ...recovered, ...(await releaseBatch(batchId, 'deadline_passed')) };
  }
  const unfunded = members.filter((member) => member.status === 'AwaitingFunding' && member.fundingCount === 0);
  const fundedNow: string[] = [];
  if (head && unfunded.length > 0 && !settlementInFlight(batchId, allocations)) {
    let available = new Decimal(head.reserved ?? 0).minus(reserved);
    const choices: RecordChoice[] = [];
    for (const member of unfunded) {
      const need = new Decimal(member.grossAmountPerPeriod).times(scheduledPeriods(member));
      if (need.lte(0) || need.gt(available)) continue;
      const deadline = funded[0]!.currentSettlementDeadline;
      if (!deadline || !head.settlementId) continue;
      choices.push({
        contractId: member.contractId,
        choice: 'RecordDistributionFunding',
        argument: fundingArgument({
          amount: need,
          fundingId: head.settlementId,
          allocationCid: head.cid,
          settlementDeadline: new Date(deadline),
          expectedSequence: member.fundingCount + 1,
        }),
      });
      fundedNow.push(member.streamId);
      available = available.minus(need);
    }
    if (choices.length > 0) await submitRecordChoicesViaJson('distribution-batch-refund-member', operator, choices);
  }
  const owed = fundedNow.length > 0
    ? (await batchMembers(batchId)).reduce((sum, member) => sum.plus(memberReserved(member)), new Decimal(0))
    : reserved;
  const shortfall = head?.reserved && owed.gt(head.reserved) ? owed.minus(head.reserved) : undefined;
  if (shortfall) logger.error({ batchId, owed: owed.toFixed(), reserved: head!.reserved!.toString() }, 'Batch reserve is below what its recipients are owed');
  return {
    state: recorded.length > 0 ? 'recorded' : 'live',
    recorded,
    ...recovered,
    ...(fundedNow.length > 0 ? { funded: fundedNow } : {}),
    ...(shortfall ? { reserveShortfall: shortfall.toFixed(10) } : {}),
  };
}

interface FundingTrace {
  readonly status: 'verified' | 'mismatch' | 'incomplete' | 'unfunded' | 'unsupported_instrument';
  readonly funded: Decimal;
  readonly paid: Decimal;
  readonly refunded: Decimal;
  readonly reserved: Decimal;
  readonly paidByStream: Map<string, Decimal>;
  readonly transactions: Array<Record<string, unknown>>;
  readonly problems: string[];
}

const MAX_FUNDING_STEPS = 1000;

async function traceBatchFunding(members: ReadonlyArray<DistributionRecordView>, batchId: string): Promise<FundingTrace> {
  const operator = requireDistributionOperator();
  const payer = members[0]!.payerAccount.owner;
  const instrument = members[0]!.instrumentId;
  const trace: FundingTrace = {
    status: 'verified',
    funded: new Decimal(0),
    paid: new Decimal(0),
    refunded: new Decimal(0),
    reserved: new Decimal(0),
    paidByStream: new Map(),
    transactions: [],
    problems: [],
  };
  const done = (status: FundingTrace['status'], problem?: string): FundingTrace => {
    if (problem) trace.problems.push(problem);
    return { ...trace, status: trace.problems.length > 0 && status === 'verified' ? 'mismatch' : status };
  };
  if (instrument.id !== 'Amulet') return done('unsupported_instrument');
  const start = members.find(
    (member) => /^r\d+$/.test(member.legs[0]?.legId ?? '') && member.fundingCount > 0 && member.originalAllocationId,
  )?.originalAllocationId;
  if (!start) {
    return members.some((member) => member.fundingCount > 0) ? done('incomplete', 'funding_allocation_unknown') : done('unfunded');
  }
  const created = await contractCreateArgument(operator, start);
  const fundedValue = created?.allocation?.nextIterationFunding?.[instrument.id];
  if (fundedValue === undefined) return done('incomplete', `funding_allocation_unreadable: ${start}`);
  let input = new Decimal(String(fundedValue));
  (trace as { funded: Decimal }).funded = input;
  let cid = start;
  for (let step = 0; step < MAX_FUNDING_STEPS; step += 1) {
    const fate = await contractFate(operator, cid);
    if (fate.kind === 'live') {
      (trace as { reserved: Decimal }).reserved = input;
      return done('verified');
    }
    if (fate.kind !== 'archived') return done('incomplete', `allocation_unreadable: ${cid}`);
    const found = traceFundingStep(await updateByOffset(operator, fate.offset), cid, batchId, payer);
    if (found.kind === 'unknown') return done('incomplete', `consumption_unclassified: ${found.updateId}`);
    trace.problems.push(...found.problems);
    const out = found.paid.plus(found.returned).plus(found.carried);
    if (!out.eq(input)) {
      trace.problems.push(`conservation_mismatch: ${found.updateId} moved ${out.toFixed()} of ${input.toFixed()}`);
    }
    (trace as { paid: Decimal }).paid = trace.paid.plus(found.paid);
    (trace as { refunded: Decimal }).refunded = trace.refunded.plus(found.returned);
    for (const [streamId, amount] of found.paidByStream) {
      trace.paidByStream.set(streamId, (trace.paidByStream.get(streamId) ?? new Decimal(0)).plus(amount));
    }
    trace.transactions.push({
      updateId: found.updateId,
      kind: found.kind,
      at: found.at,
      paid: found.paid.toFixed(10),
      refunded: found.returned.toFixed(10),
      reserved: found.carried.toFixed(10),
    });
    if (found.kind === 'settlement' && found.next) {
      cid = found.next;
      input = found.carried;
      continue;
    }
    if (found.carried.gt(0)) trace.problems.push(`reserve_without_allocation: ${found.updateId}`);
    return done('verified');
  }
  return done('incomplete', 'too_many_steps');
}

async function batchAccounting(batchId: string): Promise<Record<string, unknown>> {
  const operator = requireDistributionOperator();
  const members = await batchMembers(batchId);
  const allocations = await listBatchAllocations(operator, batchId);
  const payer = members[0]!.payerAccount.owner;
  const original = members
    .filter((member) => /^r\d+$/.test(member.legs[0]?.legId ?? ''))
    .reduce((sum, member) => sum.plus(member.totalFunded), new Decimal(0));
  const paid = members.reduce((sum, member) => sum.plus(member.totalGrossSettled), new Decimal(0));
  const reserved = allocations
    .filter((allocation) => allocation.authorizer === payer)
    .reduce((sum, allocation) => sum.plus(allocation.reserved ?? 0), new Decimal(0));
  const owed = members.reduce((sum, member) => sum.plus(memberReserved(member)), new Decimal(0));
  const calculated = original.minus(paid).minus(reserved);
  const consistent = calculated.gte(0) && reserved.gte(owed);
  const ledger = await traceBatchFunding(members, batchId);
  const discrepancies: Array<Record<string, string>> = [];
  if (ledger.status === 'verified' || ledger.status === 'mismatch') {
    const compare = (field: string, recorded: Decimal, onLedger: Decimal) => {
      if (!recorded.eq(onLedger)) discrepancies.push({ field, recorded: recorded.toFixed(10), ledger: onLedger.toFixed(10) });
    };
    compare('funded', original, ledger.funded);
    compare('paid', paid, ledger.paid);
    compare('reserved', reserved, ledger.reserved);
    compare('refunded', calculated, ledger.refunded);
    const streams = new Set([...members.map((member) => member.streamId), ...ledger.paidByStream.keys()]);
    for (const streamId of streams) {
      const recorded = new Decimal(members.find((member) => member.streamId === streamId)?.totalGrossSettled ?? 0);
      const onLedger = ledger.paidByStream.get(streamId) ?? new Decimal(0);
      if (!recorded.eq(onLedger)) {
        discrepancies.push({ field: 'paid', streamId, recorded: recorded.toFixed(10), ledger: onLedger.toFixed(10) });
      }
    }
  }
  const incidents = distributionStore.incidents({ batchId, open: true });
  return {
    batchId,
    funded: original.toFixed(10),
    paid: paid.toFixed(10),
    reserved: reserved.toFixed(10),
    owedToRecipients: owed.toFixed(10),
    awaitingRefund: Decimal.max(reserved.minus(owed), 0).toFixed(10),
    refunded: {
      calculated: calculated.toFixed(10),
      verified: ledger.status === 'verified' || ledger.status === 'mismatch' ? ledger.refunded.toFixed(10) : null,
    },
    consistent,
    verification: {
      status: ledger.status,
      ...(ledger.status === 'verified' || ledger.status === 'mismatch'
        ? {
            funded: ledger.funded.toFixed(10),
            paid: ledger.paid.toFixed(10),
            refunded: ledger.refunded.toFixed(10),
            reserved: ledger.reserved.toFixed(10),
            transactions: ledger.transactions,
          }
        : {}),
      problems: ledger.problems,
      discrepancies,
    },
    incidents,
    reconciled: consistent && ledger.status === 'verified' && discrepancies.length === 0 && incidents.length === 0,
  };
}

app.post('/api/batches/:batchId/prepare-funding', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'top-up', authConfig);
    const batchId = requireId(req.params['batchId'], 'batchId');
    const members = await batchMembers(batchId);
    const first = members[0]!;
    enforceRole(auth.party, getRequiredRole('top-up'), first.payerAccount.owner);
    const unfunded = members.filter((member) => member.status === 'AwaitingFunding' && member.fundingCount === 0);
    if (unfunded.length === 0 || members.some((member) => member.fundingCount > 0)) {
      throw new AuthError(409, 'distribution_already_funded', 'This batch stream is already funded');
    }
    const registry = distributionRegistryFor(first.instrumentId);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const holdingsRaw = body['inputHoldingCids'];
    if (!Array.isArray(holdingsRaw) || holdingsRaw.length === 0) {
      throw new AuthError(400, 'invalid_input', 'Invalid inputHoldingCids: expected at least one holding contract id');
    }
    const inputHoldingCids = holdingsRaw.map((cid, index) => requireId(cid, `inputHoldingCids[${index}]`));
    const scheduled = scheduledPeriods(first);
    const periods = body['periods'] === undefined ? scheduled : Number(body['periods']);
    if (!Number.isSafeInteger(periods) || periods < 1 || (scheduled > 0 && periods > scheduled)) {
      throw new AuthError(400, 'invalid_distribution_funding', `periods must be a whole number from 1 to ${scheduled}`);
    }
    if (scheduled > 0 && periods !== scheduled) {
      throw new AuthError(
        400,
        'full_funding_required',
        `Reserve the whole schedule: all ${scheduled} payments must be funded up front`,
      );
    }
    const requestedAt = optionalDate(body['requestedAt'], 'requestedAt') ?? new Date();
    const settlementDeadline = requireDate(body['settlementDeadline'], 'settlementDeadline');
    const lastDueAt = new Date(new Date(first.startTime).getTime() + periods * first.periodSeconds * 1000);
    if (settlementDeadline <= requestedAt || (lastDueAt > requestedAt && settlementDeadline < lastDueAt)) {
      throw new AuthError(
        400,
        'invalid_distribution_funding',
        `settlementDeadline must cover the funded runway through ${lastDueAt.toISOString()}`,
      );
    }
    const perPeriod = unfunded.reduce((sum, member) => sum.plus(member.grossAmountPerPeriod), new Decimal(0));
    const total = perPeriod.times(periods);
    const fundingId = batchFundingId(batchId, 1);
    const prepared = await prepareDistributionFunding({
      sender: auth.party,
      payerAccount: first.payerAccount,
      instrumentId: first.instrumentId,
      grossAmount: perPeriod,
      grossAmountPerPeriod: perPeriod,
      legs: unfunded.map(memberLeg),
      settlement: batchSettlementInfo({
        batchId,
        fundingId,
        operator: first.operator,
        requestedAt,
        settleBefore: settlementDeadline,
      }),
      settlementDeadline,
      requestedAt,
      inputHoldingCids,
      nextIterationFunding: { [first.instrumentId.id]: total },
      registryApiUrl: registry.registryApiUrl,
      allocationFactoryInterfaceId: DISTRIBUTION_ALLOCATION_FACTORY_INTERFACE_ID,
      registryToken: registry.registryToken,
      meta: {
        [BATCH_ID_META]: batchId,
        'cantonstreams.dev/funding-id': fundingId,
        'cantonstreams.dev/funded-periods': String(periods),
      },
    });
    res.json(
      serializeForJson({
        ...prepared,
        batchId,
        fundingId,
        periods,
        committedAmount: total.toFixed(10),
        members: unfunded.map((member) => ({
          streamId: member.streamId,
          amount: new Decimal(member.grossAmountPerPeriod).times(periods).toFixed(10),
        })),
      }),
    );
  } catch (err) {
    handleError(res, err, 'prepareBatchFunding');
  }
});

app.post('/api/batches/:batchId/record-funding', async (req, res) => {
  try {
    await authorizeRequest(req, 'finalize', authConfig);
    const batchId = requireId(req.params['batchId'], 'batchId');
    res.json(await withBatchLock(batchId, () => recordBatchFunding(batchId, req.body ?? {})));
  } catch (err) {
    handleError(res, err, 'recordBatchFunding');
  }
});

async function recordBatchFunding(batchId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  {
    const operator = requireDistributionOperator();
    const members = await batchMembers(batchId);
    const unfunded = members.filter((member) => member.status === 'AwaitingFunding' && member.fundingCount === 0);
    if (unfunded.length === 0 || members.some((member) => member.fundingCount > 0)) {
      return { state: 'idle' };
    }
    const fundingId = batchFundingId(batchId, 1);
    const payer = members[0]!.payerAccount.owner;
    const allocation = (await listBatchAllocations(operator, batchId)).find(
      (candidate) => candidate.authorizer === payer && candidate.settlementId === fundingId,
    );
    if (!allocation) throw new AuthError(409, 'funding_not_found', 'No payer funding for this batch is on the ledger');
    const claimed = optionalId(body['allocationCid'], 'allocationCid');
    if (claimed && claimed !== allocation.cid) {
      throw new AuthError(409, 'funding_mismatch', 'allocationCid is not this batch\'s funding on the ledger');
    }
    const periods = allocation.fundedPeriods;
    const perPeriod = unfunded.reduce((sum, member) => sum.plus(member.grossAmountPerPeriod), new Decimal(0));
    if (
      !periods ||
      !Number.isSafeInteger(periods) ||
      !allocation.settlementDeadline ||
      perPeriod.times(periods).gt(allocation.reserved ?? 0)
    ) {
      throw new AuthError(409, 'funding_mismatch', 'The funding on the ledger does not cover this batch');
    }
    const result = await submitRecordChoicesViaJson(
      'distribution-batch-funding',
      operator,
      unfunded.map((member) => ({
        contractId: member.contractId,
        choice: 'RecordDistributionFunding',
        argument: fundingArgument({
          amount: new Decimal(member.grossAmountPerPeriod).times(periods),
          fundingId,
          allocationCid: allocation.cid,
          settlementDeadline: new Date(allocation.settlementDeadline!),
          expectedSequence: member.fundingCount + 1,
        }),
      })),
      `${batchId}-funding-${allocation.cid.slice(-40)}`,
    );
    return { ...result, allocationCid: allocation.cid, periods, members: unfunded.map((member) => member.streamId) };
  }
}

app.post('/api/batches/:batchId/prepare-settlement', async (req, res) => {
  try {
    await authorizeRequest(req, 'finalize', authConfig);
    const batchId = requireId(req.params['batchId'], 'batchId');
    res.json(await withBatchLock(batchId, () => prepareBatchSettlement(batchId, req.body ?? {})));
  } catch (err) {
    handleError(res, err, 'prepareBatchSettlement');
  }
});

async function prepareBatchSettlement(batchId: string, body: Record<string, unknown>): Promise<unknown> {
  {
    const operator = requireDistributionOperator();
    const members = await batchMembers(batchId);
    const first = members[0]!;
    const settledAt = optionalDate(body['settledAt'], 'settledAt') ?? new Date();
    if (settledAt.getTime() > Date.now()) {
      throw new AuthError(400, 'invalid_input', 'Invalid settledAt: must not be in the future');
    }
    const plan = planBatchSettlement(members, settledAt);
    if (plan.payments.length === 0) {
      throw new AuthError(409, 'distribution_not_due', 'No recipient has a complete unsettled period due');
    }
    const allocations = await listBatchAllocations(operator, batchId);
    const head = payerHeadOf(allocations, members);
    const live = new Set(allocations.map((allocation) => allocation.cid));
    const payments = plan.payments.filter((payment) => live.has(payment.allocationCid));
    if (!head || !head.settlementId || payments.length === 0) {
      throw new AuthError(409, 'needs_reconcile', 'The batch funding or a recipient authorization is no longer active; reconcile first');
    }
    if (head.reserved && plan.reservedBefore.gt(head.reserved)) {
      throw new AuthError(409, 'reserve_mismatch', 'Recorded recipient funding exceeds the funds reserved on the ledger');
    }
    const paid = payments.reduce((sum, payment) => sum.plus(payment.amount), new Decimal(0));
    const next = plan.reservedBefore.minus(paid);
    const registry = distributionRegistryFor(first.instrumentId);
    const integrator = INTEGRATOR_BY_PARTY.get(first.payerAccount.owner);
    const prepared = await prepareDistributionGroupSettlement({
      payerAccount: first.payerAccount,
      instrumentId: first.instrumentId,
      settlement: batchSettlementInfo({ batchId, fundingId: head.settlementId, operator, requestedAt: settledAt }),
      payerAllocationCid: head.cid,
      payerNextIterationFunding: next.gt(0) ? { [first.instrumentId.id]: next } : undefined,
      members: payments.map((payment) => ({
        leg: memberLeg(payment.record),
        amount: payment.amount,
        allocationCid: payment.allocationCid,
        rolled: payment.rolled,
        continues: payment.continues,
      })),
      registryApiUrl: registry.registryApiUrl,
      settlementFactoryInterfaceId: DISTRIBUTION_SETTLEMENT_FACTORY_INTERFACE_ID,
      registryToken: registry.registryToken,
      meta: {
        [BATCH_ID_META]: batchId,
        [LEG_PERIODS_META]: formatLegPeriods(payments),
        'cantonstreams.dev/v': '1',
        'cantonstreams.dev/settled-at': settledAt.toISOString(),
        ...(STREAMS_APP_ID ? { 'cantonstreams.dev/app': STREAMS_APP_ID } : {}),
        ...(integrator ? { 'cantonstreams.dev/integrator': integrator } : {}),
      },
    });
    distributionStore.setPendingSettlement(batchId, head.cid, new Date());
    return serializeForJson({
      ...prepared,
      batchId,
      settledAt,
      allocationCid: head.cid,
      nextIterationFunding: next,
      payments: payments.map((payment) => ({
        streamId: payment.record.streamId,
        legId: payment.record.legs[0]!.legId,
        sequence: payment.sequence,
        amount: payment.amount,
      })),
    });
  }
}

app.post('/api/batches/:batchId/record-settlement', async (req, res) => {
  try {
    await authorizeRequest(req, 'finalize', authConfig);
    const batchId = requireId(req.params['batchId'], 'batchId');
    const settlementId = requireId((req.body ?? {})['settlementId'], 'settlementId');
    res.json(await withBatchLock(batchId, () => recordBatchSettlement(batchId, settlementId)));
  } catch (err) {
    handleError(res, err, 'recordBatchSettlement');
  }
});

app.post('/api/batches/:batchId/reconcile', async (req, res) => {
  try {
    await authorizeRequest(req, 'finalize', authConfig);
    const batchId = requireId(req.params['batchId'], 'batchId');
    res.json(await withBatchLock(batchId, () => reconcileBatch(batchId)));
  } catch (err) {
    handleError(res, err, 'reconcileBatch');
  }
});

app.get('/api/batches/:batchId/accounting', async (req, res) => {
  try {
    const batchId = requireId(req.params['batchId'], 'batchId');
    const service = isServiceTokenRequest(req, authConfig);
    const auth = await authorizeRequest(req, service ? 'finalize' : 'query', authConfig);
    const members = await batchMembers(batchId);
    if (!service && !OPERATOR_READERS.has(auth.party)) {
      enforceRole(auth.party, getRequiredRole('cancel'), members[0]!.payerAccount.owner);
    }
    res.json(await batchAccounting(batchId));
  } catch (err) {
    handleError(res, err, 'batchAccounting');
  }
});

app.get('/api/batches/incidents', async (req, res) => {
  try {
    const service = isServiceTokenRequest(req, authConfig);
    const auth = await authorizeRequest(req, service ? 'finalize' : 'query', authConfig);
    if (!service && !OPERATOR_READERS.has(auth.party)) {
      throw new AuthError(403, 'role_mismatch', 'Only the operator can list batch incidents');
    }
    const status = typeof req.query['status'] === 'string' ? req.query['status'] : 'open';
    res.json(distributionStore.incidents(status === 'all' ? {} : { open: status !== 'resolved' }));
  } catch (err) {
    handleError(res, err, 'listBatchIncidents');
  }
});

app.post('/api/batches/:batchId/incidents/:incidentId/resolve', async (req, res) => {
  try {
    if (!isServiceTokenRequest(req, authConfig)) {
      throw new AuthError(403, 'role_mismatch', 'Only the operator service can resolve an incident');
    }
    await authorizeRequest(req, 'finalize', authConfig);
    const batchId = requireId(req.params['batchId'], 'batchId');
    const incidentId = String(req.params['incidentId'] ?? '');
    const resolution = typeof req.body?.resolution === 'string' ? req.body.resolution.trim() : '';
    if (!resolution || resolution.length > 500) {
      throw new AuthError(400, 'invalid_input', 'resolution must describe how the incident was resolved (at most 500 characters)');
    }
    const incident = distributionStore.incidents({ batchId }).find((candidate) => candidate.id === incidentId);
    if (!incident) throw new AuthError(404, 'incident_not_found', 'No such incident for this batch');
    res.json(distributionStore.resolveIncident(incident.id, resolution, new Date()));
  } catch (err) {
    handleError(res, err, 'resolveBatchIncident');
  }
});

app.post('/api/batches/:batchId/settlement-rejected', async (req, res) => {
  try {
    if (!isServiceTokenRequest(req, authConfig)) {
      throw new AuthError(403, 'role_mismatch', 'Only the operator service can report a rejected settlement');
    }
    await authorizeRequest(req, 'finalize', authConfig);
    const batchId = requireId(req.params['batchId'], 'batchId');
    const allocationCid = requireId((req.body ?? {})['allocationCid'], 'allocationCid');
    res.json(
      await withBatchLock(batchId, async () => {
        const pending = distributionStore.pendingSettlement(batchId);
        if (!pending || pending.headCid !== allocationCid) return { cleared: false };
        const live = await listBatchAllocations(requireDistributionOperator(), batchId);
        if (!live.some((allocation) => allocation.cid === allocationCid)) {
          await reconcilePayments(batchId);
          return { cleared: false, reason: 'allocation_consumed' };
        }
        distributionStore.clearPendingSettlement(batchId, allocationCid);
        return { cleared: true };
      }),
    );
  } catch (err) {
    handleError(res, err, 'settlementRejected');
  }
});

async function requireBatchPayer(req: express.Request, batchId: string): Promise<DistributionRecordView[]> {
  const service = isServiceTokenRequest(req, authConfig);
  const auth = await authorizeRequest(req, service ? 'finalize' : 'cancel', authConfig);
  const members = await batchMembers(batchId);
  if (!service) enforceRole(auth.party, getRequiredRole('cancel'), members[0]!.payerAccount.owner);
  return members;
}

app.post('/api/batches/:batchId/cancel', async (req, res) => {
  try {
    const batchId = requireId(req.params['batchId'], 'batchId');
    await requireBatchPayer(req, batchId);
    const reason = isServiceTokenRequest(req, authConfig) ? 'operator_cancelled' : 'payer_cancelled';
    res.json(
      await withBatchLock(batchId, async () => {
        await reconcilePayments(batchId);
        return releaseBatch(batchId, reason);
      }),
    );
  } catch (err) {
    handleError(res, err, 'cancelBatch');
  }
});

app.post('/api/batches/:batchId/state', async (req, res) => {
  try {
    const batchId = requireId(req.params['batchId'], 'batchId');
    await requireBatchPayer(req, batchId);
    const action = (req.body ?? {})['action'];
    if (action !== 'pause' && action !== 'resume') {
      throw new AuthError(400, 'invalid_input', 'Invalid action: expected pause or resume');
    }
    const updated = await withBatchLock(batchId, async () => {
      if (action === 'pause') await reconcilePayments(batchId);
      const members = await batchMembers(batchId);
      const targets = members.filter((member) =>
        action === 'pause' ? member.status === 'DistributionActive' : member.status === 'DistributionPaused',
      );
      if (targets.length > 0) {
        await submitRecordChoicesViaJson(
          `distribution-batch-${action}`,
          requireDistributionOperator(),
          targets.map((member) => ({
            contractId: member.contractId,
            choice: action === 'pause' ? 'PauseDistribution' : 'ResumeDistribution',
            argument: {},
          })),
        );
      }
      if (action === 'resume') distributionStore.setHolds(targets.map((member) => member.streamId), false);
      return targets.map((member) => member.streamId);
    });
    res.json({ updated });
  } catch (err) {
    handleError(res, err, 'changeBatchState');
  }
});

async function stopMember(record: DistributionRecordView): Promise<Record<string, unknown>> {
  const batchId = batchIdOf(record.streamId)!;
  const operator = requireDistributionOperator();
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await reconcilePayments(batchId);
    const members = await batchMembers(batchId);
    const member = members.find((candidate) => candidate.streamId === record.streamId);
    if (!member) throw new AuthError(404, 'distribution_not_found', 'Distribution not found');
    const payer = member.payerAccount.owner;
    const allocations = await listBatchAllocations(operator, batchId);
    const own = allocations.filter(
      (allocation) => allocation.memberStreamId === member.streamId && allocation.authorizer !== payer,
    );
    const heads = allocations.filter((allocation) => allocation.authorizer === payer);
    const closed = isClosedMember(member);
    const reserved = memberReserved(member);
    const releaseHeads = heads.length > 0 && memberHolding(members, member.streamId).length === 0;
    if (closed && own.length === 0 && !releaseHeads) {
      if (member.status === 'DistributionCancelled') {
        return { streamId: member.streamId, state: 'stopped', refund: 'none', refundAmount: '0.0000000000', alreadyStopped: true };
      }
      throw new AuthError(409, 'distribution_closed', 'Payments to this recipient have already ended');
    }
    if (!closed && member.status === 'AwaitingFunding' && member.fundingCount > 0 && reserved.lte(0)) {
      throw new AuthError(409, 'distribution_closed', 'Payments to this recipient have already ended');
    }
    try {
      const result = await submitBatchTransaction({
        tag: 'distribution-member-stop',
        instrumentId: member.instrumentId,
        releases: [...own, ...(releaseHeads ? heads : [])].map((allocation) => allocation.cid),
        commands: closed
          ? []
          : [
              exerciseCommand(DISTRIBUTION_STREAM_TID, member.contractId, 'CancelDistribution', {
                releasedAllocationCid: null,
              }),
            ],
      });
      const live = new Set((await listBatchAllocations(operator, batchId)).map((allocation) => allocation.cid));
      if ([...own, ...(releaseHeads ? heads : [])].some((allocation) => live.has(allocation.cid))) {
        throw new AuthError(409, 'allocation_release_incomplete', 'An allocation for this recipient is still active; retry');
      }
      const refundAmount = releaseHeads
        ? heads.reduce((sum, allocation) => sum.plus(allocation.reserved ?? 0), new Decimal(0))
        : reserved;
      return {
        streamId: member.streamId,
        state: 'stopped',
        refund: releaseHeads ? 'now' : reserved.gt(0) ? 'next_payment' : 'none',
        refundAmount: refundAmount.toFixed(10),
        updateId: result.updateId,
      };
    } catch (err) {
      if (err instanceof AuthError) throw err;
      lastError = err;
    }
  }
  throw lastError;
}

async function requireMemberPayer(req: express.Request): Promise<DistributionRecordView> {
  const service = isServiceTokenRequest(req, authConfig);
  const auth = await authorizeRequest(req, service ? 'finalize' : 'cancel', authConfig);
  const record = await getDistributionOrThrow(requireId(req.params['contractId'], 'contractId'));
  if (!service) enforceRole(auth.party, getRequiredRole('cancel'), record.payerAccount.owner);
  return record;
}

for (const action of ['pause', 'resume'] as const) {
  app.post(`/api/distributions/:contractId/${action}`, async (req, res) => {
    try {
      const initial = await requireMemberPayer(req);
      const required = action === 'pause' ? 'DistributionActive' : 'DistributionPaused';
      const batchId = isBatchMember(initial) ? batchIdOf(initial.streamId) : undefined;
      const run = async () => {
        let record = initial;
        if (batchId) {
          if (action === 'pause') await reconcilePayments(batchId);
          record = (await batchMembers(batchId)).find((member) => member.streamId === initial.streamId) ?? initial;
        }
        if (record.status !== required) {
          throw new AuthError(
            409,
            action === 'pause' ? 'distribution_not_active' : 'distribution_not_paused',
            action === 'pause' ? 'Only active payments can be paused' : 'Only paused payments can be resumed',
          );
        }
        const result = await changeDistributionStateViaJson(requireDistributionOperator(), record.contractId, action);
        if (action === 'resume') distributionStore.setHolds([record.streamId], false);
        return result;
      };
      res.json(batchId ? await withBatchLock(batchId, run) : await run());
    } catch (err) {
      handleError(res, err, `${action}Distribution`);
    }
  });
}

app.post('/api/distributions/:contractId/change-amount', async (req, res) => {
  try {
    const initial = await requireMemberPayer(req);
    const batchId = batchIdOf(initial.streamId);
    if (!batchId || !isBatchMember(initial)) {
      throw new AuthError(409, 'not_a_batch_member', 'Only a recipient of a batch stream can have its amount changed');
    }
    if (!BATCH_AMOUNT_CHANGES_ENABLED) {
      throw new AuthError(409, 'amount_changes_disabled', 'Changing an amount is turned off here; stop the recipient and add a new batch instead');
    }
    const asset = resolveAssetForInstrument(initial.instrumentId);
    const amount = requireAmount((req.body ?? {})['amountPerPeriod'], 'amountPerPeriod');
    if (amount.lte(0) || amount.decimalPlaces() > (asset?.decimals ?? 10)) {
      throw new AuthError(400, 'invalid_input', `amountPerPeriod must be positive with at most ${asset?.decimals ?? 10} decimal places`);
    }
    res.json(await withBatchLock(batchId, () => changeMemberAmount(batchId, initial.streamId, amount)));
  } catch (err) {
    handleError(res, err, 'changeDistributionAmount');
  }
});

async function changeMemberAmount(batchId: string, streamId: string, amount: Decimal): Promise<Record<string, unknown>> {
  const operator = requireDistributionOperator();
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await reconcilePayments(batchId);
    const members = await batchMembers(batchId);
    const member = members.find((candidate) => candidate.streamId === streamId);
    if (!member || isClosedMember(member)) {
      throw new AuthError(409, 'distribution_closed', 'Payments to this recipient have already stopped');
    }
    const current = new Decimal(member.grossAmountPerPeriod);
    if (amount.eq(current)) throw new AuthError(400, 'invalid_input', 'The new amount is the same as the current amount');
    const periodMs = member.periodSeconds * 1000;
    const funded = member.fundingCount > 0;
    const remainingPeriods = funded
      ? new Decimal(member.totalFunded).minus(member.totalGrossSettled).div(current).floor().toNumber()
      : scheduledPeriods(member);
    if (remainingPeriods < 1) {
      throw new AuthError(409, 'distribution_closed', 'This recipient has no remaining payments to change');
    }
    const startTime = new Date(new Date(member.startTime).getTime() + member.settlementCount * periodMs);
    const endTime = new Date(startTime.getTime() + remainingPeriods * periodMs);
    const need = amount.times(remainingPeriods);
    const allocations = await listBatchAllocations(operator, batchId);
    const head = payerHeadOf(allocations, members);
    if (funded) {
      if (!head || !head.settlementId || !member.currentSettlementDeadline) {
        throw new AuthError(409, 'needs_reconcile', 'The batch funding is not active; try again shortly');
      }
      if (settlementInFlight(batchId, allocations)) {
        throw new AuthError(409, 'settlement_in_progress', 'A payment for this batch is being made; try again in a minute');
      }
      const others = members
        .filter((candidate) => candidate.streamId !== member.streamId)
        .reduce((sum, candidate) => sum.plus(memberReserved(candidate)), new Decimal(0));
      const available = new Decimal(head.reserved ?? 0).minus(others);
      if (need.gt(available)) {
        throw new AuthError(
          409,
          'insufficient_reserve',
          `Paying ${amount.toFixed()} for the remaining ${remainingPeriods} period(s) needs ${need.toFixed()} reserved, but only ${available.toFixed()} is available. Lower the amount, stop another recipient, or cancel and recreate the batch with more funds.`,
        );
      }
    }
    const leg = member.legs[0]!;
    const legId = nextLegId(members, leg.legId);
    const newStreamId = memberStreamId(batchId, legId);
    const createArguments = buildDistributionCreateArguments({
      streamId: newStreamId,
      operator,
      payerAccount: member.payerAccount as DistributionRecordView['payerAccount'] & { owner: string },
      instrumentId: member.instrumentId,
      grossAmountPerPeriod: amount,
      periodSeconds: member.periodSeconds,
      startTime,
      endTime,
      legs: [{ legId, receiver: leg.receiver, rule: { type: 'fixed', amountPerPeriod: amount.toFixed() } }],
      fundingMode: 'EscrowFunding',
      observers: [],
    });
    const own = allocations.filter(
      (candidate) => candidate.memberStreamId === member.streamId && candidate.authorizer !== member.payerAccount.owner,
    );
    try {
      await submitBatchTransaction({
        tag: 'distribution-change-amount',
        instrumentId: member.instrumentId,
        releases: own.map((allocation) => allocation.cid),
        commands: [
          exerciseCommand(DISTRIBUTION_STREAM_TID, member.contractId, 'CancelDistribution', { releasedAllocationCid: null }),
          funded
            ? createAndExerciseCommand(
                DISTRIBUTION_STREAM_TID,
                createArguments,
                'RecordDistributionFunding',
                fundingArgument({
                  amount: need,
                  fundingId: head!.settlementId!,
                  allocationCid: head!.cid,
                  settlementDeadline: new Date(member.currentSettlementDeadline!),
                  expectedSequence: 1,
                }),
              )
            : createCommand(DISTRIBUTION_STREAM_TID, createArguments),
        ],
        commandId: `${member.streamId}-change-${legId}`,
      });
    } catch (err) {
      if (err instanceof AuthError) throw err;
      lastError = err;
      continue;
    }
    distributionStore.setReplacement(member.streamId, newStreamId);
    return {
      oldStreamId: member.streamId,
      newStreamId,
      amountPerPeriod: amount.toFixed(),
      periods: remainingPeriods,
      startTime: startTime.toISOString(),
    };
  }
  throw lastError;
}

app.post('/api/distributions/:contractId/prepare-funding', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'top-up', authConfig);
    const contractId = requireId(req.params['contractId'], 'contractId');
    const record = await getDistributionOrThrow(contractId);
    enforceRole(auth.party, getRequiredRole('top-up'), record.payerAccount.owner);
    rejectBatchMember(record, 'prepare-funding');
    const fundedOutstanding = new Decimal(record.totalFunded).minus(record.totalGrossSettled);
    if (record.currentAllocationCid || !fundedOutstanding.eq(0)) {
      throw new AuthError(
        409,
        'distribution_already_funded',
        'The current allocation runway must be exhausted before another allocation is funded',
      );
    }
    const registry = distributionRegistryFor(record.instrumentId);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const inputHoldingCidsRaw = body['inputHoldingCids'];
    if (!Array.isArray(inputHoldingCidsRaw) || inputHoldingCidsRaw.length === 0) {
      throw new AuthError(
        400,
        'invalid_input',
        'Invalid inputHoldingCids: expected at least one holding contract id',
      );
    }
    const inputHoldingCids = inputHoldingCidsRaw.map((cid, index) =>
      requireId(cid, `inputHoldingCids[${index}]`),
    );
    const grossAmount = requireAmount(
      body['grossAmount'] ?? record.grossAmountPerPeriod,
      'grossAmount',
    );
    const periodAmount = new Decimal(record.grossAmountPerPeriod);
    if (!grossAmount.eq(periodAmount)) {
      throw new AuthError(
        400,
        'invalid_distribution_funding',
        'grossAmount must equal one configured distribution period; use nextIterationFunding for additional runway',
      );
    }
    validateDistributionInput(record.grossAmountPerPeriod, record.legs);
    const requestedAt = optionalDate(body['requestedAt'], 'requestedAt') ?? new Date();
    const settlementDeadline = requireDate(body['settlementDeadline'], 'settlementDeadline');
    if (settlementDeadline <= requestedAt) {
      throw new AuthError(
        400,
        'invalid_input',
        'Invalid settlementDeadline: must be after requestedAt',
      );
    }
    const fundingId = requireId(
      body['fundingId'] ?? `${record.streamId}:funding:${record.fundingCount + 1}`,
      'fundingId',
    );
    const requestedIterationFunding = parseAmountMap(
      body['nextIterationFunding'],
      'nextIterationFunding',
    );
    let committedAmount = periodAmount;
    let nextIterationFunding: Record<string, Decimal> = {
      [record.instrumentId.id]: periodAmount,
    };
    if (requestedIterationFunding) {
      const entries = Object.entries(requestedIterationFunding);
      if (entries.length !== 1 || entries[0]![0] !== record.instrumentId.id) {
        throw new AuthError(
          400,
          'invalid_distribution_funding',
          `nextIterationFunding must contain only ${record.instrumentId.id}`,
        );
      }
      if (!entries[0]![1].mod(periodAmount).eq(0)) {
        throw new AuthError(
          400,
          'invalid_distribution_funding',
          'nextIterationFunding must contain a whole number of configured periods',
        );
      }
      if (entries[0]![1].lte(0)) {
        throw new AuthError(
          400,
          'invalid_distribution_funding',
          'nextIterationFunding must fund at least one configured period',
        );
      }
      committedAmount = entries[0]![1];
      nextIterationFunding = requestedIterationFunding;
    }
    if (record.endTime) {
      const scheduledPeriods = Math.floor(
        (new Date(record.endTime).getTime() - new Date(record.startTime).getTime()) /
          (record.periodSeconds * 1000),
      );
      const maximumScheduledGross = periodAmount.times(scheduledPeriods);
      if (new Decimal(record.totalFunded).plus(committedAmount).gt(maximumScheduledGross)) {
        throw new AuthError(
          400,
          'invalid_distribution_funding',
          'Funding commitment exceeds the distribution schedule',
        );
      }
    }
    const cumulativeFundedPeriods = new Decimal(record.totalFunded)
      .plus(committedAmount)
      .div(periodAmount)
      .toDecimalPlaces(0, Decimal.ROUND_CEIL)
      .toNumber();
    const lastFundedDueAt = new Date(
      new Date(record.startTime).getTime() +
        cumulativeFundedPeriods * record.periodSeconds * 1000,
    );
    if (lastFundedDueAt > requestedAt && settlementDeadline < lastFundedDueAt) {
      throw new AuthError(
        400,
        'invalid_distribution_funding',
        `settlementDeadline must cover the funded runway through ${lastFundedDueAt.toISOString()}`,
      );
    }
    const prepared = await prepareDistributionFunding({
      sender: auth.party,
      payerAccount: record.payerAccount,
      instrumentId: record.instrumentId,
      grossAmount,
      grossAmountPerPeriod: record.grossAmountPerPeriod,
      legs: record.legs,
      settlement: {
        executors: [record.operator],
        executor: record.operator,
        settlementRefId: fundingId,
        requestedAt,
        settleBefore: settlementDeadline,
        meta: {
          'cantonstreams.dev/stream-id': record.streamId,
        },
      },
      settlementDeadline,
      requestedAt,
      inputHoldingCids,
      nextIterationFunding,
      registryApiUrl: registry.registryApiUrl,
      allocationFactoryInterfaceId: DISTRIBUTION_ALLOCATION_FACTORY_INTERFACE_ID,
      registryToken: registry.registryToken,
      meta: {
        'cantonstreams.dev/stream-id': record.streamId,
        'cantonstreams.dev/funding-id': fundingId,
        'cantonstreams.dev/distribution-record': record.contractId,
      },
    });
    res.json(serializeForJson({ ...prepared, fundingId, grossAmount }));
  } catch (err) {
    handleError(res, err, 'prepareDistributionFunding');
  }
});

app.post('/api/distributions/:contractId/record-funding', async (req, res) => {
  try {
    await authorizeRequest(req, 'finalize', authConfig);
    const contractId = requireId(req.params['contractId'], 'contractId');
    const record = await getDistributionOrThrow(contractId);
    const fundedOutstanding = new Decimal(record.totalFunded).minus(record.totalGrossSettled);
    if (record.currentAllocationCid || !fundedOutstanding.eq(0)) {
      throw new AuthError(
        409,
        'distribution_already_funded',
        'The current allocation runway must be exhausted before another allocation is recorded',
      );
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await recordDistributionFundingViaJson({
      operator: requireDistributionOperator(),
      contractId,
      amount: requireAmount(body['amount'], 'amount'),
      fundingId: requireId(body['fundingId'], 'fundingId'),
      allocationCid: requireId(body['allocationCid'], 'allocationCid'),
      originalAllocationCid: optionalId(
        body['originalAllocationCid'],
        'originalAllocationCid',
      ),
      settlementDeadline: requireDate(body['settlementDeadline'], 'settlementDeadline'),
      expectedSequence: record.fundingCount + 1,
    });
    res.json(result);
  } catch (err) {
    handleError(res, err, 'recordDistributionFunding');
  }
});

app.post('/api/distributions/:contractId/prepare-recipient-authorization', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'accept', authConfig);
    const contractId = requireId(req.params['contractId'], 'contractId');
    const record = await getDistributionOrThrow(contractId);
    if (record.status !== 'AwaitingRecipients' || !record.lastFundingId) {
      throw new AuthError(
        409,
        'distribution_not_awaiting_recipients',
        'Distribution must have reconciled payer funding before recipients authorize it',
      );
    }
    if (!record.currentSettlementDeadline) {
      throw new AuthError(
        409,
        'distribution_deadline_missing',
        'The reconciled payer allocation has no settlement deadline',
      );
    }
    const registry = distributionRegistryFor(record.instrumentId);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const receiverAccount = parseDistributionAccount(body['receiverAccount'], 'receiverAccount');
    enforceRole(auth.party, 'recipient', undefined, receiverAccount.owner);
    const receiverIndex = configuredDistributionReceiverAccounts(record).findIndex((account) =>
      sameDistributionAccount(account, receiverAccount),
    );
    if (receiverIndex < 0) {
      throw new AuthError(
        403,
        'recipient_scope_violation',
        'The selected receiver account is not configured for this distribution',
      );
    }
    if (
      record.recipientAuthorizations.some((authorization) =>
        sameDistributionAccount(authorization.receiver, receiverAccount),
      )
    ) {
      throw new AuthError(
        409,
        'recipient_already_authorized',
        'This receiver account is already authorized for the current allocation chain',
      );
    }
    const requestedAt = optionalDate(body['requestedAt'], 'requestedAt') ?? new Date();
    const settlementDeadline = new Date(record.currentSettlementDeadline);
    if (settlementDeadline <= requestedAt) {
      throw new AuthError(
        409,
        'distribution_deadline_expired',
        'The payer allocation deadline has passed; the current chain must be released and funded again',
      );
    }
    const memberBatch = isBatchMember(record) ? batchIdOf(record.streamId) : undefined;
    const authorizationId = requireId(
      body['authorizationId'] ??
        (memberBatch ? `${record.streamId}:receiver` : `${record.lastFundingId}:receiver:${receiverIndex + 1}`),
      'authorizationId',
    );
    const prepared = await prepareDistributionRecipientAuthorization({
      receiverAccount,
      payerAccount: record.payerAccount,
      instrumentId: record.instrumentId,
      grossAmount: record.grossAmountPerPeriod,
      grossAmountPerPeriod: record.grossAmountPerPeriod,
      legs: memberBatch ? [memberLeg(record)] : record.legs,
      settlement: memberBatch
        ? batchSettlementInfo({
            batchId: memberBatch,
            fundingId: record.lastFundingId,
            operator: record.operator,
            requestedAt,
            settleBefore: settlementDeadline,
          })
        : {
            executors: [record.operator],
            executor: record.operator,
            settlementRefId: record.lastFundingId,
            requestedAt,
            settleBefore: settlementDeadline,
            meta: {
              'cantonstreams.dev/stream-id': record.streamId,
            },
          },
      settlementDeadline,
      requestedAt,
      registryApiUrl: registry.registryApiUrl,
      allocationFactoryInterfaceId: DISTRIBUTION_ALLOCATION_FACTORY_INTERFACE_ID,
      registryToken: registry.registryToken,
      meta: {
        'cantonstreams.dev/stream-id': record.streamId,
        'cantonstreams.dev/recipient-authorization-id': authorizationId,
        'cantonstreams.dev/distribution-record': record.contractId,
      },
    });
    res.json(serializeForJson({ ...prepared, authorizationId, receiverAccount }));
  } catch (err) {
    handleError(res, err, 'prepareDistributionRecipientAuthorization');
  }
});

app.post('/api/distributions/:contractId/record-recipient-authorization', async (req, res) => {
  try {
    await authorizeRequest(req, 'finalize', authConfig);
    const contractId = requireId(req.params['contractId'], 'contractId');
    const record = await getDistributionOrThrow(contractId);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const receiver = parseDistributionAccount(body['receiverAccount'], 'receiverAccount');
    const result = await recordDistributionRecipientAuthorizationViaJson({
      operator: requireDistributionOperator(),
      contractId,
      receiver,
      authorizationId: requireId(body['authorizationId'], 'authorizationId'),
      allocationCid: requireId(body['allocationCid'], 'allocationCid'),
      expectedCount: record.recipientAuthorizations.length + 1,
    });
    const memberBatch = isBatchMember(record) ? batchIdOf(record.streamId) : undefined;
    if (memberBatch) {
      const recovered = await withBatchLock(memberBatch, () => reconcileBatch(memberBatch));
      res.json({ ...result, activated: ((recovered['activated'] as string[] | undefined) ?? []).includes(record.streamId) });
      return;
    }
    res.json(result);
  } catch (err) {
    handleError(res, err, 'recordDistributionRecipientAuthorization');
  }
});

app.post('/api/distributions/:contractId/activate', async (req, res) => {
  try {
    await authorizeRequest(req, 'finalize', authConfig);
    const contractId = requireId(req.params['contractId'], 'contractId');
    const record = await getDistributionOrThrow(contractId);
    const result = await activateDistributionViaJson(requireDistributionOperator(), contractId);
    distributionStore.markActivated(record.streamId, new Date());
    res.json(result);
  } catch (err) {
    handleError(res, err, 'activateDistribution');
  }
});

app.post('/api/distributions/:contractId/prepare-settlement', async (req, res) => {
  try {
    await authorizeRequest(req, 'finalize', authConfig);
    const contractId = requireId(req.params['contractId'], 'contractId');
    const record = await getDistributionOrThrow(contractId);
    rejectBatchMember(record, 'prepare-settlement');
    const registry = distributionRegistryFor(record.instrumentId);
    if (record.status !== 'DistributionActive') {
      throw new AuthError(409, 'distribution_not_active', 'Distribution must be active to settle');
    }
    if (!record.currentAllocationCid || !record.lastFundingId) {
      throw new AuthError(
        409,
        'distribution_not_funded',
        'Distribution has no reconciled active allocation',
      );
    }
    const missingReceiverAuthorization = configuredDistributionReceiverAccounts(record).some(
      (account) =>
        !record.recipientAuthorizations.some((authorization) =>
          sameDistributionAccount(authorization.receiver, account),
        ),
    );
    if (missingReceiverAuthorization) {
      throw new AuthError(
        409,
        'distribution_recipient_authorization_missing',
        'Every receiver account must have a reconciled V2 allocation before settlement',
      );
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const settledAt = optionalDate(body['settledAt'], 'settledAt') ?? new Date();
    if (settledAt.getTime() > Date.now()) {
      throw new AuthError(400, 'invalid_input', 'Invalid settledAt: must not be in the future');
    }
    const periodAmount = new Decimal(record.grossAmountPerPeriod);
    const accruedOutstanding = calculateDistributionAccruedGross(record, settledAt).minus(
      record.totalGrossSettled,
    );
    if (accruedOutstanding.lt(periodAmount)) {
      throw new AuthError(409, 'distribution_not_due', 'No complete unsettled period is due');
    }
    const fundedOutstanding = new Decimal(record.totalFunded).minus(record.totalGrossSettled);
    if (fundedOutstanding.lt(periodAmount)) {
      throw new AuthError(409, 'distribution_funding_exhausted', 'Funded runway is exhausted');
    }
    const allocationFate = await contractFate(record.operator, record.currentAllocationCid);
    if (allocationFate.kind === 'archived') {
      throw new AuthError(
        409,
        'needs_reconcile',
        'The recorded payer allocation is no longer active; reconcile this distribution before settling',
      );
    }
    const remainingAfterSettlement = fundedOutstanding.minus(periodAmount);
    const nextIterationFunding = remainingAfterSettlement.gt(0)
      ? { [record.instrumentId.id]: remainingAfterSettlement }
      : undefined;
    const activatedAt = distributionStore.activatedAt(record.streamId);
    const integrator = INTEGRATOR_BY_PARTY.get(record.payerAccount.owner);
    const prepared = await prepareDistributionSettlement({
      payerAccount: record.payerAccount,
      instrumentId: record.instrumentId,
      grossAmount: periodAmount,
      grossAmountPerPeriod: periodAmount,
      legs: record.legs,
      settlement: {
        executors: [record.operator],
        executor: record.operator,
        settlementRefId: record.lastFundingId,
        requestedAt: settledAt,
        meta: {
          'cantonstreams.dev/stream-id': record.streamId,
        },
      },
      allocationCid: record.currentAllocationCid,
      recipientAuthorizations: record.recipientAuthorizations,
      nextIterationFunding,
      recipientAllocationsRolled: record.settlementCount > 0,
      registryApiUrl: registry.registryApiUrl,
      settlementFactoryInterfaceId: DISTRIBUTION_SETTLEMENT_FACTORY_INTERFACE_ID,
      registryToken: registry.registryToken,
      meta: {
        'cantonstreams.dev/stream-id': record.streamId,
        'cantonstreams.dev/settlement-sequence': String(record.settlementCount + 1),
        'cantonstreams.dev/ref': `${record.streamId}:cycle-${record.settlementCount + 1}`,
        'cantonstreams.dev/v': '1',
        'cantonstreams.dev/period': String(record.settlementCount + 1),
        'cantonstreams.dev/settled-at': settledAt.toISOString(),
        'cantonstreams.dev/legs': record.legs.map((leg) => leg.legId).join(','),
        ...(activatedAt ? { 'cantonstreams.dev/activated-at': activatedAt } : {}),
        ...(STREAMS_APP_ID ? { 'cantonstreams.dev/app': STREAMS_APP_ID } : {}),
        ...(integrator ? { 'cantonstreams.dev/integrator': integrator } : {}),
      },
    });
    res.json(
      serializeForJson({
        ...prepared,
        grossAmount: periodAmount,
        settledAt,
        allocationCid: record.currentAllocationCid,
        allocationOrder: [
          { kind: 'payer', allocationCid: record.currentAllocationCid },
          ...record.recipientAuthorizations.map((authorization) => ({
            kind: 'recipient',
            authorizationId: authorization.authorizationId,
            receiver: authorization.receiver,
            allocationCid: authorization.allocationCid,
          })),
        ],
        nextIterationFunding,
      }),
    );
  } catch (err) {
    handleError(res, err, 'prepareDistributionSettlement');
  }
});

app.post('/api/distributions/:contractId/record-settlement', async (req, res) => {
  try {
    await authorizeRequest(req, 'finalize', authConfig);
    const contractId = requireId(req.params['contractId'], 'contractId');
    const record = await getDistributionOrThrow(contractId);
    rejectBatchMember(record, 'record-settlement');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const settlementId = requireId(body['settlementId'], 'settlementId');
    const claimedGross = body['grossAmount'] === undefined ? undefined : requireAmount(body['grossAmount'], 'grossAmount');
    const claimedAllocation = optionalId(body['newAllocationCid'], 'newAllocationCid');
    const result = await recordVerifiedSettlement(record, settlementId, (verified) => {
      if (claimedGross && !claimedGross.eq(verified.grossAmount)) {
        return `grossAmount ${claimedGross.toFixed()} differs from the committed ${verified.grossAmount.toFixed()}`;
      }
      if (claimedAllocation && claimedAllocation !== verified.newAllocationCid) {
        return 'newAllocationCid differs from the allocation the settlement created';
      }
      return undefined;
    });
    res.json(result);
  } catch (err) {
    handleError(res, err, 'recordDistributionSettlement');
  }
});

const CLOSED_DISTRIBUTION_STATUSES = new Set(['DistributionCompleted', 'DistributionCancelled']);

function rejectBatchMember(record: DistributionRecordView, route: string): void {
  const batchId = isBatchMember(record) ? batchIdOf(record.streamId) : undefined;
  if (batchId) {
    throw new AuthError(
      409,
      'use_batch_route',
      `This recipient belongs to batch ${batchId}; use /api/batches/${batchId}/${route}`,
    );
  }
}

async function releaseDistribution(
  record: DistributionRecordView,
  reason: string,
): Promise<{ updateId: string; released: string[]; reason: string }> {
  const operator = requireDistributionOperator();
  const registry = distributionRegistryFor(record.instrumentId);
  const live = await listStreamAllocations(operator, record.streamId);
  const released: string[] = [];
  for (const allocation of live) {
    await cancelStreamAllocation({
      operator,
      allocationCid: allocation.cid,
      registryApiUrl: registry.registryApiUrl,
      registryToken: registry.registryToken,
      commandId: `${record.streamId}-release-${allocation.cid.slice(-32)}`,
    });
    released.push(allocation.cid);
  }
  const remaining = await listStreamAllocations(operator, record.streamId);
  if (remaining.length > 0) {
    throw new AuthError(
      409,
      'allocation_release_incomplete',
      `${remaining.length} allocation(s) for this batch are still active, so the batch was not cancelled; retry to release them`,
    );
  }
  const result = await changeDistributionStateViaJson(
    operator,
    record.contractId,
    'cancel',
    record.currentAllocationCid,
  );
  return { ...result, released, reason };
}

async function currentDistribution(streamId: string): Promise<DistributionRecordView> {
  const records = await listDistributionsViaJson(requireDistributionOperator());
  const record = records.find((candidate) => candidate.streamId === streamId);
  if (!record) throw new AuthError(404, 'distribution_not_found', 'Distribution stream not found');
  return record;
}

const CANCEL_RETRY_REASONS = new Set(['allocation_release_incomplete', 'reconcile_incomplete']);

async function cancelDistribution(
  initial: DistributionRecordView,
  reason: string,
): Promise<{ updateId: string; released: string[]; reason: string; recordedSettlements: string[] }> {
  let record = initial;
  const recordedSettlements: string[] = [];
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
      record = await currentDistribution(record.streamId);
    }
    if (CLOSED_DISTRIBUTION_STATUSES.has(record.status)) {
      throw new AuthError(409, 'distribution_closed', 'This batch stream is already closed');
    }
    try {
      const reconciled = await reconcileDistribution(record, false);
      if (reconciled.state === 'released') {
        return {
          updateId: String(reconciled['updateId']),
          released: (reconciled['released'] as string[] | undefined) ?? [],
          reason: String(reconciled['reason'] ?? reason),
          recordedSettlements,
        };
      }
      if (reconciled.state === 'recorded') {
        recordedSettlements.push(String(reconciled['settlementUpdateId']));
        record = await currentDistribution(record.streamId);
      }
      if (CLOSED_DISTRIBUTION_STATUSES.has(record.status)) {
        throw new AuthError(409, 'distribution_closed', 'This batch stream is already closed');
      }
      return { ...(await releaseDistribution(record, reason)), recordedSettlements };
    } catch (err) {
      lastError = err;
      if (err instanceof AuthError && !CANCEL_RETRY_REASONS.has(err.reason)) throw err;
    }
  }
  throw lastError;
}

app.post('/api/distributions/:contractId/cancel', async (req, res) => {
  try {
    const service = isServiceTokenRequest(req, authConfig);
    const auth = await authorizeRequest(req, service ? 'finalize' : 'cancel', authConfig);
    const record = await getDistributionOrThrow(requireId(req.params['contractId'], 'contractId'));
    if (!service) enforceRole(auth.party, getRequiredRole('cancel'), record.payerAccount.owner);
    const memberBatch = isBatchMember(record) ? batchIdOf(record.streamId) : undefined;
    if (memberBatch) {
      res.json(await withBatchLock(memberBatch, () => stopMember(record)));
      return;
    }
    if (CLOSED_DISTRIBUTION_STATUSES.has(record.status)) {
      throw new AuthError(409, 'distribution_closed', 'This batch stream is already closed');
    }
    res.json(await cancelDistribution(record, service ? 'operator_cancelled' : 'payer_cancelled'));
  } catch (err) {
    handleError(res, err, 'cancelDistribution');
  }
});

async function recordVerifiedSettlement(
  record: DistributionRecordView,
  settlementId: string,
  crossCheck?: (verified: VerifiedSettlement) => string | undefined,
): Promise<Record<string, unknown>> {
  const operator = requireDistributionOperator();
  let verified: VerifiedSettlement;
  try {
    verified = verifySettlementTransaction(await updateById(operator, settlementId), record);
  } catch (err) {
    if (err instanceof SettlementVerificationError) {
      throw new AuthError(409, 'settlement_unverified', `${err.check}: ${err.message}`);
    }
    throw err;
  }
  const mismatch = crossCheck?.(verified);
  if (mismatch) throw new AuthError(409, 'settlement_mismatch', mismatch);
  return recordDistributionSettlementViaJson({
    operator,
    contractId: record.contractId,
    grossAmount: verified.grossAmount,
    grossAmountPerPeriod: record.grossAmountPerPeriod,
    legs: record.legs,
    settlementId: verified.updateId,
    settledAt: verified.settledAt,
    newAllocationCid: verified.newAllocationCid,
    newRecipientAuthorizations: verified.newAllocationCid
      ? record.recipientAuthorizations.map((authorization) => ({
          ...authorization,
          allocationCid: verified.newRecipientAllocationCids.get(authorization.authorizationId)!,
        }))
      : [],
    expectedSequence: verified.sequence,
  });
}

async function reconcileDistribution(
  record: DistributionRecordView,
  releaseOnRelease = true,
): Promise<{ state: string } & Record<string, unknown>> {
  const operator = requireDistributionOperator();
  const tracked =
    record.status === 'DistributionActive' ||
    record.status === 'DistributionPaused' ||
    record.status === 'AwaitingRecipients';
  if (!tracked || !record.currentAllocationCid) {
    return { state: 'idle' };
  }
  const fate = await contractFate(operator, record.currentAllocationCid);
  if (fate.kind === 'unknown') {
    return { state: 'unknown' };
  }
  if (fate.kind === 'live') {
    const deadline = record.currentSettlementDeadline
      ? Date.parse(record.currentSettlementDeadline)
      : Number.NaN;
    if (Number.isFinite(deadline) && deadline < Date.now()) {
      return { state: 'released', ...(await releaseDistribution(record, 'deadline_passed')) };
    }
    return { state: 'live' };
  }
  const consumption = classifyAllocationConsumption(
    await updateByOffset(operator, fate.offset),
    record.currentAllocationCid,
    record.streamId,
  );
  if (consumption.kind === 'released') {
    if (!releaseOnRelease) return { state: 'released_upstream', consumedBy: consumption.choice, consumedIn: consumption.updateId };
    return {
      state: 'released',
      consumedBy: consumption.choice,
      consumedIn: consumption.updateId,
      ...(await releaseDistribution(record, 'allocation_released')),
    };
  }
  if (consumption.kind === 'unknown') {
    throw new AuthError(
      409,
      'reconcile_unclassified',
      `Allocation was consumed by update ${consumption.updateId}, which is not a settlement or release of this batch`,
    );
  }
  const result = await recordVerifiedSettlement(record, consumption.updateId);
  return { state: 'recorded', settlementUpdateId: consumption.updateId, ...result };
}

app.post('/api/distributions/:contractId/reconcile', async (req, res) => {
  try {
    await authorizeRequest(req, 'finalize', authConfig);
    const record = await getDistributionOrThrow(requireId(req.params['contractId'], 'contractId'));
    const memberBatch = isBatchMember(record) ? batchIdOf(record.streamId) : undefined;
    if (memberBatch) {
      res.json(await withBatchLock(memberBatch, () => reconcileBatch(memberBatch)));
      return;
    }
    try {
      res.json(await reconcileDistribution(record));
    } catch (err) {
      const current = await currentDistribution(record.streamId).catch(() => undefined);
      if (current && current.contractId !== record.contractId) {
        res.json({ state: 'superseded', status: current.status, contractId: current.contractId });
        return;
      }
      throw err;
    }
  } catch (err) {
    handleError(res, err, 'reconcileDistribution');
  }
});

app.post('/api/distributions/:contractId/state', async (req, res) => {
  try {
    await authorizeRequest(req, 'finalize', authConfig);
    const contractId = requireId(req.params['contractId'], 'contractId');
    await getDistributionOrThrow(contractId);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const action = body['action'];
    if (action !== 'pause' && action !== 'resume' && action !== 'complete' && action !== 'cancel') {
      throw new AuthError(
        400,
        'invalid_input',
        'Invalid action: expected pause, resume, complete, or cancel',
      );
    }
    const result = await changeDistributionStateViaJson(
      requireDistributionOperator(),
      contractId,
      action,
      optionalId(body['releasedAllocationCid'], 'releasedAllocationCid'),
    );
    res.json(result);
  } catch (err) {
    handleError(res, err, 'changeDistributionState');
  }
});

// ---------------------------------------------------------------------------
// Open-ended flow routes (StreamFlow — non-prefunded / rolling top-up)
// ---------------------------------------------------------------------------

/** GET /api/flows — list open-ended flows visible to the caller */
app.get('/api/flows', async (req, res) => {
  let client: CantonStreamsClient | undefined;
  try {
    const authed = await createAuthorizedClientWithParty(req, 'query');
    client = authed.client;
    // Scope the sender/recipient filter to the caller's own party.
    const scoped = scopeReadFilter(authed.party, {
      sender: req.query['sender'] as string | undefined,
      recipient: req.query['recipient'] as string | undefined,
    });
    const filter: { sender?: string; recipient?: string; status?: FlowFilter['status'] } = {};
    if (scoped.sender) filter.sender = scoped.sender;
    if (scoped.recipient) filter.recipient = scoped.recipient;
    if (req.query['status']) filter.status = req.query['status'] as FlowFilter['status'];

    // gRPC read is not functional on this deploy — read over JSON (v2-read.ts).
    let flows = await listFlowsViaJson(authed.party);
    if (filter.sender) flows = flows.filter((f: any) => f.sender === filter.sender);
    if (filter.recipient) flows = flows.filter((f: any) => f.recipient === filter.recipient);
    if (filter.status) flows = flows.filter((f: any) => f.status === filter.status);
    res.json(serializeForJson(flows));
  } catch (err) {
    handleError(res, err, 'listFlows');
  } finally {
    await client?.close();
  }
});

/** POST /api/flows — create an open-ended StreamFlow */
app.post('/api/flows', async (req, res) => {
  let client: CantonStreamsClient | undefined;
  try {
    const auth = await authorizeRequest(req, 'create', authConfig);
    // Enforce: caller must be the sender.
    const sender = requirePartyId(req.body?.['sender'] ?? auth.party, 'sender');
    enforceRole(auth.party, getRequiredRole('create'), sender);

    const recipient = requirePartyId(req.body?.['recipient'], 'recipient');
    const escrowOperator = requirePartyId(
      req.body?.['escrowOperator'] ?? authConfig.escrowOperator,
      'escrowOperator',
    );
    const rawRef = req.body?.['instrumentRef'] as
      | { depository?: unknown; issuer?: unknown; instrumentId?: unknown; instrumentVersion?: unknown }
      | undefined;
    if (!rawRef) {
      throw new AuthError(400, 'invalid_input', 'Invalid instrumentRef: required');
    }

    const params: CreateFlowParams = {
      streamId: optionalId(req.body?.['streamId'], 'streamId'),
      sender,
      recipient,
      escrowOperator,
      instrumentRef: {
        depository: requirePartyId(rawRef.depository, 'instrumentRef.depository'),
        issuer: requirePartyId(rawRef.issuer, 'instrumentRef.issuer'),
        instrumentId: requireId(rawRef.instrumentId, 'instrumentRef.instrumentId'),
        instrumentVersion: requireId(rawRef.instrumentVersion, 'instrumentRef.instrumentVersion'),
      },
      flowRate: requireAmount(req.body?.['flowRate'], 'flowRate'),
      fundedAmount: requireNonNegativeAmount(req.body?.['fundedAmount'], 'fundedAmount'),
      startTime: req.body?.['startTime'] ? new Date(req.body['startTime'] as string) : new Date(),
    };

    // gRPC submit is not functional on this deploy — create the StreamFlowAdmin
    // over the JSON Ledger API (v2-write.ts). It is `signatory sender`, so
    // actAs=[sender] suffices.
    const streamId = params.streamId ?? `flow-${Date.now()}`;
    const created = await createFlowAdminViaJson({
      streamId,
      sender: params.sender,
      recipient: params.recipient,
      operator: escrowOperator,
      instrumentAdmin: params.instrumentRef.issuer,
      instrumentId: params.instrumentRef.instrumentId,
      flowRate: params.flowRate.toString(),
      initialFundedAmount: params.fundedAmount.toString(),
      startTime: params.startTime ?? new Date(),
    });
    res.status(201).json({ updateId: created.updateId, streamId });
  } catch (err) {
    handleError(res, err, 'createFlow');
  } finally {
    await client?.close();
  }
});

/** POST /api/flows/:sender/:flowId/top-up — sender adds to the funded balance */
app.post('/api/flows/:sender/:flowId/top-up', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'top-up', authConfig);
    const sender = requirePartyId(req.params['sender'], 'sender');
    const flowId = requireId(req.params['flowId'], 'flowId');
    // Enforce: caller must be the sender (top-up is sender-only)
    enforceRole(auth.party, getRequiredRole('top-up'), sender);
    const topUpAmount = requireAmount(req.body?.['topUpAmount'], 'topUpAmount');
    const newAllocationCid = optionalId(req.body?.['settlementReference'], 'settlementReference');

    const flow = await getFlowViaJson(auth.party, sender, flowId);
    if (!flow) {
      throw new AuthError(404, 'flow_not_found', `Flow not found: sender=${sender}, flowId=${flowId}`);
    }
    // TopUp_Flow_Admin is controller operator — bookkeeping over JSON.
    const result = await topUpFlowAdminViaJson(
      flow.contractId as string,
      flow.escrowOperator as string,
      topUpAmount.toString(),
      newAllocationCid,
    );
    res.json({ ...result, flowId });
  } catch (err) {
    handleError(res, err, 'topUpFlow');
  }
});

/** POST /api/flows/:sender/:flowId/withdraw — record a settle iteration */
app.post('/api/flows/:sender/:flowId/withdraw', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'withdraw', authConfig);
    const sender = requirePartyId(req.params['sender'], 'sender');
    const flowId = requireId(req.params['flowId'], 'flowId');
    const newAllocationCid = optionalId(req.body?.['settlementReference'], 'settlementReference');
    const iterationAmount = optionalAmount(req.body?.['settledAmount'], 'settledAmount');

    const flow = await getFlowViaJson(auth.party, sender, flowId);
    if (!flow) {
      throw new AuthError(404, 'flow_not_found', `Flow not found: sender=${sender}, flowId=${flowId}`);
    }
    enforceRole(auth.party, getRequiredRole('withdraw'), flow.sender as string, flow.recipient as string);
    // Sync_Iteration_Flow (controller operator) advances the admin index. The
    // Amulet money leg (Allocation_Settle) is DSO-gated on this participant, so
    // this records the iteration only — funds are not moved here.
    const result = await syncIterationFlowViaJson(
      flow.contractId as string,
      flow.escrowOperator as string,
      (iterationAmount ?? 0).toString(),
      newAllocationCid,
    );
    res.json({
      ...result,
      flowId,
      settlementNote: 'admin iteration recorded; Amulet Allocation_Settle is DSO-gated on this participant',
    });
  } catch (err) {
    handleError(res, err, 'withdrawFlow');
  }
});

/** POST /api/flows/:sender/:flowId/stop — mark the flow cancelled */
app.post('/api/flows/:sender/:flowId/stop', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'stop', authConfig);
    const sender = requirePartyId(req.params['sender'], 'sender');
    const flowId = requireId(req.params['flowId'], 'flowId');
    const releasedAllocationCid = optionalId(
      req.body?.['senderRefundReference'] ?? req.body?.['recipientSettlementReference'],
      'releasedAllocationCid',
    );

    const flow = await getFlowViaJson(auth.party, sender, flowId);
    if (!flow) {
      throw new AuthError(404, 'flow_not_found', `Flow not found: sender=${sender}, flowId=${flowId}`);
    }
    enforceRole(auth.party, getRequiredRole('stop'), flow.sender as string, flow.recipient as string);
    // Mark_Cancelled_Flow_Admin (controller operator). finalWithdrawn must be
    // >= current totalWithdrawn and <= funded — hold at the current recorded
    // total (the Amulet Allocation_Cancel refund is DSO-gated here).
    const result = await markCancelledFlowAdminViaJson(
      flow.contractId as string,
      flow.escrowOperator as string,
      String(flow.totalWithdrawn ?? '0'),
      new Date(),
      releasedAllocationCid,
    );
    res.json({
      ...result,
      flowId,
      settlementNote: 'flow marked cancelled; Amulet Allocation_Cancel refund is DSO-gated on this participant',
    });
  } catch (err) {
    handleError(res, err, 'stopFlow');
  }
});

// ---------------------------------------------------------------------------
// Delegated Policy routes
// ---------------------------------------------------------------------------

/** GET /api/policies — list delegated policies visible to the caller */
app.get('/api/policies', async (req, res) => {
  let client: CantonStreamsClient | undefined;
  try {
    const authed = await createAuthorizedClientWithParty(req, 'query');
    client = authed.client;
    // gRPC read is not functional on this deploy — read over JSON (v2-read.ts).
    const policies = await listPoliciesViaJson(authed.party);
    res.json(serializeForJson(policies));
  } catch (err) {
    handleError(res, err, 'listPolicies');
  } finally {
    await client?.close();
  }
});

/** POST /api/policies/:contractId/revoke — revoke a delegated policy */
app.post('/api/policies/:contractId/revoke', async (req, res) => {
  let client: CantonStreamsClient | undefined;
  try {
    // Read both the client and resolved caller party from auth so this
    // route does not depend on X-Canton-Party being present.
    const authorized = await createAuthorizedClientWithParty(req, 'cancel');
    client = authorized.client;
    const callerParty = authorized.party;
    const contractId = requireId(req.params['contractId'], 'contractId');

    // Load the policy first, then assert the caller is the sender (only
    // party authorized to revoke per the Daml template's controller list).
    // gRPC read is not functional on this deploy — read over JSON.
    const policies = await listPoliciesViaJson(callerParty);
    const policy = policies.find((p: any) => p.contractId === contractId) as
      | { contractId: string; sender: string }
      | undefined;
    if (!policy) {
      res.status(404).json({ error: 'policy not found or not visible to caller' });
      return;
    }
    if (!callerParty) {
      res.status(400).json({
        error: 'unresolved_caller_party',
        reason: 'auth layer returned an empty party — check JWT party/sub claim',
      });
      return;
    }
    if (policy.sender !== callerParty) {
      res.status(403).json({
        error: 'forbidden',
        reason: 'Only the policy sender can revoke it',
      });
      return;
    }

    // gRPC submit is not functional on this deploy — revoke over JSON.
    const result = await revokePolicyViaJson(contractId, callerParty);
    res.json(result);
  } catch (err) {
    handleError(res, err, 'revokePolicy');
  } finally {
    await client?.close();
  }
});

/** GET /api/execution-logs — list execution audit logs */
app.get('/api/execution-logs', async (req, res) => {
  let client: CantonStreamsClient | undefined;
  try {
    const authed = await createAuthorizedClientWithParty(req, 'query');
    client = authed.client;
    const policyId = req.query['policyId'] as string | undefined;
    // gRPC read is not functional on this deploy — read over JSON (v2-read.ts).
    let logs = await listExecutionLogsViaJson(authed.party);
    if (policyId) logs = logs.filter((l: any) => l.policyId === policyId);
    res.json(serializeForJson(logs));
  } catch (err) {
    handleError(res, err, 'listExecutionLogs');
  } finally {
    await client?.close();
  }
});

// ---------------------------------------------------------------------------
// Structured error handler
// ---------------------------------------------------------------------------

function handleError(res: express.Response, err: unknown, operation: string): void {
  if (err instanceof AuthError) {
    res.status(err.statusCode).json({
      error: err.message,
      reason: err.reason,
    });
    return;
  }
  if (err instanceof V1LaneError) {
    // Surface the V1 lane's structured reason code, but keep the published
    // 5xx-masking posture: never echo raw upstream/ledger detail to clients.
    const isServerErr = err.statusCode >= 500;
    const correlationId = `${operation}-${Date.now().toString(36)}`;
    if (isServerErr) console.error(`[${correlationId}] ${operation} error:`, err);
    res.status(err.statusCode).json({
      error: isServerErr ? `Internal error (ref ${correlationId})` : err.message,
      reason: err.reason,
      ...(isServerErr ? { correlationId } : {}),
    });
    return;
  }
  const status = (err as any)?.statusCode ?? 500;
  // Always log the full error server-side with a correlation id.
  const correlationId = `${operation}-${Date.now().toString(36)}`;
  console.error(`[${correlationId}] ${operation} error:`, err);
  // For 5xx, do NOT echo the raw upstream/ledger error message to the
  // client — it can carry internal hostnames, gRPC endpoints, request
  // payloads, or token-adjacent fields useful for reconnaissance. Return a
  // generic message plus the correlation id so an operator can find the
  // detail in the logs. Client errors (4xx) keep their actionable message.
  const isServerError = status >= 500;
  res.status(status).json({
    error: isServerError
      ? `Internal error (ref ${correlationId})`
      : err instanceof Error
        ? err.message
        : 'Request error',
    reason: status === 403 ? 'forbidden' : isServerError ? 'internal_error' : 'request_error',
    correlationId,
  });
}

// ---------------------------------------------------------------------------
// Health check
// ---------------------------------------------------------------------------

app.get('/api/health', (_req, res) => {
  res.json({
    status: startupReadiness?.status === 'degraded' ? 'degraded' : 'ok',
    canton: { host: CANTON_HOST, port: CANTON_PORT },
    distributions: {
      configured: Boolean(DISTRIBUTION_OPERATOR && DISTRIBUTION_REGISTRY_API_URL),
      operatorConfigured: Boolean(DISTRIBUTION_OPERATOR),
      registryConfigured: Boolean(DISTRIBUTION_REGISTRY_API_URL),
      registryAuthentication: process.env['DISTRIBUTION_REGISTRY_TOKEN'] ? 'bearer' : 'none',
      allocationFactoryInterfaceId: DISTRIBUTION_ALLOCATION_FACTORY_INTERFACE_ID,
      settlementFactoryInterfaceId: DISTRIBUTION_SETTLEMENT_FACTORY_INTERFACE_ID,
      streamsPackageId: process.env['CANTON_STREAMS_PACKAGE_ID'] ?? null,
    },
    readiness: startupReadiness,
    features: featureMap(ENABLED_FEATURES),
    auth: {
      mode: authConfig.mode,
      walletLogin: Boolean(walletLogin),
      domain: process.env['PROXY_LOGIN_DOMAIN'] ?? null,
      network: process.env['PROXY_LOGIN_NETWORK'] ?? null,
    },
  });
});

/**
 * GET /api/assets — supported assets for the create-stream / create-flow asset
 * picker. Public deployment config (admin parties resolved from the proxy env),
 * no party/auth needed; the picker also offers a "Custom" entry for anything
 * not listed here.
 */
app.get('/api/assets', (_req, res) => {
  res.json(getSupportedAssets());
});

// ---------------------------------------------------------------------------
// Start server
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Startup validation
// ---------------------------------------------------------------------------

async function start(): Promise<void> {
  try {
    validateTemplateRegistry({ requireUtility: true, requirePolicy: true });
  } catch (err) {
    console.warn('Template registry validation warning:', (err as Error).message);
    console.warn('Some settlement modes may not be available until DARs are deployed.');
  }

  const readinessConfig = createReadinessConfig(process.env, authConfig.serviceToken ?? undefined);
  assertMainnetConfigSafe(process.env, authConfig, readinessConfig);
  startupReadiness = await runStartupReadinessChecks(readinessConfig);
  if (walletLoginEnabled(process.env)) {
    walletLogin = await WalletLogin.create(process.env);
    logger.info({ domain: process.env['PROXY_LOGIN_DOMAIN'] }, 'Wallet sign-in enabled');
  }

  if (startupReadiness.status === 'degraded') {
    logger.error({ readiness: startupReadiness }, 'Startup readiness checks failed');
    process.exit(1);
  }

  logger.info({ readiness: startupReadiness }, 'Startup readiness checks completed');

  if (autoWithdrawConfig.enabled) {
    if (!authConfig.serviceToken || !authConfig.escrowOperator) {
      throw new AuthError(
        503,
        'token_standard_auto_withdraw_not_configured',
        'Token-standard auto-withdraw requires PROXY_SERVICE_TOKEN and PROXY_ESCROW_OPERATOR',
      );
    }

    const autoWithdrawDiscoveryParties =
      autoWithdrawConfig.discoveryParties.length > 0
        ? [...autoWithdrawConfig.discoveryParties]
        : [
            ...new Set(
              [
                ...(authConfig.userParties ? [...authConfig.userParties] : []),
                ...(authConfig.serviceParties ? [...authConfig.serviceParties] : []),
                authConfig.escrowOperator,
              ].filter(Boolean),
            ),
          ];

    const effectiveAutoWithdrawConfig = {
      ...autoWithdrawConfig,
      discoveryParties: autoWithdrawDiscoveryParties,
      jsonApiToken: autoWithdrawConfig.jsonApiToken ?? authConfig.serviceToken ?? undefined,
      synchronizerId: autoWithdrawConfig.synchronizerId ?? CANTON_SYNCHRONIZER_ID,
    };

    if (
      effectiveAutoWithdrawConfig.interactiveEnabled &&
      (!effectiveAutoWithdrawConfig.jsonApiUrl || !effectiveAutoWithdrawConfig.serviceUserId)
    ) {
      throw new AuthError(
        503,
        'token_standard_auto_withdraw_interactive_not_configured',
        'Interactive token-standard auto-withdraw requires CANTON_JSON_API_URL and PROXY_SERVICE_USER_ID (or SERVICE_USER_ID)',
      );
    }

    const autoWithdrawClientConfig: ClientConfig = {
      host: CANTON_HOST,
      port: CANTON_PORT,
      useTls: CANTON_USE_TLS,
    allowInsecureToken: CANTON_ALLOW_INSECURE_TOKEN,
      synchronizerId: CANTON_SYNCHRONIZER_ID,
      token: authConfig.serviceToken,
      actAs: [authConfig.escrowOperator],
      readAs: autoWithdrawDiscoveryParties,
    };

    stopAutoWithdrawWorker = startTokenStandardAutoWithdrawWorker(
      effectiveAutoWithdrawConfig,
      () =>
        runTokenStandardAutoWithdrawCycle(
          autoWithdrawClientConfig,
          orchestrator,
          authConfig.escrowOperator!,
          logger,
          effectiveAutoWithdrawConfig,
        ),
      logger,
    );

    logger.info(
      {
        pollIntervalMs: effectiveAutoWithdrawConfig.pollIntervalMs,
        interactiveEnabled: effectiveAutoWithdrawConfig.interactiveEnabled,
        hostWalletAdapter: effectiveAutoWithdrawConfig.hostWalletAdapter,
        discoveryParties: effectiveAutoWithdrawConfig.discoveryParties,
        escrowOperator: authConfig.escrowOperator,
      },
      'Token-standard auto-withdraw worker enabled',
    );
  }

  const onListen = () => {
    console.log(`Canton Streams proxy listening on ${PROXY_BIND_HOST ?? '0.0.0.0'}:${PROXY_PORT}`);
    console.log(`  Canton participant: ${CANTON_HOST}:${CANTON_PORT} (TLS: ${CANTON_USE_TLS})`);
    if (CANTON_SYNCHRONIZER_ID) {
      console.log(`  Synchronizer: ${CANTON_SYNCHRONIZER_ID}`);
    }
    logAuthConfig(authConfig);
    if (v1LaneConfig.escrowParty) {
      const op = v1LaneConfig.escrowParty.split('::')[0];
      void ensureEscrowPreapproval(v1LaneConfig)
        .then((ok) =>
          console.log(`  Escrow party (${op}) preapproval: ${ok ? 'ready' : 'not set — deposits may pend'}`),
        )
        .catch((err) => console.log(`  Escrow preapproval check failed: ${(err as Error).message}`));
      stopEscrowStreamer = startEscrowStreamer(escrowLane, v1LaneConfig);
      console.log(`  Escrow streamer: on (tick ${v1LaneConfig.escrowTickSeconds}s, party ${op})`);
      stopEscrowSolvencyMonitor = startEscrowSolvencyMonitor(escrowLane, v1LaneConfig);
      console.log('  Escrow solvency monitor: on (alert tag escrow_solvency_drift)');
      console.log(
        `  Custody posture: ${
          v1LaneConfig.disclosedCustody
            ? 'operator-custodial (disclosed) — co-hosted payer money legs allowed'
            : 'non-custodial enforced — operator-authority transfer of a co-hosted party refused'
        }`,
      );
      console.log(
        `  Escrow cap: ${v1LaneConfig.escrowMaxTotalCC > 0 ? `${v1LaneConfig.escrowMaxTotalCC} CC aggregate` : 'off'}`,
      );
    } else {
      console.log('  Escrow lane: off (set ESCROW_PARTY to enable)');
    }
  };
  // Pass the bind host so the loopback confinement dev mode requires is applied.
  if (PROXY_BIND_HOST) app.listen(PROXY_PORT, PROXY_BIND_HOST, onListen);
  else app.listen(PROXY_PORT, onListen);
}

// ---------------------------------------------------------------------------
// Operator-custodied escrow lane — the "sign once" path for wallets that cannot
// vet the streams DAR. The payer deposits the full amount into the escrow party
// once; the operator streams it out to the payee on a schedule and refunds any
// unspent balance on stop. Custodial by construction — the operator holds the
// funds mid-flight (see docs/SETTLEMENT-DESIGN.md).
// ---------------------------------------------------------------------------

/** Escrow config — the deposit target + instrument a wallet needs. Authenticated:
 * it discloses the escrow party/instrument/tick, so it must not be public. */
app.get('/api/v1/escrow-info', async (req, res) => {
  try {
    await authorizeRequest(req, 'query', authConfig);
    res.json(serializeForJson(escrowLane.info()));
  } catch (err) {
    handleError(res, err, 'escrowInfo');
  }
});

/** Model-2: form the payer→escrow deposit for the payer's WALLET to sign. */
app.post('/api/v1/escrows/prepare-deposit', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'create', authConfig);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const payer =
      (body['payerParty'] as string | undefined) ??
      (body['payer'] as string | undefined) ??
      auth.party;
    enforceRole(auth.party, getRequiredRole('create'), payer);
    const prepared = await escrowLane.prepareDeposit({
      payer,
      totalDeposit: String(body['totalDeposit'] ?? body['totalDeposited'] ?? ''),
      holdings: body['holdings'] as { cid: string; amount: number }[] | undefined,
      assetKey: typeof body['assetKey'] === 'string' ? (body['assetKey'] as string) : undefined,
    });
    res.json(serializeForJson(prepared));
  } catch (err) {
    handleError(res, err, 'prepareEscrowDeposit');
  }
});

/** Create an escrow: deposit (or record a wallet-signed deposit) + start streaming. */
app.post('/api/v1/escrows', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'create', authConfig);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const payer =
      (body['payerParty'] as string | undefined) ??
      (body['payer'] as string | undefined) ??
      auth.party;
    // Only the payer may fund an escrow from their own wallet.
    enforceRole(auth.party, getRequiredRole('create'), payer);
    const created = await escrowLane.createEscrow({
      escrowId: body['escrowId'] as string | undefined,
      originalPayer: payer,
      recipient:
        (body['recipientParty'] as string | undefined) ??
        (body['recipient'] as string | undefined) ??
        '',
      ratePerCycle: String(body['ratePerCycle'] ?? ''),
      cadenceSeconds: Number(body['cadenceSeconds'] ?? 86400),
      totalDeposit: String(body['totalDeposit'] ?? body['totalDeposited'] ?? ''),
      fundingTransferId: body['fundingTransferId'] as string | undefined,
      assetKey: typeof body['assetKey'] === 'string' ? (body['assetKey'] as string) : undefined,
      ...(readExternalRef(req) ? { externalRef: readExternalRef(req) } : {}),
    });
    res.status(201).json(serializeForJson(created));
  } catch (err) {
    handleError(res, err, 'createEscrow');
  }
});

/** List escrows where the caller is the payer or recipient. */
app.get('/api/v1/escrows', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'query', authConfig);
    res.json(serializeForJson(escrowLane.listEscrows(auth.party)));
  } catch (err) {
    handleError(res, err, 'listEscrows');
  }
});

/** Escrow detail (payer or recipient only). */
app.get('/api/v1/escrows/:id', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'query', authConfig);
    res.json(serializeForJson(escrowLane.getEscrow(req.params['id']!, auth.party)));
  } catch (err) {
    handleError(res, err, 'getEscrow');
  }
});

/** Manually release one cycle now (normally the streamer does this on schedule).
 * Payer only: the recipient must never force releases, and the cadence gate in
 * releaseEscrowOnce still applies so even the payer can't accelerate. */
app.post('/api/v1/escrows/:id/release', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'create', authConfig);
    const esc = escrowLane.getEscrow(req.params['id']!, auth.party);
    enforceRole(auth.party, 'sender', esc.originalPayer);
    const out = await escrowLane.releaseEscrowOnce(req.params['id']!, 'payer');
    res.json(serializeForJson(out));
  } catch (err) {
    handleError(res, err, 'releaseEscrow');
  }
});

/** Reconcile the audit trail against the chain (OperatorEscrow + balances + offers). */
app.get('/api/v1/escrows/:id/reconcile', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'query', authConfig);
    res.json(serializeForJson(await escrowLane.reconcile(req.params['id']!, auth.party)));
  } catch (err) {
    handleError(res, err, 'reconcileEscrow');
  }
});

/** Reclaim any release that expired locked (a non-CC offer the recipient never
 * accepted; general assets have no auto-sweep). Returns funds to custody so they
 * re-enter the refundable/re-releasable balance. Payer only; the streamer also
 * does this automatically each tick. A no-op for CC. */
app.post('/api/v1/escrows/:id/reclaim', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'create', authConfig);
    const esc = escrowLane.getEscrow(req.params['id']!, auth.party);
    enforceRole(auth.party, 'sender', esc.originalPayer);
    const out = await escrowLane.reclaimExpiredReleases(req.params['id']!);
    res.json(serializeForJson(out));
  } catch (err) {
    handleError(res, err, 'reclaimEscrow');
  }
});

/** Stop the escrow and refund the unspent balance to the payer. Payer only. */
app.post('/api/v1/escrows/:id/refund', async (req, res) => {
  try {
    const auth = await authorizeRequest(req, 'create', authConfig);
    const esc = escrowLane.getEscrow(req.params['id']!, auth.party);
    enforceRole(auth.party, 'sender', esc.originalPayer);
    const out = await escrowLane.refundEscrow(req.params['id']!);
    res.json(serializeForJson(out));
  } catch (err) {
    handleError(res, err, 'refundEscrow');
  }
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    stopAutoWithdrawWorker?.();
    stopEscrowStreamer?.();
    stopEscrowSolvencyMonitor?.();
  });
}

void start().catch((err) => {
  logger.error({ err }, 'Proxy failed to start');
  process.exit(1);
});
