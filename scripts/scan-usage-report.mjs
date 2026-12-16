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
 *   LIFECYCLE_FILE=lifecycle.json SETTLE_GRACE_SECONDS=86400 MIGRATION_ID MAX_PAGES=2000 PAGE_SIZE=100
 *   ASSETS_FILE=config/assets.json NETWORK=mainnet
 *   EVIDENCE_HTML=evidence.html EVIDENCE_JSON=evidence.json EXPLORER_URL=https://ccview.io/updates/

 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { publicEvidence, renderEvidencePage } from './m4-evidence-page.mjs';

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
const PAGE_SIZE = Math.min(100, Math.max(1, Number(env('PAGE_SIZE', '100')) || 100));
const STATE_FILE = env('STATE_FILE');
const LIFECYCLE_FILE = env('LIFECYCLE_FILE');
const QUALIFY_DAYS = Number(env('QUALIFY_DAYS', '30'));
const MAX_GAP_FACTOR = Number(env('MAX_GAP_FACTOR', '1.5'));
const SETTLE_GRACE_SECONDS = Number(env('SETTLE_GRACE_SECONDS', '86400'));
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
const STREAM_ID_KEY = 'cantonstreams.dev/stream-id';
const SEQUENCE_KEY = 'cantonstreams.dev/settlement-sequence';
const PERIOD_KEY = 'cantonstreams.dev/period';
const BATCH_ID_KEY = 'cantonstreams.dev/batch-id';
const LEG_PERIODS_KEY = 'cantonstreams.dev/leg-periods';
const RECIPIENT_AUTHORIZATION_KEY = 'cantonstreams.dev/recipient-authorization-id';

export const EVENT_KINDS = Object.freeze({
  allocation_created: false,
  recipient_authorization: false,
  pending_transfer_instruction: false,
  allocation_cancelled: false,
  allocation_withdrawn: false,
  transfer_failed: false,
  transfer_result_unknown: false,
  unclassified: false,
  settle_batch: true,
  direct_transfer_completed: true,
  transfer_instruction_accepted: true,
});
export const countsAsPayment = (kind) => EVENT_KINDS[kind] === true;
const LINKABLE_KINDS = new Set(['allocation_created', 'recipient_authorization', 'pending_transfer_instruction']);
const ALLOCATION_KINDS = new Set(['allocation_created', 'recipient_authorization']);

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
const finite = (xs) => xs.filter(Number.isFinite);
const maxOf = (...xs) => (finite(xs).length ? Math.max(...finite(xs)) : undefined);
const minOf = (...xs) => (finite(xs).length ? Math.min(...finite(xs)) : undefined);
const intOf = (v) => {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isInteger(n) ? n : undefined;
};
const streamOf = (ref) => String(ref ?? '').replace(/:cycle-\d+$/, '');
const cycleOf = (ref) => {
  const m = /:cycle-(\d+)$/.exec(String(ref ?? ''));
  return m ? Number(m[1]) : undefined;
};
const legIdOf = (v) => (v && typeof v === 'object' ? v.text ?? v.id : v);
const sequenceOf = (e) => intOf(e.sequence) ?? intOf(e.period) ?? cycleOf(e.ref);
const legPeriodsOf = (v) => new Map(String(v ?? '').split(',').map((p) => p.trim().split(':')).filter((p) => p.length === 2).map(([l, n]) => [l, intOf(n)]));
const paymentClaimsOf = (e) => {
  const perLeg = (e.legs ?? []).filter((l) => l.streamId && l.sequence !== undefined);
  if (perLeg.length) return perLeg.map((l) => [l.streamId, l.sequence]);
  const streamId = paymentStreamOf(e);
  const sequence = sequenceOf(e);
  return streamId && sequence !== undefined ? [[streamId, sequence]] : [];
};
const paymentStreamOf = (e) => e.streamId ?? (e.ref ? streamOf(e.ref) : undefined);

export function registryFrom(integrators) {
  const partyToApp = new Map();
  for (const [appId, info] of Object.entries(integrators?.apps ?? {})) {
    for (const p of info.parties ?? []) partyToApp.set(p, appId);
  }
  return partyToApp;
}

