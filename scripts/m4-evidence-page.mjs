#!/usr/bin/env node

import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const esc = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const day = (value) => (value ? new Date(value).toISOString().slice(0, 10) : '—');
const stamp = (value) => (value ? `${new Date(value).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '—');
const pct = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : null);

export function cadenceLabel(seconds) {
  const s = Number(seconds);
  if (!(s > 0)) return 'unknown cadence';
  const units = [[604_800, 'week'], [86_400, 'day'], [3_600, 'hour'], [60, 'minute']];
  for (const [size, name] of units) {
    if (s % size === 0) {
      const n = s / size;
      return n === 1 ? (name === 'day' ? 'Daily' : `Every ${name}`) : `Every ${n} ${name}s`;
    }
  }
  return `Every ${s} seconds`;
}

export function windowLength(days) {
  const d = Number(days);
  if (d >= 1) return `${Number(d.toFixed(2))}-day`;
  return `${Math.max(1, Math.round(d * 1440))}-minute`;
}

const STATUS_TEXT = {
  passed: 'Milestone met',
  not_met: 'Not met yet',
  incomplete: 'Window still open or data incomplete',
  unverified: 'Not verifiable yet',
  dry_run: 'Dry run — not M4 evidence',
};

const DRY_RUN_TEXT = {
  window_shorter_than_30_days: 'the observation window is shorter than 30 days',
  targets_below_milestone: 'the targets are below 5 featured apps and 50 streams',
  test_integrators: 'the integrator list contains test apps',
  assets_not_configured: 'the supported assets and their issuers are not configured',
  not_mainnet: 'the data is not from MainNet',
  network_unknown: 'the network could not be confirmed as MainNet',
};

export const EXCLUSION_CATEGORIES = {
  internal_or_affiliate: 'Internal tests and affiliates',
  not_a_verified_featured_app: 'Not a verified featured app',
  unsupported_asset: 'Asset or issuer not recognised',
  insufficient_duration: 'Not active for the whole window',
  missed_or_late_payments: 'Missed or late payments',
  incomplete_evidence: 'Incomplete evidence',
  in_progress: 'Still in progress',
};

function categoryOf(rel) {
  if (rel.excluded) return 'internal_or_affiliate';
  if (rel.eligibility !== 'verified_featured_app') return 'not_a_verified_featured_app';
  const reasons = rel.reasons ?? [];
  if (reasons.includes('unrecognized_asset')) return 'unsupported_asset';
  const active = rel.activeThroughoutWindow?.status;
  const scheduled = rel.scheduledSettlementsSucceeded?.status;
  if (active === 'fail') return 'insufficient_duration';
  if (reasons.some((r) => /^(missing|late)_settlement:/.test(r))) return 'missed_or_late_payments';
  if (reasons.some((r) => /^(uncorroborated_settlement|delivery_not_verified|unresolved_settlement_conflict):/.test(r))) return 'incomplete_evidence';
  if (active === 'pending' || scheduled === 'pending') return 'in_progress';
  return 'incomplete_evidence';
}

function payments(rel, publish, explorerUrl) {
  const s = rel.scheduledSettlementsSucceeded ?? {};
  const late = new Set(s.lateSequences ?? []);
  const rows = (s.paymentTimes ?? []).map((p) => ({
    period: p.sequence,
    paidAt: p.paidAt ?? null,
    result: late.has(p.sequence) ? 'paid_late' : 'paid_on_time',
    verifiedBy: p.corroboration === 'public_contents' ? 'public_contents'
      : p.corroboration === 'public_verdict' ? 'public_approval_record' : 'not_found_publicly',
    ledgerDelivery: p.ledgerDelivery ?? 'not_checked',
    transaction: publish ? p.updateId ?? null : null,
    link: publish && p.updateId ? `${explorerUrl}${encodeURIComponent(p.updateId)}` : null,
  }));
  for (const k of s.missingSequences ?? []) rows.push({ period: k, paidAt: null, result: 'missed', verifiedBy: null, ledgerDelivery: null, transaction: null, link: null });
  for (const k of s.pendingSequences ?? []) rows.push({ period: k, paidAt: null, result: 'due_within_grace', verifiedBy: null, ledgerDelivery: null, transaction: null, link: null });
  return rows.sort((a, b) => a.period - b.period);
}

export function publicEvidence(report, { appNames = {}, explorerUrl = 'https://ccview.io/updates/' } = {}) {
  const m = report.milestone ?? {};
  const appName = (app) => (app && appNames[app] ? appNames[app].name ?? app : 'Unregistered payer');
  const consented = (app) => Boolean(app && appNames[app]?.publicEvidence === true);
  const all = [...(report.relationships ?? []), ...(report.excludedRelationships ?? [])];
  const qualifying = all.filter((r) => r.qualifies && !r.excluded && r.eligibility === 'verified_featured_app');
  const featured = (report.relationships ?? []).filter((r) => r.eligibility === 'verified_featured_app');
  const due = featured.reduce((n, r) => n + (r.scheduledSettlementsSucceeded?.due ?? 0), 0);
  const onTime = featured.reduce((n, r) => n + (r.scheduledSettlementsSucceeded?.settledOnTime ?? 0), 0);

  const assetRows = new Map();
  const appRows = new Map();
  for (const r of featured) {
    const label = r.asset?.label ?? 'unknown';
    const a = assetRows.get(label) ?? { asset: label, issuerVerified: r.asset?.recognized ?? null, streams: 0, qualifyingStreams: 0, paymentsDue: 0, paymentsOnTime: 0 };
    a.streams += 1;
    if (r.qualifies) a.qualifyingStreams += 1;
    a.paymentsDue += r.scheduledSettlementsSucceeded?.due ?? 0;
    a.paymentsOnTime += r.scheduledSettlementsSucceeded?.settledOnTime ?? 0;
    if (r.asset?.recognized === false) a.issuerVerified = false;
    assetRows.set(label, a);
    const name = appName(r.app);
    const p = appRows.get(name) ?? { app: name, streams: 0, qualifyingStreams: 0, paymentsDue: 0, paymentsOnTime: 0, qualifyingByAsset: {} };
    p.streams += 1;
    p.paymentsDue += r.scheduledSettlementsSucceeded?.due ?? 0;
    p.paymentsOnTime += r.scheduledSettlementsSucceeded?.settledOnTime ?? 0;
    if (r.qualifies) {
      p.qualifyingStreams += 1;
      p.qualifyingByAsset[label] = (p.qualifyingByAsset[label] ?? 0) + 1;
    }
    appRows.set(name, p);
  }

  let withheld = 0;
  const streams = qualifying
    .map((r) => {
      const publish = consented(r.app);
      if (!publish) withheld += 1;
      return {
        stream: r.streamId,
        leg: r.legId,
        app: appName(r.app),
        asset: r.asset?.label ?? 'unknown',
        issuerVerified: r.asset?.recognized ?? null,
        activatedAt: r.activatedAt ?? null,
        schedule: { every: cadenceLabel(r.periodSeconds), periodSeconds: r.periodSeconds ?? null, start: r.startTime ?? null, end: r.endTime ?? null },
        activeThroughoutWindow: r.activeThroughoutWindow?.status === 'pass',
        transactionReferences: publish ? 'public' : 'withheld',
        payments: payments(r, publish, explorerUrl),
      };
    })
    .sort((a, b) => a.app.localeCompare(b.app) || String(a.stream).localeCompare(String(b.stream)));

  const excluded = all
    .filter((r) => !qualifying.includes(r))
    .map((r) => ({
      stream: r.streamId,
      leg: r.legId,
      app: appName(r.app),
      asset: r.asset?.label ?? 'unknown',
      category: categoryOf(r),
      reasons: r.excluded ? r.exclusionReasons ?? [] : r.reasons ?? [],
    }))
    .sort((a, b) => a.category.localeCompare(b.category) || a.app.localeCompare(b.app));
  const excludedByCategory = Object.fromEntries(Object.keys(EXCLUSION_CATEGORIES)
    .map((c) => [c, excluded.filter((e) => e.category === c).length]).filter(([, n]) => n));

  return {
    kind: 'canton-payment-streams-m4-evidence',
    version: 1,
    generatedAt: report.generatedAt ?? null,
    network: m.network ?? null,
    status: m.status ?? null,
    evaluatedStatus: m.evaluatedStatus ?? m.status ?? null,
    dryRun: m.dryRun?.reasons ?? null,
    openItems: m.incompleteReasons ?? [],
    window: m.window ?? null,
    qualifyDays: m.qualifyDays ?? 30,
    summary: {
      featuredApps: { count: m.verifiedFeaturedApps?.count ?? 0, target: m.verifiedFeaturedApps?.target ?? 5 },
      qualifyingStreams: { count: m.qualifyingStreams?.count ?? 0, target: m.qualifyingStreams?.target ?? 50 },
      scheduledPayments: { due, onTime, successPct: pct(onTime, due) },
      verifiedBy: {
        publicContents: m.settlementCorroboration?.publicContents ?? 0,
        publicApprovalRecord: m.settlementCorroboration?.publicVerdict ?? 0,
      },
    },
    assets: [...assetRows.values()].sort((a, b) => a.asset.localeCompare(b.asset)),
    apps: [...appRows.values()].sort((a, b) => b.qualifyingStreams - a.qualifyingStreams || a.app.localeCompare(b.app)),
    streams,
    transactionReferencesWithheld: withheld,
    excluded,
    excludedByCategory,
    methodology: {
      attribution: 'Each stream is attributed to a featured app by its payer party in the verified integrator registry. App activity records on Scan show a transaction went through Canton Payment Streams; they do not identify the featured app.',
      lifecycle: 'Stream identity, asset, activation, schedule and the update id of every payment come from the Canton Payment Streams operator ledger.',
      delivery: 'For every payment the operator ledger confirms the settlement paid the recipient the scheduled amount of the configured asset, issued by the configured registrar.',
      publicContents: 'CC: Scan shows the payment itself, including the stream tag and amount.',
      publicApprovalRecord: 'Private tokens such as USDCx: Scan shows that the network accepted the transaction, when, that the Canton Payment Streams operator submitted it, and that the payer, the recipient and the asset registrar took part. Amounts stay private.',
      privacy: 'Party ids and amounts are left out. Transaction references are published only for apps that agreed; the rest are available to reviewers on request.',
    },
  };
}

function paymentRow(p) {
  const label = { paid_on_time: 'Paid on time', paid_late: 'Paid late', missed: 'Missed', due_within_grace: 'Due, within grace period' }[p.result];
  const verified = { public_contents: 'Public contents', public_approval_record: 'Public approval record', not_found_publicly: 'Not found publicly' }[p.verifiedBy] ?? '';
  const ledger = p.ledgerDelivery === 'verified' ? 'Delivered' : p.ledgerDelivery === 'not_verified' ? 'Not confirmed' : p.ledgerDelivery === 'not_checked' ? 'Not checked' : '';
  const ref = p.link
    ? `<a href="${esc(p.link)}" rel="noopener">View transaction</a>`
    : p.result === 'paid_on_time' || p.result === 'paid_late' ? '<span class="muted">Reference withheld</span>' : '';
  return `<tr class="${esc(p.result)}"><td class="num">${esc(p.period)}</td><td>${esc(stamp(p.paidAt))}</td>`
    + `<td><span class="dot"></span>${esc(label)}</td><td>${esc(verified)}</td><td>${esc(ledger)}</td><td>${ref}</td></tr>`;
}

function streamCard(s) {
  const onTime = s.payments.filter((p) => p.result === 'paid_on_time').length;
  return `<details class="stream">
<summary>
<span class="who">${esc(s.app)}</span>
<span class="chip">${esc(s.asset)}</span>
<span class="meta">${esc(s.schedule.every)}</span>
<span class="meta mono">${esc(String(s.stream ?? '').slice(0, 8))} · ${esc(s.leg)}</span>
<span class="meta right">${esc(onTime)} / ${esc(s.payments.length)} on time</span>
</summary>
<dl>
<div><dt>Stream id</dt><dd class="mono">${esc(s.stream)} · ${esc(s.leg)}</dd></div>
<div><dt>Asset</dt><dd>${esc(s.asset)} ${s.issuerVerified === true ? '· issuer verified' : s.issuerVerified === false ? '· issuer not recognised' : ''}</dd></div>
<div><dt>Activated</dt><dd>${esc(stamp(s.activatedAt))}</dd></div>
<div><dt>Schedule</dt><dd>${esc(s.schedule.every)}, ${esc(day(s.schedule.start))} → ${esc(s.schedule.end ? day(s.schedule.end) : 'open-ended')}</dd></div>
</dl>
<div class="scroll"><table><thead><tr><th class="num">Payment</th><th>Paid</th><th>Result</th><th>Public evidence</th><th>Ledger delivery</th><th>Transaction</th></tr></thead>
<tbody>${s.payments.map(paymentRow).join('') || '<tr><td colspan="6">No payments due in the window.</td></tr>'}</tbody></table></div>
</details>`;
}

export function renderEvidencePage(report, opts = {}) {
  const data = publicEvidence(report, opts);
  const title = opts.title ?? 'Canton Payment Streams — MainNet adoption evidence';
  const sum = data.summary;
  const statusClass = data.status === 'passed' ? 'good' : data.status === 'dry_run' ? 'warn' : 'muted';
  const json = JSON.stringify(data, null, 2);
  const download = `data:application/json;base64,${Buffer.from(json, 'utf8').toString('base64')}`;
  const assetCols = [...new Set(data.apps.flatMap((a) => Object.keys(a.qualifyingByAsset)).concat(data.assets.map((a) => a.asset)))].sort();

  const assetRows = data.assets.map((a) => `<tr><td>${esc(a.asset)}</td><td>${a.issuerVerified === true ? 'Verified' : a.issuerVerified === false ? 'Not recognised' : 'Not configured'}</td>`
    + `<td class="num strong">${esc(a.qualifyingStreams)}</td><td class="num">${esc(a.streams)}</td><td class="num">${esc(a.paymentsOnTime)} / ${esc(a.paymentsDue)}</td></tr>`).join('');
  const appRows = data.apps.map((a) => `<tr><td>${esc(a.app)}</td>${assetCols.map((c) => `<td class="num">${esc(a.qualifyingByAsset[c] ?? 0)}</td>`).join('')}`
    + `<td class="num strong">${esc(a.qualifyingStreams)}</td><td class="num">${esc(a.paymentsOnTime)} / ${esc(a.paymentsDue)}</td></tr>`).join('');
  const excludedSummary = Object.entries(data.excludedByCategory)
    .map(([c, n]) => `<span class="chip">${esc(EXCLUSION_CATEGORIES[c] ?? c)} ${esc(n)}</span>`).join(' ');
  const excludedRows = data.excluded.map((e) => `<tr><td>${esc(EXCLUSION_CATEGORIES[e.category] ?? e.category)}</td><td>${esc(e.app)}</td><td>${esc(e.asset)}</td>`
    + `<td class="mono">${esc(String(e.stream ?? '').slice(0, 8))} · ${esc(e.leg)}</td><td class="small">${esc(e.reasons.join(', '))}</td></tr>`).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
:root{--bg:#f6f7f6;--surface:#ffffff;--ink:#16201d;--ink-2:#4b5753;--ink-3:#7b8783;--line:#dfe4e1;--accent:#0f6b5c;--accent-soft:#e2f0ec;--good:#1f7a4d;--good-soft:#e3f3ea;--warn:#9a5b00;--warn-soft:#fbf0dc;--bad:#a1352b;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--sans:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
@media (prefers-color-scheme:dark){:root{--bg:#0f1413;--surface:#161d1b;--ink:#e6ece9;--ink-2:#a9b5b0;--ink-3:#7a8782;--line:#26302d;--accent:#5cc4ad;--accent-soft:#16302a;--good:#63c98f;--good-soft:#15291e;--warn:#e0a54a;--warn-soft:#2c2213;--bad:#e2796e}}
:root[data-theme="light"]{--bg:#f6f7f6;--surface:#ffffff;--ink:#16201d;--ink-2:#4b5753;--ink-3:#7b8783;--line:#dfe4e1;--accent:#0f6b5c;--accent-soft:#e2f0ec;--good:#1f7a4d;--good-soft:#e3f3ea;--warn:#9a5b00;--warn-soft:#fbf0dc;--bad:#a1352b}
:root[data-theme="dark"]{--bg:#0f1413;--surface:#161d1b;--ink:#e6ece9;--ink-2:#a9b5b0;--ink-3:#7a8782;--line:#26302d;--accent:#5cc4ad;--accent-soft:#16302a;--good:#63c98f;--good-soft:#15291e;--warn:#e0a54a;--warn-soft:#2c2213;--bad:#e2796e}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 var(--sans)}
main{max-width:1060px;margin:0 auto;padding:40px 24px 64px;display:grid;grid-template-columns:minmax(0,1fr);gap:30px}
main>*{min-width:0}
h1{font-size:26px;line-height:1.2;margin:0;text-wrap:balance}
h2{font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:var(--ink-3);margin:0 0 10px;font-weight:600}
p{margin:0;max-width:72ch;color:var(--ink-2)}
header{display:grid;gap:10px}
.row{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
.sub{color:var(--ink-3);font-size:13.5px}
.small{font-size:12.5px;color:var(--ink-3)}
.muted{color:var(--ink-3)}
.banner{background:var(--warn-soft);color:var(--warn);border:1px solid var(--warn);border-radius:10px;padding:14px 16px;font-weight:600}
.banner p{color:inherit;font-weight:400;margin-top:4px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px}
.tile{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:16px 18px;display:grid;gap:4px}
.tile .k{font-size:12px;color:var(--ink-3);letter-spacing:.04em;text-transform:uppercase}
.tile .v{font-size:28px;font-weight:600;font-variant-numeric:tabular-nums}
.tile .v small{font-size:15px;color:var(--ink-3);font-weight:500}
.tile .v.date{font-size:17px}
.badge{display:inline-block;font-size:12px;font-weight:600;padding:3px 9px;border-radius:999px;background:var(--accent-soft);color:var(--accent)}
.badge.good{background:var(--good-soft);color:var(--good)}
.badge.warn{background:var(--warn-soft);color:var(--warn)}
.badge.muted{background:transparent;border:1px solid var(--line);color:var(--ink-3)}
.chip{display:inline-block;font-size:12px;font-weight:600;padding:2px 8px;border-radius:6px;border:1px solid var(--line);color:var(--ink-2)}
.button{display:inline-block;font-size:13px;font-weight:600;padding:6px 12px;border-radius:8px;border:1px solid var(--accent);color:var(--accent);text-decoration:none}
.panel{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:18px}
.stack{display:grid;gap:10px}
.scroll{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:13.5px}
th{text-align:left;font-weight:600;color:var(--ink-3);font-size:12px;letter-spacing:.03em;padding:8px 10px;border-bottom:1px solid var(--line)}
td{padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top}
tr:last-child td{border-bottom:none}
.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.strong{font-weight:600}
.mono{font-family:var(--mono);font-size:12.5px;overflow-wrap:anywhere}
a{color:var(--accent)}
a:focus-visible,summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.streams{display:grid;gap:8px}
details.stream{background:var(--surface);border:1px solid var(--line);border-radius:10px}
summary{cursor:pointer;list-style:none;display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:12px 16px}
summary::-webkit-details-marker{display:none}
summary .who{font-weight:600}
summary .meta{color:var(--ink-3);font-size:13px}
summary .right{margin-left:auto;font-variant-numeric:tabular-nums}
details dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px 18px;margin:0;padding:4px 16px 12px}
dt{font-size:12px;color:var(--ink-3)}
dd{margin:0}
details .scroll{padding:0 6px 8px}
.dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:7px;background:var(--good);vertical-align:middle}
tr.paid_late .dot,tr.due_within_grace .dot{background:var(--warn)}
tr.missed .dot{background:var(--bad)}
dl.method{display:grid;gap:12px;margin:0}
dl.method dt{font-size:13px;font-weight:600;color:var(--ink)}
dl.method dd{color:var(--ink-2);max-width:78ch}
</style>
</head>
<body>
<main>
<header>
<div class="row"><span class="badge ${statusClass}">${esc(STATUS_TEXT[data.status] ?? data.status ?? 'Unknown')}</span><a class="button" href="${download}" download="m4-evidence.json">Download evidence (JSON)</a></div>
<h1>${esc(title)}</h1>
<p class="sub">Generated ${esc(stamp(data.generatedAt))}${data.network ? ` · network ${esc(data.network)}` : ''}${data.openItems.length ? ` · open items: ${esc(data.openItems.join(', '))}` : ''}</p>
</header>
${data.dryRun ? `<div class="banner" role="note">Dry run — this is not M4 evidence and cannot show the milestone as met.<p>Because ${esc(data.dryRun.map((r) => DRY_RUN_TEXT[r] ?? r).join('; '))}. Evaluated as: ${esc(STATUS_TEXT[data.evaluatedStatus] ?? data.evaluatedStatus)}.</p></div>` : ''}

<section aria-labelledby="overall">
<h2 id="overall">Overall adoption</h2>
<div class="tiles">
<div class="tile"><span class="k">Verified featured apps</span><span class="v">${esc(sum.featuredApps.count)} <small>/ ${esc(sum.featuredApps.target)}</small></span></div>
<div class="tile"><span class="k">Qualifying streams</span><span class="v">${esc(sum.qualifyingStreams.count)} <small>/ ${esc(sum.qualifyingStreams.target)}</small></span></div>
<div class="tile"><span class="k">Observation window</span><span class="v date">${esc(day(data.window?.start))} → ${esc(day(data.window?.end))}</span><span class="small">${esc(windowLength(data.qualifyDays))} window</span></div>
<div class="tile"><span class="k">Settlement success</span><span class="v">${sum.scheduledPayments.successPct === null ? '—' : `${esc(sum.scheduledPayments.successPct)}%`}</span><span class="small">${esc(sum.scheduledPayments.onTime)} of ${esc(sum.scheduledPayments.due)} scheduled payments on time</span></div>
</div>
</section>

<section aria-labelledby="assets">
<h2 id="assets">By asset</h2>
<div class="panel scroll"><table>
<thead><tr><th>Asset</th><th>Issuer</th><th class="num">Qualifying streams</th><th class="num">All streams</th><th class="num">Payments on time</th></tr></thead>
<tbody>${assetRows || '<tr><td colspan="5">No featured app streams yet.</td></tr>'}</tbody>
</table></div>
</section>

<section aria-labelledby="apps">
<h2 id="apps">By featured app</h2>
<div class="panel scroll"><table>
<thead><tr><th>Featured app</th>${assetCols.map((c) => `<th class="num">${esc(c)}</th>`).join('')}<th class="num">Qualifying streams</th><th class="num">Payments on time</th></tr></thead>
<tbody>${appRows || `<tr><td colspan="${assetCols.length + 3}">No streams from verified featured apps yet.</td></tr>`}</tbody>
</table></div>
</section>

<section aria-labelledby="streams">
<h2 id="streams">Qualifying streams</h2>
${data.transactionReferencesWithheld ? `<p class="small" style="margin-bottom:8px">Transaction references for ${esc(data.transactionReferencesWithheld)} stream(s) are withheld because their app has not agreed to publish them; reviewers can get them on request.</p>` : ''}
<div class="streams">${data.streams.map(streamCard).join('\n') || '<p>No qualifying streams yet.</p>'}</div>
</section>

<section aria-labelledby="method">
<h2 id="method">How this is verified</h2>
<div class="panel"><dl class="method">
<div><dt>Attribution</dt><dd>${esc(data.methodology.attribution)}</dd></div>
<div><dt>Stream lifecycle</dt><dd>${esc(data.methodology.lifecycle)}</dd></div>
<div><dt>Ledger delivery</dt><dd>${esc(data.methodology.delivery)}</dd></div>
<div><dt>Public contents</dt><dd>${esc(data.methodology.publicContents)}</dd></div>
<div><dt>Public approval record</dt><dd>${esc(data.methodology.publicApprovalRecord)}</dd></div>
<div><dt>Privacy</dt><dd>${esc(data.methodology.privacy)}</dd></div>
<div><dt>Counts</dt><dd>A stream qualifies when it belongs to a verified featured app, uses a supported asset from its configured issuer, stays active for the whole ${esc(windowLength(data.qualifyDays))} window, and every payment due in the window is paid on time, delivered on the ledger and found publicly. Payments verified by public contents: ${esc(sum.verifiedBy.publicContents)}; by public approval record: ${esc(sum.verifiedBy.publicApprovalRecord)}.</dd></div>
</dl></div>
</section>

<section aria-labelledby="excluded">
<h2 id="excluded">Excluded streams</h2>
<div class="stack">
${excludedSummary ? `<div class="row">${excludedSummary}</div>` : ''}
<div class="panel scroll"><table>
<thead><tr><th>Why excluded</th><th>App</th><th>Asset</th><th>Stream</th><th>Details</th></tr></thead>
<tbody>${excludedRows || '<tr><td colspan="5">None.</td></tr>'}</tbody>
</table></div>
</div>
</section>
</main>
</body>
</html>
`;
}

async function main() {
  const [reportPath, integratorsPath] = process.argv.slice(2);
  if (!reportPath) {
    console.error('usage: node scripts/m4-evidence-page.mjs <report.json> [integrators.json] > evidence.html');
    process.exit(2);
  }
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  const appNames = integratorsPath ? JSON.parse(readFileSync(integratorsPath, 'utf8')).apps ?? {} : {};
  const opts = { appNames, explorerUrl: process.env.EXPLORER_URL || undefined };
  if (process.env.EVIDENCE_JSON) writeFileSync(process.env.EVIDENCE_JSON, JSON.stringify(publicEvidence(report, opts), null, 2));
  const html = renderEvidencePage(report, opts);
  if (process.env.OUT) writeFileSync(process.env.OUT, html);
  else process.stdout.write(html);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
