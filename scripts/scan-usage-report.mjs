#!/usr/bin/env node
/**
 * Canton Payment Streams — public-Scan usage collector + per-app report.
 *
 * Discovers Streams usage on PUBLIC Scan data with no privileged access:
 * pages `POST {scan}/api/scan/v2/updates` and counts asset-side settlement
 * events stamped with the Streams attribution metadata:
 *
 *   cantonstreams.dev/ref  = "<streamId>:cycle-<n>"   (always stamped)
 *   cantonstreams.dev/app  = "<integrator app id>"    (per-app attribution)
 *
 * App attribution: the sender party is the real on-chain payer, so the
 * integrator registry (party → app) is AUTHORITATIVE. The operator-stamped
 * cantonstreams.dev/app tag is only used when the payer party is not in the
 * registry, and it is FLAGGED as a tag-mismatch whenever it disagrees with
 * the registry — so an operator cannot relabel another project's real
 * activity without it surfacing in report.tagMismatches. Fallback for
 * unregistered payers is the sender party's namespace prefix.
 *
 * Stream contracts themselves are PRIVATE to their parties (Canton
 * privacy); only the asset legs are publicly visible.
 *
 * ## One-shot window
 *
 *   SCAN_URL=https://scan.sv-1.test.global.canton.network.sync.global \
 *   SINCE=2026-07-01T00:00:00Z UNTIL=2026-08-01T00:00:00Z \
 *   node scripts/scan-usage-report.mjs
 *
 * ## Incremental mode (recommended for 30-day windows — run from cron)
 *
 *   STATE_FILE=./usage-state.json SCAN_URL=… SINCE=<window-start> \
 *   node scripts/scan-usage-report.mjs
 *
 * With STATE_FILE set, the cursor and accumulated evidence persist
 * across runs: each invocation resumes where the last stopped and the
 * report always covers everything collected so far. A daily cron some
 * minutes long replaces a single multi-hour scrape, and the state file
 * doubles as the raw-evidence artifact submitted with the report.
 *
 * Optional:
 *   INTEGRATORS=config/integrators.json   party-prefix/app-id → team mapping
 *   EXCLUDE_PARTIES=affiliates.json       JSON array of party ids (grantee/affiliates)
 *   META_KEY / APP_META_KEY / INTEGRATOR_META_KEY / REF_PATTERN overrides
 *   QUALIFY_DAYS=30 MAX_GAP_FACTOR=1.5 WINDOW_START WINDOW_END TARGET_APPS=5 TARGET_STREAMS=50
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const env = (k, d = '') => String(process.env[k] ?? d).trim();
const SCAN = env('SCAN_URL').replace(/\/+$/, '');
const SINCE = env('SINCE');
const UNTIL = env('UNTIL', new Date().toISOString());
const META_KEY = env('META_KEY', 'cantonstreams.dev/ref');
const APP_META_KEY = env('APP_META_KEY', 'cantonstreams.dev/app');
const INTEGRATOR_META_KEY = env('INTEGRATOR_META_KEY', 'cantonstreams.dev/integrator');
const AGREEMENT_META_KEY = env('AGREEMENT_META_KEY', 'cantonstreams.dev/agreement');
const REF_PATTERN = new RegExp(env('REF_PATTERN', ':cycle-\\d+$'));
const MAX_PAGES = Number(env('MAX_PAGES', '2000'));
const STATE_FILE = env('STATE_FILE');
const QUALIFY_DAYS = Number(env('QUALIFY_DAYS', '30'));
const MAX_GAP_FACTOR = Number(env('MAX_GAP_FACTOR', '1.5'));
const WINDOW_START = env('WINDOW_START');
const WINDOW_END = env('WINDOW_END');
const TARGET_APPS = Number(env('TARGET_APPS', '5'));
const TARGET_STREAMS = Number(env('TARGET_STREAMS', '50'));
/**
 * Imputed traffic/burn parameters (CIP-104-style bytes × price).
 * TRAFFIC_BYTES_PER_SETTLEMENT defaults to the value measured on MainNet
 * 2026-06-10 via the participant's TrafficControlService (one
 * TransferFactory_Transfer settlement = 19,122 sequenced bytes).
 * Re-measure per network/release and override. Set CC_PRICE_USD from the
 * current round for a CC-denominated column.
 */
const BYTES_PER_SETTLEMENT = Number(env('TRAFFIC_BYTES_PER_SETTLEMENT', '19122'));
const TRAFFIC_PRICE_USD_PER_MB = Number(env('TRAFFIC_PRICE_USD_PER_MB', '60'));
const CC_PRICE_USD = env('CC_PRICE_USD') ? Number(env('CC_PRICE_USD')) : undefined;

const DAY_MS = 86_400_000;
const EXCLUSION_REASONS = ['affiliate_payer', 'affiliate_receiver', 'self_payment'];