export function featuredAppsFrom(integrators) {
  return new Set(
    Object.entries(integrators?.apps ?? {})
      .filter(([, info]) => info?.featuredApp === true)
      .map(([appId]) => appId),
  );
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

const partyOf = (p) => (p && typeof p === 'object' ? p.owner : p);
const sideOf = (s) => (s && typeof s === 'object' ? s.tag : s);
const metaValues = (...metas) => Object.assign({}, ...metas.map((m) => m?.values ?? {}));
const tagMeta = (values) => ({
  appMeta: values[APP_META_KEY], agreement: values[AGREEMENT_META_KEY], integratorMeta: values[INTEGRATOR_META_KEY],
});
const outputOf = (ev) => {
  const out = ev.exercise_result?.output;
  return out && typeof out === 'object' ? { tag: String(out.tag ?? ''), value: out.value ?? {} } : { tag: '', value: {} };
};
const classified = (kind, fields) => ({ kind, countsAsPayment: countsAsPayment(kind), ...fields });
const LINKED_FIELDS = ['ref', 'appMeta', 'agreement', 'integratorMeta', 'sender', 'receiver', 'amount', 'streamId'];
const linked = (kind, source, ev) => classified(kind, {
  ...Object.fromEntries(LINKED_FIELDS.filter((k) => source[k] !== undefined).map((k) => [k, source[k]])),
  contractId: ev.contract_id,
  linkedUpdateId: source.updateId,
});

export function attributionOf(ev, known = new Map()) {
  const arg = ev.choice_argument ?? ev.exercise_argument ?? {};
  if (ev.choice === 'SettlementFactory_SettleBatch') {
    const values = arg.extraArgs?.meta?.values ?? {};
    const legs = arg.transferLegs ?? [];
    const batchId = values[STREAM_ID_KEY] ? undefined : values[BATCH_ID_KEY];
    const streamId = values[STREAM_ID_KEY] ?? batchId;
    if ((!values[META_KEY] && !streamId) || !legs.length) return undefined;
    const receivers = [...new Set(legs.map((l) => partyOf(l.receiver)).filter(Boolean))];
    const metaLegIds = String(values['cantonstreams.dev/legs'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const legPeriods = legPeriodsOf(values[LEG_PERIODS_KEY]);
    const legDetails = legs.map((l, i) => {
      const legId = legIdOf(l.transferLegId) ?? metaLegIds[i] ?? String(i + 1);
      const memberStreamId = batchId ? l.meta?.values?.[STREAM_ID_KEY] ?? `${batchId}.${legId}` : undefined;
      return {
        legId,
        sender: partyOf(l.sender), receiver: partyOf(l.receiver), amount: Number(l.amount ?? 0),
        ...(memberStreamId ? { streamId: memberStreamId, sequence: legPeriods.get(legId) } : {}),
      };
    });
    return classified('settle_batch', {
      ref: values[META_KEY], ...tagMeta(values),
      sender: partyOf(legs[0].sender), receiver: receivers[0], receivers,
      amount: legs.reduce((sum, l) => sum + Number(l.amount ?? 0), 0),
      ...(streamId
        ? {
            streamId,
            ...(batchId ? { batchId } : {}),
            legs: legDetails,
            relationships: legDetails.map((l) => `${l.streamId ?? streamId}/${l.legId}`),
            sequence: intOf(values[SEQUENCE_KEY]) ?? intOf(values[PERIOD_KEY]),
            activatedAt: values['cantonstreams.dev/activated-at'],
            settledAt: values['cantonstreams.dev/settled-at'],
          }
        : {}),
    });
  }
  if (ev.choice === 'AllocationFactory_Allocate') {
    const alloc = arg.allocation ?? {};
    const values = metaValues(arg.settlement?.meta, alloc.meta, arg.extraArgs?.meta);
    const streamId = values[STREAM_ID_KEY];
    if (!streamId && !values[META_KEY]) return undefined;
    const sides = alloc.transferLegSides ?? [];
    const receiverSide = values[RECIPIENT_AUTHORIZATION_KEY] !== undefined
      || (sides.length > 0 && sides.every((s) => sideOf(s.side) === 'ReceiverSide'));
    const authorizer = partyOf(alloc.authorizer);
    const other = partyOf(sides[0]?.otherside);
    return classified(receiverSide ? 'recipient_authorization' : 'allocation_created', {
      ref: values[META_KEY], ...tagMeta(values), streamId,
      sender: receiverSide ? other : authorizer,
      receiver: receiverSide ? authorizer : other,
      amount: sides.reduce((sum, s) => sum + Number(s.amount ?? 0), 0),
      contractId: outputOf(ev).value.allocationCid,
    });
  }
  const spec = ev.create_arguments?.allocation;
  if (spec) {
    const values = metaValues(spec.settlement?.meta, spec.transferLeg?.meta);
    const refId = spec.settlement?.settlementRef?.id ?? '';
    const ref = values[META_KEY] ?? (REF_PATTERN.test(refId) ? refId : undefined);
    if (ref) {
      const leg = spec.transferLeg ?? {};
      return classified('allocation_created', {
        ref, ...tagMeta(values),
        sender: partyOf(leg.sender), receiver: partyOf(leg.receiver), amount: Number(leg.amount ?? 0),
        contractId: ev.contract_id,
      });
    }
  }
  const xfer = arg.transfer;
  if (ev.choice === 'TransferFactory_Transfer' && xfer?.meta?.values?.[META_KEY]) {
    const values = xfer.meta.values;
    const out = outputOf(ev);
    const kind = /_Completed$/.test(out.tag) ? 'direct_transfer_completed'
      : /_Pending$/.test(out.tag) ? 'pending_transfer_instruction'
        : /_Failed$/.test(out.tag) ? 'transfer_failed'
          : 'transfer_result_unknown';
    return classified(kind, {
      ref: values[META_KEY], ...tagMeta(values),
      sender: partyOf(xfer.sender), receiver: partyOf(xfer.receiver), amount: Number(xfer.amount ?? 0),
      ...(kind === 'pending_transfer_instruction' ? { contractId: out.value.transferInstructionCid } : {}),
    });
  }
  const source = ev.contract_id ? known.get(ev.contract_id) : undefined;
  if (source) {
    if (ev.choice === 'TransferInstruction_Accept' && source.kind === 'pending_transfer_instruction') {
      return linked('transfer_instruction_accepted', source, ev);
    }
    if (ALLOCATION_KINDS.has(source.kind) && ev.choice === 'Allocation_Cancel') return linked('allocation_cancelled', source, ev);
    if (ALLOCATION_KINDS.has(source.kind) && ev.choice === 'Allocation_Withdraw') return linked('allocation_withdrawn', source, ev);
  }
  return undefined;
}

export function evidenceFromTransaction(tx, known = new Map()) {
  const out = [];
  let paid = false;
  for (const [eventId, ev] of Object.entries(tx.events_by_id ?? {})) {
    const found = attributionOf(ev, known);
    if (!found) continue;
    if (found.countsAsPayment) {
      if (paid) continue;
      paid = true;
    }
    const rec = { ...found, recordTime: tx.record_time, updateId: tx.update_id, migrationId: tx.migration_id, eventId };
    if (rec.contractId && LINKABLE_KINDS.has(rec.kind)) known.set(rec.contractId, rec);
    out.push(rec);
  }
  return out;
}

export function legsOf(e) {
  if (e.streamId) {
    if (Array.isArray(e.legs) && e.legs.length) {
      return e.legs.map((l) => ({
        legId: l.legId, sender: l.sender ?? e.sender, receiver: l.receiver, amount: Number(l.amount ?? 0),
        relationship: `${l.streamId ?? e.streamId}/${l.legId}`, kind: 'distribution',
        ...(l.streamId ? { streamId: l.streamId, sequence: l.sequence } : {}),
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

const classifyLegacy = (e) => {
  const kind = e.kind ?? (e.streamId ? 'settle_batch' : 'unclassified');
  return { ...e, kind, countsAsPayment: countsAsPayment(kind) };
};
const evidenceKey = (e) => (e.countsAsPayment
  ? `payment|${e.updateId}`
  : `${e.kind}|${e.updateId}|${e.eventId ?? e.contractId ?? ''}`);

export function normalizeEvidence(evidence, { fromMs, toMs: toBound } = {}) {
  const stats = { input: evidence.length, outOfRange: 0, duplicates: 0, conflicting: 0 };
  const inRange = [];
  for (const raw of evidence) {
    const e = classifyLegacy(raw);
    const t = toMs(e.recordTime);
    if (!Number.isFinite(t) || (Number.isFinite(fromMs) && t < fromMs) || (Number.isFinite(toBound) && t > toBound)) {
      stats.outOfRange += 1;
      continue;
    }
    inRange.push({ e, t });
  }
  inRange.sort((a, b) => a.t - b.t);
  const seen = new Set();
  const claims = new Map();
  const conflicts = new Map();
  const kept = [];
  for (const { e } of inRange) {
    const key = evidenceKey(e);
    if (seen.has(key)) {
      stats.duplicates += 1;
      continue;
    }
    seen.add(key);
    if (e.countsAsPayment) {
      const keys = paymentClaimsOf(e).map(([streamId, sequence]) => ({ streamId, sequence, claimKey: `${streamId}#${sequence}` }));
      const clash = keys.find((k) => claims.has(k.claimKey));
      if (clash) {
        const first = claims.get(clash.claimKey);
        stats.conflicting += 1;
        const c = conflicts.get(clash.claimKey) ?? {
          source: 'scan', streamId: clash.streamId, sequence: clash.sequence,
          counted: { updateId: first.updateId, recordTime: first.recordTime }, ignored: [],
        };
        c.ignored.push({ updateId: e.updateId, recordTime: e.recordTime });
        conflicts.set(clash.claimKey, c);
        continue;
      }
      for (const k of keys) claims.set(k.claimKey, e);
    }
    kept.push(e);
  }
  return { evidence: kept, conflicts: [...conflicts.values()], stats };
}

export function resolveWindow({ windowStart, windowEnd, qualifyDays = 30 } = {}) {
  if (!windowStart) return null;
  const startMs = toMs(windowStart);
  const endMs = windowEnd ? toMs(windowEnd) : startMs + qualifyDays * DAY_MS;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw new Error(`invalid observation window: WINDOW_START=${windowStart} WINDOW_END=${windowEnd}`);
  }
  if (endMs - startMs < qualifyDays * DAY_MS) {
    throw new Error(`observation window is shorter than QUALIFY_DAYS=${qualifyDays}`);
  }
  return { start: iso(startMs), end: iso(endMs), startMs, endMs };
}

export function parseLifecycle(doc) {
  if (!doc || doc.version !== 1) throw new Error('LIFECYCLE_FILE: expected version 1');
  if (!Array.isArray(doc.streams)) throw new Error('LIFECYCLE_FILE: streams must be an array');
  if (!doc.coverage || typeof doc.coverage !== 'object') throw new Error('LIFECYCLE_FILE: coverage is required');
  for (const key of ['toRecordTime', 'snapshotReadAt', 'lastRecordTime']) {
    const value = doc.coverage[key];
    if (value !== null && value !== undefined && !Number.isFinite(toMs(value))) {
      throw new Error(`LIFECYCLE_FILE: coverage.${key} must be a timestamp`);
    }
  }
  if (doc.coverage.complete === true && !Number.isFinite(toMs(doc.coverage.toRecordTime))) {
    throw new Error('LIFECYCLE_FILE: coverage.toRecordTime must be a timestamp');
  }
  for (const s of doc.streams) {
    if (!s?.streamId || !s.payer || !Array.isArray(s.legs)) {
      throw new Error(`LIFECYCLE_FILE: stream ${s?.streamId ?? '?'} needs streamId, payer and legs`);
    }
    if (s.endTime !== null && s.endTime !== undefined && !Number.isFinite(toMs(s.endTime))) {
      throw new Error(`LIFECYCLE_FILE: stream ${s.streamId} has an invalid endTime`);
    }
    for (const ev of s.events ?? []) {
      if (!Number.isFinite(toMs(ev.at))) throw new Error(`LIFECYCLE_FILE: stream ${s.streamId} has an event without a valid "at"`);
    }
  }
  return doc;
}

export function lifecycleCoverageOf(coverage = {}) {
  const snapshotMs = toMs(coverage.snapshotReadAt);
  const snapshotOffset = coverage.snapshotOffset ?? null;
  const recordToMs = toMs(coverage.toRecordTime);
  const reasons = [];
  if (coverage.complete !== true) reasons.push(`export_incomplete:${coverage.stoppedReason ?? 'unknown'}`);
  if (!Number.isFinite(snapshotMs) || snapshotOffset === null) reasons.push('snapshot_unknown');
  else if (coverage.readThroughOffset === null || coverage.readThroughOffset === undefined
    || String(coverage.readThroughOffset) !== String(snapshotOffset)) reasons.push('snapshot_not_reached');
  if (Number.isFinite(snapshotMs) && Number.isFinite(recordToMs) && recordToMs > snapshotMs) reasons.push('coverage_after_snapshot');
  const complete = reasons.length === 0;
  return {
    complete,
    coveredToMs: complete ? snapshotMs : minOf(toMs(coverage.lastRecordTime), recordToMs, snapshotMs),
    snapshotOffset,
    snapshotReadAt: coverage.snapshotReadAt ?? null,
    readThroughOffset: coverage.readThroughOffset ?? null,
    stoppedReason: coverage.stoppedReason ?? null,
    incompleteReasons: [...reasons, ...(complete ? [] : (coverage.incompleteReasons ?? []).map((r) => `export:${r}`))],
  };
}

const CLOSING_EVENTS = new Set(['paused', 'cancelled', 'completed']);

export function activeIntervals(events = []) {
  const intervals = [];
  let open;
  let deadlineMs;
  for (const ev of events) {
    const t = toMs(ev.at);
    if (ev.type === 'funded') {
      deadlineMs = toMs(ev.settlementDeadline);
    } else if (ev.type === 'activated' || ev.type === 'resumed') {
      if (!open) open = { startMs: t, endMs: null, closedBy: null, deadlineMs };
    } else if (open && (CLOSING_EVENTS.has(ev.type) || (ev.type === 'settled' && ev.exhausted === true))) {
      open.endMs = t;
      open.closedBy = ev.type === 'settled' ? 'funding_exhausted' : ev.type;
      intervals.push(open);
      open = undefined;
    }
  }
  if (open) intervals.push(open);
  return intervals;
}

export function scheduledIntervals(stream) {
  const startMs = toMs(stream.startTime);
  const endMs = stream.endTime === null ? Infinity : toMs(stream.endTime);
  if (!Number.isFinite(startMs) || endMs === undefined) return null;
  const out = [];
  for (const i of activeIntervals(stream.events)) {
    const from = Math.max(i.startMs, startMs);
    const closes = [
      [i.endMs ?? Infinity, i.closedBy],
      [endMs, 'scheduled_end'],
      ...(Number.isFinite(i.deadlineMs) ? [[i.deadlineMs, 'funding_deadline']] : []),
    ].sort((a, b) => a[0] - b[0]);
    const [to, closedBy] = closes[0];
    if (to <= from) continue;
    out.push({
      startMs: from,
      endMs: Number.isFinite(to) ? to : null,
      closedBy: Number.isFinite(to) ? closedBy : null,
      activatedMs: i.startMs,
      deadlineMs: i.deadlineMs,
      deadlineUnknown: !Number.isFinite(i.deadlineMs),
    });
  }
  return out;
}

const CLOSE_REASONS = {
  paused: 'paused_in_window',
  funding_exhausted: 'funding_exhausted_in_window',
  funding_deadline: 'funding_deadline_in_window',
  scheduled_end: 'scheduled_end_in_window',
};

export function evaluateActiveThroughout(intervals, window, coverageToMs) {
  if (intervals === null) return { status: 'fail', reasons: ['invalid_schedule'], interval: null };
  if (!(coverageToMs >= window.startMs)) return { status: 'pending', reasons: ['window_not_elapsed'], interval: null };
  const containing = intervals.filter((i) => i.startMs <= window.startMs).pop();
  if (!containing || (containing.endMs !== null && containing.endMs < window.startMs)) {
    const next = intervals.find((i) => i.startMs > window.startMs && i.startMs <= window.endMs);
    return {
      status: 'fail', reasons: ['not_active_at_window_start'], interval: null,
      ...(next ? { activatedInWindowAt: iso(next.startMs) } : {}),
    };
  }
  const interval = {
    activatedAt: iso(containing.startMs), closedAt: iso(containing.endMs), closedBy: containing.closedBy,
    ...(containing.activatedMs !== undefined && containing.activatedMs !== containing.startMs ? { activationRecordedAt: iso(containing.activatedMs) } : {}),
    ...('deadlineMs' in containing ? { fundingDeadline: iso(containing.deadlineMs) } : {}),
  };
  if (containing.endMs !== null && containing.endMs < window.endMs) {
    return { status: 'fail', reasons: [CLOSE_REASONS[containing.closedBy] ?? `closed_in_window:${containing.closedBy}`], interval };
  }
  if (containing.deadlineUnknown) return { status: 'fail', reasons: ['funding_deadline_unknown'], interval };
  if (!(coverageToMs >= window.endMs)) {
    return { status: 'pending', reasons: ['window_not_elapsed'], interval };
  }
  return { status: 'pass', reasons: [], interval };
}

export function dueInstants(stream, window) {
  const startMs = toMs(stream.startTime);
  const periodMs = Number(stream.periodSeconds) * 1000;
  if (!Number.isFinite(startMs) || !(periodMs > 0)) return null;
  const endMs = stream.endTime ? toMs(stream.endTime) : Infinity;
  const maxK = stream.scheduledPeriods === null || stream.scheduledPeriods === undefined
    ? Infinity
    : Number(stream.scheduledPeriods);
  const lo = Math.max(1, Math.ceil((window.startMs - startMs) / periodMs));
  const hi = Math.min(maxK, Math.floor((window.endMs - startMs) / periodMs), Math.floor((endMs - startMs) / periodMs));
  const due = [];
  for (let k = lo; k <= hi; k += 1) due.push({ k, dueMs: startMs + k * periodMs });
  return due;
}

export function verdictFromEvent(event) {
  const v = event?.verdict;
  if (!v?.update_id) return null;
  const views = v.transaction_views?.views ?? [];
  return {
    updateId: v.update_id,
    recordTime: v.record_time ?? null,
    accepted: v.verdict_result === 'VERDICT_RESULT_ACCEPTED',
    submittingParties: v.submitting_parties ?? [],
    informees: [...new Set(views.flatMap((view) => view.informees ?? []))],
    appActivityParties: (event.app_activity_records?.records ?? []).map((r) => r.party).filter(Boolean),
    publicContents: event.update !== null && event.update !== undefined,
  };
}

export function verdictCorroborates(verdict, { operator, payer, receiver, assetAdmin } = {}) {
  if (!verdict?.accepted || !operator || !payer || !receiver) return false;
  const parties = new Set(verdict.informees ?? []);
  return (verdict.submittingParties ?? []).includes(operator)
    && parties.has(payer)
    && parties.has(receiver)
    && (!assetAdmin || parties.has(assetAdmin));
}

export const M4_MIN_DAYS = 30;
export const M4_TARGET_APPS = 5;
export const M4_TARGET_STREAMS = 50;

export function assetOf(instrument, assets) {
  const id = instrument?.id ?? null;
  const admin = instrument?.admin ?? null;
  if (!assets) return { id, admin, label: id === 'Amulet' ? 'CC' : id ?? 'unknown', recognized: null };
  const match = assets.find((a) => a.id === id && a.admin === admin);
  return { id, admin, label: match?.label ?? id ?? 'unknown', recognized: Boolean(match) };
}

export function networkOf(scanUrl) {
  const host = (() => {
    try {
      return new URL(scanUrl).hostname;
    } catch {
      return '';
    }
  })();
  if (!host) return 'unknown';
  if (/(^|\.)(test|dev)\.global\.canton\.network\.sync\.global$/.test(host)) return 'not_mainnet';
  if (/(^|\.)global\.canton\.network\.sync\.global$/.test(host)) return 'mainnet';
  return 'unknown';
}

export function dryRunReasons({ window, targetApps, targetStreams, testApps = new Set(), assets, lifecycle, network }) {
  const reasons = [];
  if (!window || window.endMs - window.startMs < M4_MIN_DAYS * DAY_MS) reasons.push('window_shorter_than_30_days');
  if (targetApps < M4_TARGET_APPS || targetStreams < M4_TARGET_STREAMS) reasons.push('targets_below_milestone');
  if (testApps.size) reasons.push('test_integrators');
  if (lifecycle && !assets) reasons.push('assets_not_configured');
  if (network !== undefined && network !== 'mainnet') reasons.push(network === 'unknown' ? 'network_unknown' : 'not_mainnet');
  return reasons;
}

export function settlementIdsNeedingVerdicts(lifecycle, evidence = []) {
  const withContents = new Set(evidence.filter((e) => e?.kind === 'settle_batch' && e.updateId).map((e) => e.updateId));
  const ids = new Set();
  for (const stream of lifecycle?.streams ?? []) {
    for (const ev of stream.events ?? []) {
      if (ev.type === 'settled' && ev.settlementId && !withContents.has(ev.settlementId)) ids.add(ev.settlementId);
    }
  }
  return [...ids];
}

export function evaluateScheduledSettlements(stream, legId, window, {
  graceMs = 86_400_000, coverageToMs, scanByUpdateId = new Map(), verdictByUpdateId = new Map(), operator,
} = {}) {
  const due = dueInstants(stream, window);
  const empty = { due: 0, settledOnTime: 0, late: 0, missing: 0, uncorroborated: 0, pending: 0 };
  if (due === null) return { status: 'fail', reasons: ['invalid_schedule'], ...empty };
  const settledBySequence = new Map();
  for (const ev of stream.events ?? []) {
    const k = intOf(ev.sequence);
    if (ev.type === 'settled' && k !== undefined && !settledBySequence.has(k)) settledBySequence.set(k, ev);
  }
  const seq = { onTime: [], late: [], missing: [], uncorroborated: [], undelivered: [], pending: [], recordedLate: [] };
  const paymentTimes = [];
  const receiver = (stream.legs ?? []).find((l) => l.legId === legId)?.receiver;
  const byCorroboration = { publicContents: 0, publicVerdict: 0 };
  for (const { k, dueMs } of due) {
    const settled = settledBySequence.get(k);
    if (!settled) {
      (coverageToMs >= dueMs + graceMs ? seq.missing : seq.pending).push(k);
      continue;
    }
    const row = settled.settlementId ? scanByUpdateId.get(settled.settlementId) : undefined;
    const corroborated = row?.kind === 'settle_batch'
      && (row.legs ?? []).some((l) => l.legId === legId
        && (l.streamId ?? row.streamId) === stream.streamId
        && (l.sequence ?? sequenceOf(row)) === k);
    const verdict = !corroborated && settled.settlementId ? verdictByUpdateId.get(settled.settlementId) : undefined;
    const byVerdict = !corroborated && verdictCorroborates(verdict, {
      operator, payer: stream.payer, receiver, assetAdmin: stream.instrument?.admin ?? undefined,
    });
    const delivered = settled.delivery ? settled.delivery.legs?.[legId]?.ok === true : null;
    if (corroborated) byCorroboration.publicContents += 1;
    else if (byVerdict) byCorroboration.publicVerdict += 1;
    else seq.uncorroborated.push(k);
    if (delivered === false || (byVerdict && delivered !== true)) seq.undelivered.push(k);
    const paidMs = corroborated ? toMs(row.recordTime) : byVerdict ? toMs(verdict.recordTime) : toMs(settled.settledAt ?? settled.at);
    const source = corroborated ? 'scan_settlement' : byVerdict ? 'public_verdict' : settled.settledAt ? 'recorded_settled_at' : 'recorded_at';
    (Number.isFinite(paidMs) && paidMs <= dueMs + graceMs ? seq.onTime : seq.late).push(k);
    const recordedMs = toMs(settled.at);
    if (Number.isFinite(recordedMs) && recordedMs > dueMs + graceMs) seq.recordedLate.push(k);
    paymentTimes.push({
      sequence: k,
      paidAt: Number.isFinite(paidMs) ? new Date(paidMs).toISOString() : null,
      paidAtSource: source,
      recordedAt: settled.at ?? null,
      updateId: settled.settlementId ?? null,
      corroboration: corroborated ? 'public_contents' : byVerdict ? 'public_verdict' : null,
      ledgerDelivery: delivered === null ? 'not_checked' : delivered ? 'verified' : 'not_verified',
      ...(byVerdict && verdict.appActivityParties?.length ? { appActivityParties: verdict.appActivityParties } : {}),
    });
  }
  const reasons = [
    ...(due.length ? [] : ['no_due_settlements_in_window']),
    ...seq.missing.map((k) => `missing_settlement:${k}`),
    ...seq.late.map((k) => `late_settlement:${k}`),
    ...seq.uncorroborated.map((k) => `uncorroborated_settlement:${k}`),
    ...seq.undelivered.map((k) => `delivery_not_verified:${k}`),
  ];
  const status = reasons.length ? 'fail' : seq.pending.length ? 'pending' : 'pass';
  if (status === 'pending') reasons.push('window_not_elapsed');
  return {
    status, reasons,
    due: due.length, settledOnTime: seq.onTime.length, late: seq.late.length, missing: seq.missing.length,
    uncorroborated: seq.uncorroborated.length, pending: seq.pending.length, byCorroboration,
    dueSequences: due.map((d) => d.k), lateSequences: seq.late, missingSequences: seq.missing,
    uncorroboratedSequences: seq.uncorroborated, undeliveredSequences: seq.undelivered, pendingSequences: seq.pending,
    recordedLateSequences: seq.recordedLate, paymentTimes,
  };
}

function lifecycleConflicts(stream) {
  const bySequence = new Map();
  for (const ev of stream.events ?? []) {
    const k = intOf(ev.sequence);
    if (ev.type !== 'settled' || k === undefined) continue;
    if (!bySequence.has(k)) bySequence.set(k, []);
    bySequence.get(k).push(ev);
  }
  return [...bySequence]
    .filter(([, evs]) => new Set(evs.map((e) => e.settlementId)).size > 1)
    .map(([k, evs]) => ({
      source: 'lifecycle', streamId: stream.streamId, sequence: k,
      counted: { updateId: evs[0].settlementId, recordTime: evs[0].at },
      ignored: evs.slice(1).map((e) => ({ updateId: e.settlementId, recordTime: e.at })),
    }));
}

function scanOnlyLifecycleOf(g, ctx) {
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
  if (activeMs < ctx.qualifyDays * DAY_MS) reasons.push('too_short');
  if (pairs.some(([a, b]) => b - a > gapLimit)) reasons.push('gap');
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
    mode: 'lifetime',
    qualifies: reasons.length === 0,
    reason: reasons[0] ?? null,
    reasons,
  };
}

export function buildRelationships(evaluated, opts = {}) {
  const ctx = {
    registry: opts.registry ?? new Map(),
    qualifyDays: opts.qualifyDays ?? 30,
    maxGapFactor: opts.maxGapFactor ?? 1.5,
    sinceMs: toMs(opts.since),
  };
  const groups = new Map();
  for (const e of evaluated) {
    if (!e.ref && !e.streamId) continue;
    for (const leg of e.legs ?? legsOf(e)) {
      let g = groups.get(leg.relationship);
      if (!g) {
        g = {
          relationship: leg.relationship, kind: leg.kind, streamId: leg.streamId ?? e.streamId ?? streamOf(e.ref), legId: leg.legId,
          payer: leg.sender, receiver: leg.receiver, rows: [], exclusion: new Set(),
        };
        groups.set(leg.relationship, g);
      }
      for (const r of leg.excludedReasons ?? []) g.exclusion.add(r);
      g.rows.push({
        t: toMs(e.recordTime) ?? toMs(e.settledAt),
        updateId: e.updateId,
        period: Number(leg.sequence ?? sequenceOf(e)),
        activatedMs: toMs(e.activatedAt),
        appMeta: e.appMeta, integratorMeta: e.integratorMeta,
      });
    }
  }
  const relationships = [];
  const excludedRelationships = [];
  for (const g of groups.values()) {
    if (!g.rows.some((r) => Number.isFinite(r.t))) continue;
    const rec = scanOnlyLifecycleOf(g, ctx);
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

export function collectionStatus(c, { requiredFrom, requiredTo } = {}) {
  if (!c) {
    return {
      complete: false, coveredFrom: null, coveredTo: null, lastProcessedRecordTime: null, migrationIds: [],
      pages: 0, stoppedReason: null, requiredFrom: iso(requiredFrom), requiredTo: iso(requiredTo),
      incompleteReasons: ['not_collected'],
    };
  }
  const coveredFromMs = toMs(c.coveredFrom);
  const coveredToMs = c.stoppedReason === 'passed_until' ? toMs(c.until) : toMs(c.lastProcessedRecordTime);
  const reasons = [];
  if (c.stoppedReason !== 'passed_until' && c.stoppedReason !== 'end_of_data') reasons.push(`stopped:${c.stoppedReason ?? 'unknown'}`);
  if (!Number.isFinite(coveredFromMs)) reasons.push('coverage_start_unknown');
  else if (Number.isFinite(requiredFrom) && coveredFromMs > requiredFrom) reasons.push('starts_after_required_start');
  if (!Number.isInteger(c.startMigrationId) || !Number.isInteger(c.earliestMigrationId)) reasons.push('migration_coverage_unknown');
  else if (c.startMigrationId > c.earliestMigrationId) reasons.push('earlier_migration_not_scanned');
  if (Number.isFinite(requiredTo) && !(coveredToMs >= requiredTo)) reasons.push('ends_before_required_end');
  return {
    complete: reasons.length === 0,
    coveredFrom: c.coveredFrom ?? null,
    coveredTo: iso(coveredToMs),
    lastProcessedRecordTime: c.lastProcessedRecordTime ?? null,
    migrationIds: c.migrationIds ?? [],
    pages: c.pages ?? 0,
    stoppedReason: c.stoppedReason ?? null,
    requiredFrom: iso(requiredFrom),
    requiredTo: iso(requiredTo),
    incompleteReasons: reasons,
  };
}

function kindCounts(evidence) {
  const counts = Object.fromEntries(Object.entries(EVENT_KINDS).map(([kind, payment]) => [kind, { count: 0, countsAsPayment: payment }]));
  for (const e of evidence) {
    counts[e.kind] ??= { count: 0, countsAsPayment: false };
    counts[e.kind].count += 1;
  }
  return counts;
}

const ELIGIBILITY = ['verified_featured_app', 'registered_not_featured', 'unregistered_payer'];
const passes = (check) => check.status === 'pass';

function tally(rels) {
  const a = (r) => passes(r.activeThroughoutWindow);
  const b = (r) => passes(r.scheduledSettlementsSucceeded);
  return {
    relationships: rels.length,
    qualifying: rels.filter((r) => r.qualifies).length,
    activeThroughoutWindow: rels.filter(a).length,
    scheduledSettlementsSucceeded: rels.filter(b).length,
    activeOnly: rels.filter((r) => a(r) && !b(r)).length,
    settlementsOnly: rels.filter((r) => b(r) && !a(r)).length,
  };
}

function summarizeMilestoneApps(relationships, excludedRelationships, appNames) {
  const apps = new Map();
  const get = (r) => {
    if (!apps.has(r.app)) apps.set(r.app, { app: r.app, eligibility: r.eligibility, rels: [], excluded: [] });
    return apps.get(r.app);
  };
  for (const r of relationships) get(r).rels.push(r);
  for (const r of excludedRelationships) get(r).excluded.push(r);
  return [...apps.values()]
    .map((a) => {
      const t = tally(a.rels);
      return {
        app: a.app,
        name: appNames[a.app]?.name ?? a.app,
        eligibility: a.eligibility,
        featuredApp: a.eligibility === 'verified_featured_app',
        relationships: t.relationships,
        qualifying: t.qualifying,
        activeThroughoutWindow: t.activeThroughoutWindow,
        scheduledSettlementsSucceeded: t.scheduledSettlementsSucceeded,
        excludedRelationships: countByReason(a.excluded),
        nonQualifying: a.rels.filter((r) => !r.qualifies).map((r) => ({ relationship: r.relationship, reasons: r.reasons })),
      };
    })
    .sort((x, y) => Number(y.featuredApp) - Number(x.featuredApp) || y.qualifying - x.qualifying || y.relationships - x.relationships);
}

export function buildLifecycleReport(evidence, opts = {}) {
  const qualifyDays = opts.qualifyDays ?? 30;
  const maxGapFactor = opts.maxGapFactor ?? 1.5;
  const settleGraceSeconds = opts.settleGraceSeconds ?? 86400;
  const graceMs = settleGraceSeconds * 1000;
  const targetApps = opts.targetApps ?? 5;
  const targetStreams = opts.targetStreams ?? 50;
  const registry = opts.registry ?? new Map();
  const featuredApps = opts.featuredApps ?? new Set();
  const excludeParties = opts.excludeParties ?? new Set();
  const appNames = opts.appNames ?? {};
  const window = resolveWindow({ windowStart: opts.windowStart, windowEnd: opts.windowEnd, qualifyDays });
  const lifecycle = opts.lifecycle ? parseLifecycle(opts.lifecycle) : undefined;
  const sinceMs = toMs(opts.since);
  const untilMs = toMs(opts.until);
  const requiredEndMs = window ? window.endMs + graceMs : undefined;
  const fromMs = maxOf(sinceMs, window?.startMs);
  const toBound = minOf(untilMs, requiredEndMs);

  const normalized = normalizeEvidence(evidence, { fromMs, toMs: toBound });
  const payments = evaluateEvidence(normalized.evidence.filter((e) => e.countsAsPayment), { excludeParties, registry });
  const scanOnly = buildRelationships(payments, { registry, qualifyDays, maxGapFactor, since: iso(fromMs) ?? undefined });
  const scanOnlyUnverified = {
    label: 'UNVERIFIED: lifetime heuristics inferred from public Scan settlements only; informational, not milestone evidence',
    qualifyDays, maxGapFactor,
    relationships: scanOnly.relationships,
    excludedRelationships: scanOnly.excludedRelationships,
    perApp: summarizeApps(scanOnly, { appNames, registryApps: opts.registryApps ?? new Set(Object.keys(appNames)) }),
    settlementSuccess: successOf(scanOnly.relationships),
  };

  const collection = collectionStatus(opts.collection, { requiredFrom: minOf(sinceMs, window?.startMs), requiredTo: requiredEndMs });
  const conflicts = [...normalized.conflicts];
  const relationships = [];
  const excludedRelationships = [];
  let lifecycleCoverage = null;
  if (window && lifecycle) {
    const exportCoverage = lifecycleCoverageOf(lifecycle.coverage);
    const coverageToMs = exportCoverage.coveredToMs;
    const scanByUpdateId = new Map(payments.filter((p) => p.kind === 'settle_batch').map((p) => [p.updateId, p]));
    const verdictByUpdateId = new Map((opts.verdicts ?? []).filter(Boolean).map((v) => [v.updateId, v]));
    const operator = lifecycle.operator ?? undefined;
    const tagByStream = new Map();
    for (const p of payments) {
      if (p.streamId && !tagByStream.has(p.streamId)) tagByStream.set(p.streamId, p);
    }
    for (const stream of lifecycle.streams) {
      conflicts.push(...lifecycleConflicts(stream));
      const conflictSequences = [...new Set(conflicts.filter((c) => c.streamId === stream.streamId).map((c) => c.sequence))].sort((a, b) => a - b);
      const active = evaluateActiveThroughout(scheduledIntervals(stream), window, coverageToMs);
      const tag = tagByStream.get(stream.streamId) ?? {};
      const attribution = attribute({ sender: stream.payer, integratorMeta: tag.integratorMeta, appMeta: tag.appMeta }, registry);
      const registryApp = registry.get(stream.payer);
      const eligibility = !registryApp
        ? 'unregistered_payer'
        : featuredApps.has(registryApp) ? 'verified_featured_app' : 'registered_not_featured';
      for (const leg of stream.legs) {
        const scheduled = evaluateScheduledSettlements(stream, leg.legId, window, { graceMs, coverageToMs, scanByUpdateId, verdictByUpdateId, operator });
        const asset = assetOf(stream.instrument, opts.assets);
        const assetOk = asset.recognized !== false;
        const wouldQualify = passes(active) && passes(scheduled) && assetOk;
        const rec = {
          relationship: `${stream.streamId}/${leg.legId}`, streamId: stream.streamId, legId: leg.legId,
          payer: stream.payer, receiver: leg.receiver,
          app: attribution.app, attributedBy: attribution.source, eligibility,
          asset,
          activatedAt: (stream.events ?? []).find((e) => e.type === 'activated')?.at ?? null,
          periodSeconds: Number(stream.periodSeconds) || null,
          startTime: stream.startTime ?? null, endTime: stream.endTime ?? null,
          activeThroughoutWindow: active,
          scheduledSettlementsSucceeded: scheduled,
          qualifies: wouldQualify && conflictSequences.length === 0,
          reasons: [...(assetOk ? [] : ['unrecognized_asset']), ...active.reasons, ...scheduled.reasons, ...conflictSequences.map((k) => `unresolved_settlement_conflict:${k}`)],
          ...(conflictSequences.length ? { unresolvedConflicts: { sequences: conflictSequences, qualifiesIfResolved: wouldQualify } } : {}),
        };
        const exclusion = exclusionReasons(stream.payer, leg.receiver, excludeParties);
        if (exclusion.length) {
          excludedRelationships.push({ ...rec, qualifies: false, excluded: true, exclusionReason: exclusion[0], exclusionReasons: exclusion });
        } else {
          relationships.push(rec);
        }
      }
    }
    const lifecycleStreams = new Set(lifecycle.streams.map((s) => s.streamId));
    lifecycleCoverage = {
      operator: lifecycle.operator ?? null,
      generatedAt: lifecycle.generatedAt ?? null,
      fromOffset: lifecycle.coverage.fromOffset ?? null,
      toOffset: lifecycle.coverage.toOffset ?? null,
      snapshotOffset: exportCoverage.snapshotOffset,
      snapshotReadAt: exportCoverage.snapshotReadAt,
      readThroughOffset: exportCoverage.readThroughOffset,
      stoppedReason: exportCoverage.stoppedReason,
      toRecordTime: lifecycle.coverage.toRecordTime ?? null,
      coveredTo: iso(coverageToMs),
      complete: exportCoverage.complete,
      incompleteReasons: exportCoverage.incompleteReasons,
      coversWindow: coverageToMs >= requiredEndMs,
      streams: lifecycle.streams.length,
      scanStreamsNotInLifecycle: [...new Set(payments.filter((p) => p.kind === 'settle_batch' && p.streamId && !lifecycleStreams.has(p.streamId)).map((p) => p.streamId))],
    };
  }

  const featured = relationships.filter((r) => r.eligibility === 'verified_featured_app');
  const ecosystem = relationships.filter((r) => r.eligibility !== 'verified_featured_app');
  const featuredTally = tally(featured);
  const ecosystemTally = tally(ecosystem);
  const featuredQualifying = featured.filter((r) => r.qualifies);
  const verifiedApps = [...new Set(featuredQualifying.map((r) => r.app))].sort();
  const ecosystemQualifying = ecosystem.filter((r) => r.qualifies);
  const conflicted = featured.filter((r) => r.unresolvedConflicts);

  let status;
  let reason = null;
  const incompleteReasons = [];
  if (!window) {
    status = 'unverified';
    reason = 'window_start_required';
  } else if (!lifecycle) {
    status = 'unverified';
    reason = 'lifecycle_file_required';
  } else {
    if (!collection.complete) incompleteReasons.push('scan_collection_incomplete');
    if (!lifecycleCoverage.complete) incompleteReasons.push('lifecycle_coverage_incomplete');
    if (!lifecycleCoverage.coversWindow) incompleteReasons.push('window_not_elapsed');
    if (featured.some((r) => r.activeThroughoutWindow.status === 'pending' || r.scheduledSettlementsSucceeded.status === 'pending')) {
      incompleteReasons.push('relationships_pending');
    }
    if (conflicted.length) incompleteReasons.push('unresolved_settlement_conflicts');
  }
  const final = status === undefined && incompleteReasons.length === 0;
  const appsMet = final && verifiedApps.length >= targetApps;
  const streamsMet = final && featuredQualifying.length >= targetStreams;
  if (status === undefined) status = !final ? 'incomplete' : appsMet && streamsMet ? 'passed' : 'not_met';
  const dryRun = dryRunReasons({
    window, targetApps, targetStreams, testApps: opts.testApps, assets: opts.assets, lifecycle, network: opts.network,
  });
  const evaluatedStatus = status;
  if (dryRun.length) status = 'dry_run';

  const milestone = {
    status,
    evaluatedStatus,
    dryRun: dryRun.length ? { reasons: dryRun, note: 'not M4 evidence: a dry run never reports the milestone as passed' } : null,
    network: opts.network ?? null,
    reason,
    incompleteReasons,
    window: window ? { start: window.start, end: window.end } : null,
    qualifyDays,
    settleGraceSeconds,
    verifiedFeaturedApps: { count: verifiedApps.length, target: targetApps, met: appsMet, apps: verifiedApps },
    qualifyingStreams: { count: featuredQualifying.length, target: targetStreams, met: streamsMet },
    qualifyingStreamsByAsset: featuredQualifying.reduce((acc, r) => ({ ...acc, [r.asset?.label ?? 'unknown']: (acc[r.asset?.label ?? 'unknown'] ?? 0) + 1 }), {}),
    settlementCorroboration: featured.reduce((acc, r) => ({
      publicContents: acc.publicContents + (r.scheduledSettlementsSucceeded.byCorroboration?.publicContents ?? 0),
      publicVerdict: acc.publicVerdict + (r.scheduledSettlementsSucceeded.byCorroboration?.publicVerdict ?? 0),
    }), { publicContents: 0, publicVerdict: 0 }),
    activeThroughoutWindow: { count: featuredTally.activeThroughoutWindow, activeOnly: featuredTally.activeOnly },
    scheduledSettlementsSucceeded: { count: featuredTally.scheduledSettlementsSucceeded, settlementsOnly: featuredTally.settlementsOnly },
    ecosystemAdoption: {
      ...ecosystemTally,
      byEligibility: Object.fromEntries(ELIGIBILITY.slice(1).map((e) => [e, ecosystemQualifying.filter((r) => r.eligibility === e).length])),
      apps: [...new Set(ecosystemQualifying.map((r) => r.app))].sort(),
    },
    excludedRelationships: countByReason(excludedRelationships),
    collection,
    lifecycleCoverage,
    conflicts,
    unresolvedConflicts: {
      policy: 'a relationship with an unresolved settlement conflict never qualifies; any such conflict on a featured app relationship keeps the milestone incomplete until reconciled',
      relationships: conflicted.map((r) => ({
        relationship: r.relationship, app: r.app, sequences: r.unresolvedConflicts.sequences, qualifiesIfResolved: r.unresolvedConflicts.qualifiesIfResolved,
      })),
    },
  };
  return {
    config: {
      qualifyDays, settleGraceSeconds, maxGapFactor, window: milestone.window, targetApps, targetStreams,
      assets: opts.assets ?? null,
      featuredApps: [...featuredApps].sort(),
    },
    milestone,
    perApp: summarizeMilestoneApps(relationships, excludedRelationships, appNames),
    relationships,
    excludedRelationships,
    scanOnlyUnverified,
    payments,
    evidence: normalized.evidence,
    eventKinds: kindCounts(normalized.evidence),
    evidenceFilter: { ...normalized.stats, from: iso(fromMs), to: iso(toBound) },
  };
}

export function formatLifecycleTable(lifecycle) {
  const cols = [['App', 28], ['Featured', 8], ['Qualifying', 10], ['Active (A)', 10], ['Settled (B)', 11], ['Relationships', 13]];
  const row = (cells) => cells.map((c, i) => String(c).padEnd(cols[i][1])).join(' | ');
  const lines = [row(cols.map(([h]) => h)), cols.map(([, w]) => '-'.repeat(w)).join('-+-')];
  for (const a of lifecycle.perApp) {
    lines.push(row([
      a.name.slice(0, 28), a.featuredApp ? 'yes' : 'no', a.qualifying,
      a.activeThroughoutWindow, a.scheduledSettlementsSucceeded, a.relationships,
    ]));
  }
  const m = lifecycle.milestone;
  const ex = m.excludedRelationships;
  const eco = m.ecosystemAdoption;
  const c = m.collection;
  const lc = m.lifecycleCoverage;
  const kinds = Object.entries(lifecycle.eventKinds ?? {})
    .filter(([, v]) => v.count)
    .map(([k, v]) => `${k}=${v.count}${v.countsAsPayment ? ' (payment)' : ''}`);
  const s = lifecycle.scanOnlyUnverified;
  lines.push(
    '',
    m.dryRun
      ? `Milestone status: DRY RUN, not M4 evidence (${m.dryRun.reasons.join(', ')}); evaluated as ${m.evaluatedStatus.toUpperCase()}`
      : `Milestone status: ${m.status.toUpperCase()}` +
        `${m.reason ? ` (${m.reason})` : ''}${m.incompleteReasons.length ? ` (${m.incompleteReasons.join(', ')})` : ''}`,
    `  Window: ${m.window ? `${m.window.start} → ${m.window.end}` : 'not set'}, settle grace ${m.settleGraceSeconds}s`,
    `  Verified featured apps with >=1 qualifying stream: ${m.verifiedFeaturedApps.count} / ${m.verifiedFeaturedApps.target}`,
    `  Qualifying streams (featured apps, A and B): ${m.qualifyingStreams.count} / ${m.qualifyingStreams.target}`,
    `  Qualifying by asset: ${Object.entries(m.qualifyingStreamsByAsset ?? {}).map(([a, n]) => `${a} ${n}`).join(', ') || 'none'}` +
      ` (payments verified by public contents ${m.settlementCorroboration?.publicContents ?? 0}, by approval record ${m.settlementCorroboration?.publicVerdict ?? 0})`,
    `  Active throughout window (A): ${m.activeThroughoutWindow.count} (A only ${m.activeThroughoutWindow.activeOnly})`,
    `  Scheduled settlements succeeded (B): ${m.scheduledSettlementsSucceeded.count}` +
      ` (B only ${m.scheduledSettlementsSucceeded.settlementsOnly})`,
    `  Ecosystem adoption (not counted): ${eco.qualifying} qualifying of ${eco.relationships} relationships` +
      ` (${Object.entries(eco.byEligibility).map(([k, v]) => `${k}=${v}`).join(', ')})`,
    `  Scan collection: ${c.complete ? 'complete' : `INCOMPLETE (${c.incompleteReasons.join(', ')})`}` +
      ` ${c.coveredFrom ?? '?'} → ${c.coveredTo ?? '?'}, migrations [${c.migrationIds.join(', ')}], pages ${c.pages}`,
    `  Lifecycle coverage: ${lc
      ? `${lc.complete ? 'complete' : `INCOMPLETE (${lc.incompleteReasons.join(', ')})`} to ${lc.coveredTo ?? '?'}` +
        ` (ledger end ${lc.snapshotOffset ?? '?'} read at ${lc.snapshotReadAt ?? '?'}), ${lc.streams} streams`
      : 'none'}`,
    `  Conflicts: ${m.conflicts.length}, unresolved on featured app relationships: ${m.unresolvedConflicts.relationships.length}`,
    `  Excluded relationships: ${ex.total}` +
      ` (${Object.entries(ex.byReason).map(([k, v]) => `${k}=${v}`).join(', ')})`,
    `  Scan events by kind: ${kinds.length ? kinds.join(', ') : 'none'}`,
    '',
    'Scan-only lifetime numbers (UNVERIFIED, informational):',
    `  Relationships ${s.relationships.length}, meeting lifetime heuristics ${s.relationships.filter((r) => r.qualifies).length},` +
      ` settlement success ${s.settlementSuccess.pct ?? 'n/a'}%`,
  );
  return lines.join('\n');
}

export async function detectStartMigration(fetchPage, since, maxSteps = 64) {
  let m = 0;
  for (let i = 0; i < maxSteps; i += 1) {
    const first = ((await fetchPage({ after_record_time: since, after_migration_id: m })).transactions ?? [])[0];
    if (!first) return m;
    const found = Number(first.migration_id ?? m);
    if (found <= m) return m;
    m = found;
  }
  return m;
}

export async function collectUpdates({ fetchPage, state, since, until, maxPages = 2000, onPage = () => {} }) {
  const sinceMs = toMs(since);
  const untilMs = toMs(until);
  state.evidence ??= [];
  state.scanned ??= 0;
  state.collection ??= {};
  const known = new Map();
  for (const e of state.evidence) {
    if (e.contractId && LINKABLE_KINDS.has(e.kind)) known.set(e.contractId, e);
  }
  const seen = new Set(state.evidence.map((e) => evidenceKey(classifyLegacy(e))));
  const migrations = new Set(state.collection.migrationIds ?? []);
  let pages = 0;
  let stoppedReason = 'page_cap';
  outer: while (pages < maxPages) {
    pages += 1;
    const txs = (await fetchPage(state.cursor)).transactions ?? [];
    if (!txs.length) {
      stoppedReason = 'end_of_data';
      break;
    }
    for (const tx of txs) {
      const t = toMs(tx.record_time);
      if (t > untilMs) {
        stoppedReason = 'passed_until';
        break outer;
      }
      state.scanned += 1;
      const migrationId = tx.migration_id ?? state.cursor.after_migration_id;
      if (!(t < sinceMs)) {
        for (const rec of evidenceFromTransaction(tx, known)) {
          const key = evidenceKey(rec);
          if (seen.has(key)) continue;
          seen.add(key);
          state.evidence.push(rec);
        }
      }
      migrations.add(migrationId);
      state.cursor = { after_record_time: tx.record_time, after_migration_id: migrationId };
      state.collection.lastProcessedRecordTime = tx.record_time;
    }
    state.collection.migrationIds = [...migrations].sort((a, b) => a - b);
    onPage(state);
  }
  Object.assign(state.collection, {
    pages: (state.collection.pages ?? 0) + pages,
    stoppedReason,
    until,
    migrationIds: [...migrations].sort((a, b) => a - b),
  });
  return state;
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
  const featuredApps = featuredAppsFrom(integrators);
  const testApps = new Set(Object.entries(integrators.apps ?? {}).filter(([, info]) => info?.test === true).map(([app]) => app));
  const assets = env('ASSETS_FILE') ? JSON.parse(readFileSync(env('ASSETS_FILE'), 'utf8')).assets : undefined;
  const network = env('NETWORK') || networkOf(SCAN);
  const lifecycle = LIFECYCLE_FILE ? parseLifecycle(JSON.parse(readFileSync(LIFECYCLE_FILE, 'utf8'))) : undefined;
  const window = resolveWindow({ windowStart: WINDOW_START || undefined, windowEnd: WINDOW_END || undefined, qualifyDays: QUALIFY_DAYS });

  // -------------------------------------------------------------------------
  // Scan paging
  // -------------------------------------------------------------------------

  async function page(after) {
    const body = { page_size: PAGE_SIZE, daml_value_encoding: 'compact_json' };
    if (after) body.after = after;
    const res = await fetch(`${SCAN}/api/scan/v2/updates`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const t = await res.text();
    if (!res.ok) throw new Error(`v2/updates ${res.status}: ${t.slice(0, 300)}`);
    return JSON.parse(t);
  }

  const requiredFrom = iso(minOf(toMs(SINCE), window?.startMs));
  const earliestMigrationId = await detectStartMigration(page, requiredFrom);
  const startMigrationId = env('MIGRATION_ID') ? Number(env('MIGRATION_ID')) : earliestMigrationId;

  // -------------------------------------------------------------------------
  // State (incremental mode)
  // -------------------------------------------------------------------------

  const state = STATE_FILE && existsSync(STATE_FILE)
    ? JSON.parse(readFileSync(STATE_FILE, 'utf8'))
    : {
        cursor: { after_record_time: SINCE, after_migration_id: startMigrationId },
        scanned: 0,
        evidence: [],
        collection: { coveredFrom: SINCE, startMigrationId, pages: 0, migrationIds: [] },
      };
  state.collection ??= {};
  state.collection.earliestMigrationId = earliestMigrationId;
  console.error(`starting at migration_id=${state.cursor.after_migration_id}, record_time=${state.cursor.after_record_time}` +
    ` (earliest migration with data after ${requiredFrom}: ${earliestMigrationId})`);

  const saveState = () => {
    if (STATE_FILE) writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  };
  await collectUpdates({ fetchPage: page, state, since: SINCE, until: UNTIL, maxPages: MAX_PAGES, onPage: saveState });
  saveState();

  state.verdicts ??= {};
  const verdictLookups = { requested: 0, found: 0, notFound: [], failed: [] };
  if (lifecycle) {
    for (const updateId of settlementIdsNeedingVerdicts(lifecycle, state.evidence)) {
      if (state.verdicts[updateId]) continue;
      verdictLookups.requested += 1;
      try {
        const res = await fetch(`${SCAN}/api/scan/v0/events/${encodeURIComponent(updateId)}?daml_value_encoding=compact_json`);
        if (res.status === 404) {
          verdictLookups.notFound.push(updateId);
          continue;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const verdict = verdictFromEvent(await res.json());
        if (verdict) {
          state.verdicts[updateId] = verdict;
          verdictLookups.found += 1;
        } else {
          verdictLookups.notFound.push(updateId);
        }
      } catch (err) {
        verdictLookups.failed.push({ updateId, error: err.message });
      }
    }
    saveState();
    console.error(`approval records: ${verdictLookups.found} fetched, ${Object.keys(state.verdicts).length} cached,` +
      ` ${verdictLookups.notFound.length} not found, ${verdictLookups.failed.length} failed`);
  }

  // -------------------------------------------------------------------------
  // Per-app rollup
  // -------------------------------------------------------------------------

  const lifecycleReport = buildLifecycleReport(state.evidence, {
    registry: partyToApp,
    featuredApps,
    appNames: integrators.apps ?? {},
    registryApps: new Set(Object.keys(integrators.apps ?? {})),
    excludeParties,
    lifecycle,
    qualifyDays: QUALIFY_DAYS, maxGapFactor: MAX_GAP_FACTOR, settleGraceSeconds: SETTLE_GRACE_SECONDS,
    windowStart: WINDOW_START || undefined, windowEnd: WINDOW_END || undefined,
    since: SINCE, until: UNTIL,
    targetApps: TARGET_APPS, targetStreams: TARGET_STREAMS,
    collection: state.collection,
    verdicts: Object.values(state.verdicts),
    assets, testApps, network,
  });
  const milestoneByApp = new Map(lifecycleReport.perApp.map((a) => [a.app, a]));
  const evaluated = lifecycleReport.payments;
  const included = evaluated.filter((e) => !e.excluded);
  const legAmount = (e) => keptLegs(e).reduce((s, l) => s + Number(l.amount ?? 0), 0);
  const keptReceivers = (e) => keptLegs(e).map((l) => l.receiver).filter(Boolean);
  const keptRelationships = (e) => (e.streamId ? keptLegs(e).map((l) => l.relationship) : []);
  const streamKey = (e) => e.streamId ?? streamOf(e.ref);

  const apps = new Map();
  for (const e of included) {
    const a = apps.get(e.app) ?? {
      app: e.app,
      name: integrators.apps?.[e.app]?.name ?? e.app,
      settlements: 0, totalAmount: 0,
      streams: new Set(), senders: new Set(), receivers: new Set(),
      batchRecords: new Set(), relationships: new Set(), activatedAt: [], settledAt: [],
      bySource: { registry: 0, tag: 0, namespace: 0 }, byKind: {}, tagMismatches: 0,
      firstSeen: e.recordTime, lastSeen: e.recordTime,
    };
    a.settlements += 1;
    a.totalAmount += legAmount(e);
    a.streams.add(streamKey(e));
    if (e.streamId) a.batchRecords.add(e.streamId);
    for (const relationship of keptRelationships(e)) a.relationships.add(relationship);
    if (e.activatedAt) a.activatedAt.push(e.activatedAt);
    if (e.settledAt) a.settledAt.push(e.settledAt);
    if (e.sender) a.senders.add(e.sender);
    for (const r of keptReceivers(e)) a.receivers.add(r);
    a.bySource[e.source ?? 'namespace'] += 1;
    a.byKind[e.kind] = (a.byKind[e.kind] ?? 0) + 1;
    if (e.tagMismatch) a.tagMismatches += 1;
    if (e.recordTime < a.firstSeen) a.firstSeen = e.recordTime;
    if (e.recordTime > a.lastSeen) a.lastSeen = e.recordTime;
    apps.set(e.app, a);
  }

  const perApp = [...apps.values()]
    .map((a) => {
      const trafficBytes = a.settlements * BYTES_PER_SETTLEMENT;
      const trafficUsd = (trafficBytes / 1e6) * TRAFFIC_PRICE_USD_PER_MB;
      const ms = milestoneByApp.get(a.app);
      return {
        app: a.app, name: a.name,
        featuredApp: featuredApps.has(a.app),
        settlements: a.settlements,
        settlementsByKind: a.byKind,
        totalAmountSettled: Number(a.totalAmount.toFixed(10)),
        distinctStreams: a.streams.size,
        distributionRecords: a.batchRecords.size,
        recipientRelationships: a.relationships.size,
        milestoneQualifyingRelationships: ms?.qualifying ?? 0,
        milestoneExcludedRelationships: ms?.excludedRelationships.total ?? 0,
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
  const milestone = lifecycleReport.milestone;
  const report = {
    generatedAt: new Date().toISOString(),
    scanUrl: SCAN,
    window: { since: SINCE, until: UNTIL },
    method: {
      metaKey: META_KEY, appMetaKey: APP_META_KEY, integratorMetaKey: INTEGRATOR_META_KEY, refPattern: REF_PATTERN.source,
      excludedParties: excludeParties.size, incremental: Boolean(STATE_FILE),
      lifecycleFile: LIFECYCLE_FILE || null,
      attribution: 'registry-first: payer party authoritative; cantonstreams.dev/integrator (else app) tag is a flagged hint',
      eligibility: 'per leg: relationship excluded when payer or receiver is an excluded party, or payer == receiver',
      featuredApps: 'only relationships whose payer party is registered under an INTEGRATORS app with featuredApp: true count toward the targets',
      payments: `only ${Object.keys(EVENT_KINDS).filter(countsAsPayment).join(', ')} count as payments; funding, authorization and pending events are reported per kind`,
      qualification: 'A: one active interval (lifecycle, clamped to the scheduled start, scheduled end and funding deadline) covers the whole window; B: every due settlement in the window settled by due + grace (timed by the Scan-corroborated settlement transaction, not by when it was recorded) and corroborated either by a public Scan SettleBatch for that stream, leg and sequence or, for private tokens, by a public accepted approval record submitted by the lifecycle operator that names the payer, the receiver and the asset registrar; a relationship with an unresolved settlement conflict never qualifies',
      verdictLookups,
      config: lifecycleReport.config,
    },
    networkTransactionsScanned: state.scanned,
    collection: milestone.collection,
    eventKinds: lifecycleReport.eventKinds,
    evidenceFilter: lifecycleReport.evidenceFilter,
    totals: {
      payments: included.length,
      excludedAsAffiliate: evaluated.length - included.length,
      partiallyExcludedPayments: included.filter((e) => e.excludedLegs?.length).length,
      amountSettled: Number(included.reduce((s, e) => s + legAmount(e), 0).toFixed(10)),
      distinctApps: perApp.length,
      distinctStreams: new Set(included.map(streamKey)).size,
      distributionRecords: new Set(included.filter((e) => e.streamId).map((e) => e.streamId)).size,
      recipientRelationships: new Set(included.flatMap(keptRelationships)).size,
      milestoneQualifyingStreams: milestone.qualifyingStreams.count,
      milestoneExcludedRelationships: lifecycleReport.excludedRelationships.length,
      conflicts: milestone.conflicts.length,
      tagMismatches: tagMismatches.length,
    },
    milestone,
    perApp,
    perAppMilestone: lifecycleReport.perApp,
    relationships: lifecycleReport.relationships,
    excludedRelationships: lifecycleReport.excludedRelationships,
    scanOnlyUnverified: lifecycleReport.scanOnlyUnverified,
    perAgreement,
    tagMismatches,
    evidence: STATE_FILE ? `see ${STATE_FILE}` : lifecycleReport.evidence,
  };
  console.log(JSON.stringify(report, null, 2));
  const pageOpts = { appNames: integrators.apps ?? {}, explorerUrl: env('EXPLORER_URL') || undefined };
  if (env('EVIDENCE_JSON')) {
    writeFileSync(env('EVIDENCE_JSON'), JSON.stringify(publicEvidence(report, pageOpts), null, 2));
    console.error(`public evidence json -> ${env('EVIDENCE_JSON')}`);
  }
  if (env('EVIDENCE_HTML')) {
    writeFileSync(env('EVIDENCE_HTML'), renderEvidencePage(report, pageOpts));
    console.error(`evidence page -> ${env('EVIDENCE_HTML')}`);
  }

  console.error('\nPer-app usage (payments only):');
  for (const a of perApp) {
    console.error(`  ${a.name.padEnd(28)} payments=${String(a.settlements).padStart(5)}  ` +
      `amount=${String(a.totalAmountSettled).padStart(14)}  streams=${a.distinctStreams}  ` +
      `relationships=${a.recipientRelationships}  ` +
      `receivers=${a.distinctReceivers}  traffic≈${(a.imputedTrafficBytes / 1000).toFixed(1)}KB/$${a.imputedTrafficUsd}` +
      `${a.imputedBurnCc !== undefined ? `/${a.imputedBurnCc}CC` : ''}  active ${a.firstSeen.slice(0, 10)}→${a.lastSeen.slice(0, 10)}`);
  }
  console.error(`\nM4 milestone (qualify = A active throughout ${QUALIFY_DAYS}d window AND B every due settlement on time` +
    ` within ${SETTLE_GRACE_SECONDS}s and publicly corroborated):`);
  console.error(formatLifecycleTable(lifecycleReport));
  if (tagMismatches.length) {
    console.error(`\nWARNING: ${tagMismatches.length} settlement(s) where the integrator/app tag ` +
      `disagrees with the payer party's registered owner. Attribution used the registry (payer party), ` +
      `not the tag — see report.tagMismatches.`);
  }
  if (milestone.conflicts.length) {
    console.error(`\nWARNING: ${milestone.conflicts.length} (streamId, sequence) claim(s) by more than one update id;` +
      ` affected relationships do not qualify and keep the milestone incomplete until reconciled — see report.milestone.conflicts.`);
  }
  console.error(`\nReproduce with the same env — no privileged access required.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