const toMs = (value) => {
  if (value === undefined || value === null || value === '') return undefined;
  const t = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(t) ? t : undefined;
};
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const round = (n, digits = 2) => (Number.isFinite(n) ? Number(n.toFixed(digits)) : null);
const days = (ms) => round(ms / DAY_MS);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const streamOf = (ref) => String(ref ?? '').replace(/:cycle-\d+$/, '');
const cycleOf = (ref) => {
  const m = /:cycle-(\d+)$/.exec(String(ref ?? ''));
  return m ? Number(m[1]) : undefined;
};
const legIdOf = (v) => (v && typeof v === 'object' ? v.text ?? v.id : v);

export function registryFrom(integrators) {
  const partyToApp = new Map();
  for (const [appId, info] of Object.entries(integrators?.apps ?? {})) {
    for (const p of info.parties ?? []) partyToApp.set(p, appId);
  }
  return partyToApp;
}

/**
 * Attribute a settlement to a project. The sender party is the real on-chain
 * payer whose funds moved, so the registry (payer party → app) is
 * authoritative. The operator-stamped integrator/app tag is only a hint: used
 * when the payer is unregistered, and flagged as a mismatch when it disagrees
 * with the registry, so a relabelled tag cannot silently re-credit another
 * project's real activity.
 */
export function attribute(found, registry) {
  const registryApp = registry.get(found.sender);
  const tagApp = found.integratorMeta ?? found.appMeta;
  if (registryApp) {
    return { app: registryApp, source: 'registry', tagApp, tagMismatch: Boolean(tagApp && tagApp !== registryApp) };
  }
  if (tagApp) {
    return { app: tagApp, source: 'tag', tagApp, tagMismatch: false };
  }
  return { app: (found.sender ?? 'unknown').split('::')[0], source: 'namespace', tagApp, tagMismatch: false };
}

/**
 * Pull the Streams attribution from an event. Two publicly visible
 * shapes carry the stamps:
 *   - allocation-lane: AmuletAllocation CREATE (settlement/leg meta)
 *   - transfer-lane:   TransferFactory_Transfer EXERCISE (transfer.meta)
 */
const partyOf = (p) => (p && typeof p === 'object' ? p.owner : p);

export function attributionOf(ev) {
  const arg = ev.choice_argument ?? ev.exercise_argument ?? {};
  if (ev.choice === 'SettlementFactory_SettleBatch') {
    const values = arg.extraArgs?.meta?.values ?? {};
    const legs = arg.transferLegs ?? [];
    if (!values[META_KEY] || !legs.length) return undefined;
    const receivers = [...new Set(legs.map((l) => partyOf(l.receiver)).filter(Boolean))];
    const streamId = values['cantonstreams.dev/stream-id'];
    const metaLegIds = String(values['cantonstreams.dev/legs'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const legDetails = legs.map((l, i) => ({
      legId: legIdOf(l.transferLegId) ?? metaLegIds[i] ?? String(i + 1),
      sender: partyOf(l.sender), receiver: partyOf(l.receiver), amount: Number(l.amount ?? 0),
    }));
    return {
      ref: values[META_KEY], appMeta: values[APP_META_KEY], agreement: values[AGREEMENT_META_KEY],
      integratorMeta: values[INTEGRATOR_META_KEY],
      sender: partyOf(legs[0].sender), receiver: receivers[0], receivers,
      amount: legs.reduce((sum, l) => sum + Number(l.amount ?? 0), 0),
      ...(streamId
        ? {
            streamId,
            legs: legDetails,
            relationships: legDetails.map((l) => `${streamId}/${l.legId}`),
            period: values['cantonstreams.dev/period'] ?? values['cantonstreams.dev/settlement-sequence'],
            activatedAt: values['cantonstreams.dev/activated-at'],
            settledAt: values['cantonstreams.dev/settled-at'],
          }
        : {}),
    };
  }
  const spec = ev.create_arguments?.allocation;
  if (spec) {
    const metaValues = {
      ...(spec.settlement?.meta?.values ?? {}),
      ...(spec.transferLeg?.meta?.values ?? {}),
    };
    const refId = spec.settlement?.settlementRef?.id ?? '';
    const ref = metaValues[META_KEY] ?? (REF_PATTERN.test(refId) ? refId : undefined);
    if (ref) {
      const leg = spec.transferLeg ?? {};
      return {
        ref, appMeta: metaValues[APP_META_KEY], agreement: metaValues[AGREEMENT_META_KEY],
        integratorMeta: metaValues[INTEGRATOR_META_KEY],
        sender: partyOf(leg.sender), receiver: partyOf(leg.receiver), amount: Number(leg.amount ?? 0),
      };
    }
  }
  const xfer = arg.transfer;
  if (xfer?.meta?.values?.[META_KEY]) {
    return {
      ref: xfer.meta.values[META_KEY],
      appMeta: xfer.meta.values[APP_META_KEY],
      agreement: xfer.meta.values[AGREEMENT_META_KEY],
      integratorMeta: xfer.meta.values[INTEGRATOR_META_KEY],
      sender: partyOf(xfer.sender), receiver: partyOf(xfer.receiver), amount: Number(xfer.amount ?? 0),
    };
  }
  return undefined;
}

export function legsOf(e) {
  if (e.streamId) {
    if (Array.isArray(e.legs) && e.legs.length) {
      return e.legs.map((l) => ({
        legId: l.legId, sender: l.sender ?? e.sender, receiver: l.receiver, amount: Number(l.amount ?? 0),
        relationship: `${e.streamId}/${l.legId}`, kind: 'distribution',
      }));
    }
    const rels = e.relationships ?? [];
    const recv = e.receivers ?? [e.receiver];
    if (rels.length) {
      return rels.map((relationship, i) => ({
        legId: relationship.slice(e.streamId.length + 1), sender: e.sender,
        receiver: recv.length === rels.length ? recv[i] : recv.length === 1 ? recv[0] : undefined,
        amount: Number(e.amount ?? 0) / rels.length, relationship, kind: 'distribution',
      }));
    }
  }
  return [{
    legId: undefined, sender: e.sender, receiver: e.receiver, amount: Number(e.amount ?? 0),
    relationship: e.streamId ?? streamOf(e.ref), kind: 'direct',
  }];
}

export function exclusionReasons(payer, receiver, excludeParties = new Set()) {
  const reasons = [];
  if (payer && excludeParties.has(payer)) reasons.push('affiliate_payer');
  if (receiver && excludeParties.has(receiver)) reasons.push('affiliate_receiver');
  if (payer && receiver && payer === receiver) reasons.push('self_payment');
  return reasons;
}

export function evaluateEvidence(evidence, { excludeParties = new Set(), registry = new Map() } = {}) {
  return evidence.map((raw) => {
    const e = { ...raw };
    delete e.excluded;
    const legs = legsOf(e).map((leg) => ({ ...leg, excludedReasons: exclusionReasons(leg.sender, leg.receiver, excludeParties) }));
    const excludedLegs = legs.filter((l) => l.excludedReasons.length);
    return {
      ...e,
      ...attribute(e, registry),
      legs,
      ...(excludedLegs.length === legs.length ? { excluded: true } : {}),
      ...(excludedLegs.length
        ? { excludedLegs: excludedLegs.map((l) => ({ relationship: l.relationship, sender: l.sender, receiver: l.receiver, reasons: l.excludedReasons })) }
        : {}),
    };
  });
}

export const keptLegs = (e) => (e.legs ?? legsOf(e)).filter((l) => !l.excludedReasons?.length);

export function resolveWindow({ windowStart, windowEnd, qualifyDays = 30, asOf } = {}) {
  if (!windowStart && !windowEnd) return null;
  const startMs = windowStart ? toMs(windowStart) : toMs(windowEnd) - qualifyDays * DAY_MS;
  const endMs = windowEnd ? toMs(windowEnd) : startMs + qualifyDays * DAY_MS;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw new Error(`invalid observation window: WINDOW_START=${windowStart} WINDOW_END=${windowEnd}`);
  }
  const asOfMs = toMs(asOf) ?? Date.now();
  return { start: iso(startMs), end: iso(endMs), startMs, endMs, effectiveEndMs: Math.min(endMs, asOfMs) };
}

function lifecycleOf(g, ctx) {
  const rows = [...new Map(g.rows.map((r) => [r.updateId ?? `t:${r.t}`, r])).values()]
    .filter((r) => Number.isFinite(r.t))
    .sort((a, b) => a.t - b.t);
  const times = rows.map((r) => r.t);
  const first = times[0];
  const last = times[times.length - 1];
  const intervals = times.slice(1).map((t, i) => t - times[i]);
  const perPeriod = intervals.map((d, i) => {
    const dp = rows[i + 1].period - rows[i].period;
    return Number.isFinite(dp) && dp >= 1 ? d / dp : d;
  });
  const periodMs = median(perPeriod) || null;
  const maxGapMs = intervals.length ? Math.max(...intervals) : 0;
  const metaActivated = rows.map((r) => r.activatedMs).filter(Number.isFinite);
  let activatedMs;
  let activatedAtSource;
  if (metaActivated.length) {
    activatedMs = Math.min(...metaActivated, first);
    activatedAtSource = 'meta';
  } else if (periodMs) {
    activatedMs = first - periodMs;
    activatedAtSource = 'inferred';
  } else {
    activatedMs = first;
    activatedAtSource = 'first_settlement';
  }
  if (periodMs && activatedMs < first - periodMs) activatedMs = first - periodMs;
  const activeMs = last - activatedMs;
  const activationObservable = !(activatedAtSource === 'meta' && ctx.sinceMs !== undefined && activatedMs < ctx.sinceMs);
  const points = activationObservable ? [activatedMs, ...times] : times;
  const pairs = points.slice(1).map((b, i) => [points[i], b]);
  const gapLimit = periodMs ? ctx.maxGapFactor * periodMs : Infinity;

  let expectedPeriods = rows.length;
  if (periodMs) {
    const fromSince = ctx.sinceMs !== undefined && activatedMs < ctx.sinceMs;
    const span = last - (fromSince ? ctx.sinceMs : activatedMs);
    expectedPeriods = Math.max(1, fromSince ? Math.floor(span / periodMs + 0.1) + 1 : Math.round(span / periodMs));
  }

  const reasons = [];
  let windowInfo;
  if (ctx.window) {
    const { startMs, effectiveEndMs } = ctx.window;
    const p = periodMs ?? 0;
    const gaps = pairs.filter(([a, b]) => b >= startMs && a <= effectiveEndMs).map(([a, b]) => b - a);
    const windowMaxGap = gaps.length ? Math.max(...gaps) : 0;
    if (activatedMs > startMs + p || last < effectiveEndMs - p) reasons.push('outside_window');
    if (windowMaxGap > gapLimit) reasons.push('gap');
    windowInfo = {
      maxGapDays: days(windowMaxGap),
      settlementsInWindow: times.filter((t) => t >= startMs && t <= effectiveEndMs).length,
    };
  } else {
    if (activeMs < ctx.qualifyDays * DAY_MS) reasons.push('too_short');
    if (pairs.some(([a, b]) => b - a > gapLimit)) reasons.push('gap');
  }
  if (rows.length < 2) reasons.push('insufficient_settlements');

  const latest = rows[rows.length - 1];
  const attribution = attribute({ sender: g.payer, appMeta: latest.appMeta, integratorMeta: latest.integratorMeta }, ctx.registry);
  return {
    relationship: g.relationship, kind: g.kind, streamId: g.streamId, ...(g.legId !== undefined ? { legId: g.legId } : {}),
    payer: g.payer, receiver: g.receiver,
    app: attribution.app, attributedBy: attribution.source,
    integrator: latest.integratorMeta ?? null, tagApp: attribution.tagApp ?? null,
    tagMismatch: rows.some((r) => {
      const tag = r.integratorMeta ?? r.appMeta;
      return attribution.source === 'registry' && Boolean(tag) && tag !== attribution.app;
    }),
    activatedAt: iso(activatedMs), activatedAtSource,
    firstSettledAt: iso(first), lastSettledAt: iso(last),
    settlements: rows.length,
    settlementUpdateIds: rows.map((r) => r.updateId).filter(Boolean),
    periodDays: periodMs ? days(periodMs) : null,
    medianIntervalDays: intervals.length ? days(median(intervals)) : null,
    maxGapDays: days(maxGapMs),
    activationLagDays: days(first - activatedMs),
    activeDays: days(activeMs),
    expectedPeriods,
    settlementSuccessPct: round(Math.min(1, rows.length / expectedPeriods) * 100, 1),
    mode: ctx.window ? 'window' : 'lifetime',
    qualifies: reasons.length === 0,
    reason: reasons[0] ?? null,
    reasons,
    ...(windowInfo ? { window: windowInfo } : {}),
  };
}

export function buildRelationships(evaluated, opts = {}) {
  const ctx = {
    registry: opts.registry ?? new Map(),
    qualifyDays: opts.qualifyDays ?? 30,
    maxGapFactor: opts.maxGapFactor ?? 1.5,
    sinceMs: toMs(opts.since),
    window: opts.window !== undefined ? opts.window : resolveWindow(opts),
  };
  const groups = new Map();
  for (const e of evaluated) {
    if (!e.ref && !e.streamId) continue;
    for (const leg of e.legs ?? legsOf(e)) {
      let g = groups.get(leg.relationship);
      if (!g) {
        g = {
          relationship: leg.relationship, kind: leg.kind, streamId: e.streamId ?? streamOf(e.ref), legId: leg.legId,
          payer: leg.sender, receiver: leg.receiver, rows: [], exclusion: new Set(),
        };
        groups.set(leg.relationship, g);
      }
      for (const r of leg.excludedReasons ?? []) g.exclusion.add(r);
      g.rows.push({
        t: toMs(e.recordTime) ?? toMs(e.settledAt),
        updateId: e.updateId,
        period: Number(e.period ?? cycleOf(e.ref)),
        activatedMs: toMs(e.activatedAt),
        appMeta: e.appMeta, integratorMeta: e.integratorMeta,
      });
    }
  }
  const relationships = [];
  const excludedRelationships = [];
  for (const g of groups.values()) {
    if (!g.rows.some((r) => Number.isFinite(r.t))) continue;
    const rec = lifecycleOf(g, ctx);
    if (g.exclusion.size) {
      const exclusionReasonsList = EXCLUSION_REASONS.filter((r) => g.exclusion.has(r));
      excludedRelationships.push({
        ...rec, qualifies: false, excluded: true,
        exclusionReason: exclusionReasonsList[0], exclusionReasons: exclusionReasonsList,
      });
    } else {
      relationships.push(rec);
    }
  }
  return { relationships, excludedRelationships };
}

function countByReason(records) {
  const byReason = Object.fromEntries(EXCLUSION_REASONS.map((r) => [r, 0]));
  for (const r of records) byReason[r.exclusionReason] = (byReason[r.exclusionReason] ?? 0) + 1;
  return { total: records.length, byReason };
}

function successOf(records) {
  const observed = records.reduce((s, r) => s + Math.min(r.settlements, r.expectedPeriods), 0);
  const expected = records.reduce((s, r) => s + r.expectedPeriods, 0);
  return { observed, expected, pct: expected ? round((observed / expected) * 100, 1) : null };
}

export function summarizeApps({ relationships, excludedRelationships }, { appNames = {}, registryApps = new Set() } = {}) {
  const apps = new Map();
  const get = (id) => {
    if (!apps.has(id)) apps.set(id, { app: id, rels: [], excluded: [] });
    return apps.get(id);
  };
  for (const r of relationships) get(r.app).rels.push(r);
  for (const r of excludedRelationships) get(r.app).excluded.push(r);
  return [...apps.values()]
    .map((a) => {
      const qualifying = a.rels.filter((r) => r.qualifies);
      const active = a.rels.map((r) => r.activeDays).filter(Number.isFinite);
      const success = successOf(a.rels);
      return {
        app: a.app,
        name: appNames[a.app]?.name ?? a.app,
        verified: registryApps.has(a.app),
        relationships: a.rels.length,
        qualifyingRelationships: qualifying.length,
        verifiedQualifyingRelationships: qualifying.filter((r) => r.attributedBy === 'registry').length,
        maxActiveDays: active.length ? Math.max(...active) : 0,
        medianActiveDays: active.length ? round(median(active)) : 0,
        settlementsObserved: success.observed,
        settlementsExpected: success.expected,
        settlementSuccessPct: success.pct,
        excludedRelationships: countByReason(a.excluded),
        nonQualifying: a.rels
          .filter((r) => !r.qualifies)
          .map((r) => ({
            relationship: r.relationship, payer: r.payer, receiver: r.receiver,
            reason: r.reason, reasons: r.reasons, activeDays: r.activeDays, maxGapDays: r.maxGapDays,
            settlements: r.settlements,
          })),
      };
    })
    .sort((x, y) => y.qualifyingRelationships - x.qualifyingRelationships || y.relationships - x.relationships);
}

export function buildLifecycleReport(evaluated, opts = {}) {
  const qualifyDays = opts.qualifyDays ?? 30;
  const maxGapFactor = opts.maxGapFactor ?? 1.5;
  const targetApps = opts.targetApps ?? 5;
  const targetStreams = opts.targetStreams ?? 50;
  const window = resolveWindow({ ...opts, qualifyDays });
  const { relationships, excludedRelationships } = buildRelationships(evaluated, { ...opts, qualifyDays, maxGapFactor, window });
  const perApp = summarizeApps({ relationships, excludedRelationships }, opts);

  const asOfMs = toMs(opts.asOf) ?? Date.now();
  let elapsedMs;
  if (window) {
    elapsedMs = Math.max(0, Math.min(window.endMs, asOfMs) - window.startMs);
  } else {
    const starts = relationships.map((r) => toMs(r.activatedAt)).filter(Number.isFinite);
    const startMs = toMs(opts.since) ?? (starts.length ? Math.min(...starts) : asOfMs);
    elapsedMs = Math.max(0, asOfMs - startMs);
  }
  const observationDays = {
    elapsed: days(elapsedMs),
    required: qualifyDays,
    complete: window
      ? asOfMs >= window.endMs && window.endMs - window.startMs >= qualifyDays * DAY_MS
      : elapsedMs >= qualifyDays * DAY_MS,
  };

  const qualifying = relationships.filter((r) => r.qualifies);
  const verifiedApps = perApp.filter((a) => a.verifiedQualifyingRelationships > 0).map((a) => a.app);
  const anyApps = perApp.filter((a) => a.qualifyingRelationships > 0).map((a) => a.app);
  const success = successOf(relationships);
  const milestone = {
    mode: window ? 'window' : 'lifetime',
    qualifyDays, maxGapFactor,
    window: window ? { start: window.start, end: window.end } : null,
    observationDays,
    verifiedFeaturedApps: {
      count: verifiedApps.length, target: targetApps,
      met: verifiedApps.length >= targetApps && observationDays.complete,
      apps: verifiedApps,
      unverifiedAppsWithQualifyingStream: anyApps.filter((a) => !verifiedApps.includes(a)),
    },
    qualifyingRecipientStreams: {
      count: qualifying.length, target: targetStreams,
      met: qualifying.length >= targetStreams && observationDays.complete,
      verified: qualifying.filter((r) => r.attributedBy === 'registry').length,
      byKind: {
        distribution: qualifying.filter((r) => r.kind === 'distribution').length,
        direct: qualifying.filter((r) => r.kind === 'direct').length,
      },
    },
    settlementSuccessPct: success.pct,
    settlementsObserved: success.observed,
    settlementsExpected: success.expected,
    excludedRelationships: countByReason(excludedRelationships),
  };
  return {
    config: { qualifyDays, maxGapFactor, window: milestone.window, targetApps, targetStreams },
    milestone, perApp, relationships, excludedRelationships,
  };
}

export function formatLifecycleTable(lifecycle) {
  const cols = [['App', 28], ['Qualifying streams', 18], ['Total relationships', 19], ['Days active (max)', 17]];
  const row = (cells) => cells.map((c, i) => String(c).padEnd(cols[i][1])).join(' | ');
  const lines = [row(cols.map(([h]) => h)), cols.map(([, w]) => '-'.repeat(w)).join('-+-')];
  for (const a of lifecycle.perApp) {
    lines.push(row([`${a.name}${a.verified ? '' : ' (unverified)'}`.slice(0, 28), a.qualifyingRelationships, a.relationships, a.maxActiveDays]));
  }
  const m = lifecycle.milestone;
  const ex = m.excludedRelationships;
  lines.push(
    '',
    `Milestone (${m.mode}${m.window ? ` ${m.window.start} → ${m.window.end}` : ''}):`,
    `  Verified featured apps with >=1 qualifying stream: ${m.verifiedFeaturedApps.count} / ${m.verifiedFeaturedApps.target}`,
    `  Qualifying recipient streams: ${m.qualifyingRecipientStreams.count} / ${m.qualifyingRecipientStreams.target}` +
      ` (registry-verified ${m.qualifyingRecipientStreams.verified})`,
    `  Observation window: ${m.observationDays.elapsed} / ${m.observationDays.required} days` +
      `${m.observationDays.complete ? '' : ' (incomplete)'}`,
    `  Settlement success: ${m.settlementSuccessPct ?? 'n/a'}%` +
      ` (${m.settlementsObserved} of ${m.settlementsExpected} expected periods)`,
    `  Excluded relationships: ${ex.total}` +
      ` (${Object.entries(ex.byReason).map(([k, v]) => `${k}=${v}`).join(', ')})`,
  );
  return lines.join('\n');
}

function range(values) {
  if (!values.length) return null;
  const sorted = [...values].sort();
  return { first: sorted[0], last: sorted[sorted.length - 1] };
}

async function main() {
  if (!SCAN || !SINCE) {
    console.error('SCAN_URL and SINCE are required. See header for usage.');
    process.exit(1);
  }
  const excludeParties = new Set(
    env('EXCLUDE_PARTIES') ? JSON.parse(readFileSync(env('EXCLUDE_PARTIES'), 'utf8')) : [],
  );
  const integrators = env('INTEGRATORS')
    ? JSON.parse(readFileSync(env('INTEGRATORS'), 'utf8'))
    : { apps: {} };
  const partyToApp = registryFrom(integrators);

  // -------------------------------------------------------------------------
  // Scan paging
  // -------------------------------------------------------------------------

  async function page(after) {
    const body = { page_size: 200, daml_value_encoding: 'compact_json' };
    if (after) body.after = after;
    const res = await fetch(`${SCAN}/api/scan/v2/updates`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const t = await res.text();
    if (!res.ok) throw new Error(`v2/updates ${res.status}: ${t.slice(0, 300)}`);
    return JSON.parse(t);
  }

  /**
   * Synchronizer migrations restart the update stream: the `after` cursor
   * is ordered by (migration_id, record_time), so paging must start at the
   * CURRENT migration or it replays the entire prior-era history (MainNet
   * is past migration 1; TestNet was on 1). Auto-detect: highest migration
   * id that still has records after SINCE. Override with MIGRATION_ID.
   */
  async function detectMigrationId() {
    if (env('MIGRATION_ID')) return Number(env('MIGRATION_ID'));
    for (let m = 12; m >= 0; m--) {
      const res = await page({ after_record_time: SINCE, after_migration_id: m });
      if ((res.transactions ?? []).length > 0) return m;
    }
    return 1;
  }

  // -------------------------------------------------------------------------
  // State (incremental mode)
  // -------------------------------------------------------------------------

  const state = STATE_FILE && existsSync(STATE_FILE)
    ? JSON.parse(readFileSync(STATE_FILE, 'utf8'))
    : { cursor: { after_record_time: SINCE, after_migration_id: await detectMigrationId() }, scanned: 0, evidence: [] };
  console.error(`starting at migration_id=${state.cursor.after_migration_id}, record_time=${state.cursor.after_record_time}`);

  const saveState = () => {
    if (STATE_FILE) writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  };

  let pages = 0;
  outer: while (pages < MAX_PAGES) {
    pages += 1;
    const res = await page(state.cursor);
    const txs = res.transactions ?? [];
    if (!txs.length) break;
    for (const tx of txs) {
      if (tx.record_time > UNTIL) break outer;
      state.scanned += 1;
      for (const ev of Object.values(tx.events_by_id ?? {})) {
        const found = attributionOf(ev);
        if (!found) continue;
        state.evidence.push({ ...found, ...attribute(found, partyToApp), recordTime: tx.record_time, updateId: tx.update_id });
        break; // one count per transaction
      }
      state.cursor = { after_record_time: tx.record_time, after_migration_id: tx.migration_id ?? 1 };
    }
    saveState();
  }
  saveState();

  // -------------------------------------------------------------------------
  // Per-app rollup
  // -------------------------------------------------------------------------

  const evaluated = evaluateEvidence(state.evidence, { excludeParties, registry: partyToApp });
  const included = evaluated.filter((e) => !e.excluded);
  const legAmount = (e) => keptLegs(e).reduce((s, l) => s + Number(l.amount ?? 0), 0);
  const keptReceivers = (e) => keptLegs(e).map((l) => l.receiver).filter(Boolean);
  const keptRelationships = (e) => (e.streamId ? keptLegs(e).map((l) => l.relationship) : []);

  const lifecycle = buildLifecycleReport(evaluated, {
    registry: partyToApp,
    appNames: integrators.apps ?? {},
    registryApps: new Set(Object.keys(integrators.apps ?? {})),
    qualifyDays: QUALIFY_DAYS, maxGapFactor: MAX_GAP_FACTOR,
    windowStart: WINDOW_START || undefined, windowEnd: WINDOW_END || undefined,
    since: SINCE,
    asOf: new Date(Math.min(Date.now(), toMs(UNTIL) ?? Date.now())).toISOString(),
    targetApps: TARGET_APPS, targetStreams: TARGET_STREAMS,
  });
  const lifecycleByApp = new Map(lifecycle.perApp.map((a) => [a.app, a]));

  const apps = new Map();
  for (const e of included) {
    const a = apps.get(e.app) ?? {
      app: e.app,
      name: integrators.apps?.[e.app]?.name ?? e.app,
      settlements: 0, totalAmount: 0,
      streams: new Set(), senders: new Set(), receivers: new Set(),
      batchRecords: new Set(), relationships: new Set(), activatedAt: [], settledAt: [],
      bySource: { registry: 0, tag: 0, namespace: 0 }, tagMismatches: 0,
      firstSeen: e.recordTime, lastSeen: e.recordTime,
    };
    a.settlements += 1;
    a.totalAmount += legAmount(e);
    a.streams.add(streamOf(e.ref));
    if (e.streamId) a.batchRecords.add(e.streamId);
    for (const relationship of keptRelationships(e)) a.relationships.add(relationship);
    if (e.activatedAt) a.activatedAt.push(e.activatedAt);
    if (e.settledAt) a.settledAt.push(e.settledAt);
    if (e.sender) a.senders.add(e.sender);
    for (const r of keptReceivers(e)) a.receivers.add(r);
    a.bySource[e.source ?? 'namespace'] += 1;
    if (e.tagMismatch) a.tagMismatches += 1;
    if (e.recordTime < a.firstSeen) a.firstSeen = e.recordTime;
    if (e.recordTime > a.lastSeen) a.lastSeen = e.recordTime;
    apps.set(e.app, a);
  }

  const perApp = [...apps.values()]
    .map((a) => {
      const trafficBytes = a.settlements * BYTES_PER_SETTLEMENT;
      const trafficUsd = (trafficBytes / 1e6) * TRAFFIC_PRICE_USD_PER_MB;
      const lc = lifecycleByApp.get(a.app);
      return {
        app: a.app, name: a.name,
        settlements: a.settlements,
        totalAmountSettled: Number(a.totalAmount.toFixed(10)),
        distinctStreams: a.streams.size,
        distributionRecords: a.batchRecords.size,
        recipientRelationships: a.relationships.size,
        qualifyingRelationships: lc?.qualifyingRelationships ?? 0,
        excludedRelationships: lc?.excludedRelationships.total ?? 0,
        activatedAtRange: range(a.activatedAt),
        settledAtRange: range(a.settledAt),
        distinctSenders: a.senders.size,
        distinctReceivers: a.receivers.size,
        attributedBy: a.bySource,
        tagMismatches: a.tagMismatches,
        imputedTrafficBytes: trafficBytes,
        imputedTrafficUsd: Number(trafficUsd.toFixed(4)),
        ...(CC_PRICE_USD ? { imputedBurnCc: Number((trafficUsd / CC_PRICE_USD).toFixed(4)) } : {}),
        firstSeen: a.firstSeen, lastSeen: a.lastSeen,
      };
    })
    .sort((x, y) => y.settlements - x.settlements);

  // Per-agreement rollup (interest agreements etc. — settlements stamped
  // with cantonstreams.dev/agreement).
  const agreements = new Map();
  for (const e of included) {
    if (!e.agreement) continue;
    const g = agreements.get(e.agreement) ?? {
      agreement: e.agreement, settlements: 0, totalAmount: 0,
      receivers: new Set(), apps: new Set(),
      firstSeen: e.recordTime, lastSeen: e.recordTime,
    };
    g.settlements += 1;
    g.totalAmount += legAmount(e);
    for (const r of keptReceivers(e)) g.receivers.add(r);
    g.apps.add(e.app);
    if (e.recordTime < g.firstSeen) g.firstSeen = e.recordTime;
    if (e.recordTime > g.lastSeen) g.lastSeen = e.recordTime;
    agreements.set(e.agreement, g);
  }
  const perAgreement = [...agreements.values()]
    .map((g) => ({
      agreement: g.agreement,
      settlements: g.settlements,
      totalAmountSettled: Number(g.totalAmount.toFixed(10)),
      apps: [...g.apps],
      distinctReceivers: g.receivers.size,
      firstSeen: g.firstSeen, lastSeen: g.lastSeen,
    }))
    .sort((x, y) => y.settlements - x.settlements);

  // Settlements whose operator-stamped integrator/app tag disagrees with
  // the payer party's registered owner — the attributions a reviewer should
  // scrutinise: real on-chain activity credited to a project the payer party
  // does not belong to. Attribution itself used the registry, not the tag.
  const tagMismatches = included
    .filter((e) => e.tagMismatch)
    .map((e) => ({
      updateId: e.updateId, recordTime: e.recordTime, sender: e.sender,
      registryApp: e.app, tagApp: e.tagApp, ref: e.ref,
    }));
  const report = {
    generatedAt: new Date().toISOString(),
    scanUrl: SCAN,
    window: { since: SINCE, until: UNTIL },
    method: {
      metaKey: META_KEY, appMetaKey: APP_META_KEY, integratorMetaKey: INTEGRATOR_META_KEY, refPattern: REF_PATTERN.source,
      excludedParties: excludeParties.size, incremental: Boolean(STATE_FILE),
      attribution: 'registry-first: payer party authoritative; cantonstreams.dev/integrator (else app) tag is a flagged hint',
      eligibility: 'per leg: relationship excluded when payer or receiver is an excluded party, or payer == receiver',
      qualification: lifecycle.config,
    },
    networkTransactionsScanned: state.scanned,
    totals: {
      settlements: included.length,
      excludedAsAffiliate: evaluated.length - included.length,
      partiallyExcludedSettlements: included.filter((e) => e.excludedLegs?.length).length,
      amountSettled: Number(included.reduce((s, e) => s + legAmount(e), 0).toFixed(10)),
      distinctApps: perApp.length,
      distinctStreams: new Set(included.map((e) => streamOf(e.ref))).size,
      distributionRecords: new Set(included.filter((e) => e.streamId).map((e) => e.streamId)).size,
      recipientRelationships: new Set(included.flatMap(keptRelationships)).size,
      qualifyingRelationships: lifecycle.relationships.filter((r) => r.qualifies).length,
      excludedRelationships: lifecycle.excludedRelationships.length,
      tagMismatches: tagMismatches.length,
    },
    milestone: lifecycle.milestone,
    perApp,
    perAppLifecycle: lifecycle.perApp,
    relationships: lifecycle.relationships,
    excludedRelationships: lifecycle.excludedRelationships,
    perAgreement,
    tagMismatches,
    evidence: STATE_FILE ? `see ${STATE_FILE}` : evaluated,
  };
  console.log(JSON.stringify(report, null, 2));

  console.error('\nPer-app usage:');
  for (const a of perApp) {
    console.error(`  ${a.name.padEnd(28)} settlements=${String(a.settlements).padStart(5)}  ` +
      `amount=${String(a.totalAmountSettled).padStart(14)}  streams=${a.distinctStreams}  ` +
      `relationships=${a.recipientRelationships}  ` +
      `receivers=${a.distinctReceivers}  traffic≈${(a.imputedTrafficBytes / 1000).toFixed(1)}KB/$${a.imputedTrafficUsd}` +
      `${a.imputedBurnCc !== undefined ? `/${a.imputedBurnCc}CC` : ''}  active ${a.firstSeen.slice(0, 10)}→${a.lastSeen.slice(0, 10)}`);
  }
  console.error(`\nLifecycle (qualify >= ${QUALIFY_DAYS}d, max gap ${MAX_GAP_FACTOR}× period):`);
  console.error(formatLifecycleTable(lifecycle));
  if (tagMismatches.length) {
    console.error(`\nWARNING: ${tagMismatches.length} settlement(s) where the integrator/app tag ` +
      `disagrees with the payer party's registered owner. Attribution used the registry (payer party), ` +
      `not the tag — see report.tagMismatches.`);
  }
  console.error(`\nReproduce with the same env — no privileged access required.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
