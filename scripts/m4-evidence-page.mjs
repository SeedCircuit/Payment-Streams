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
};

function paymentRows(rel, explorerUrl) {
  const s = rel.scheduledSettlementsSucceeded ?? {};
  const late = new Set(s.lateSequences ?? []);
  const rows = (s.paymentTimes ?? []).map((p) => ({ ...p, state: late.has(p.sequence) ? 'late' : 'ok' }));
  for (const k of s.missingSequences ?? []) rows.push({ sequence: k, state: 'missing' });
  for (const k of s.pendingSequences ?? []) rows.push({ sequence: k, state: 'pending' });
  rows.sort((a, b) => a.sequence - b.sequence);
  return rows.map((p) => {
    const verified = p.corroboration === 'public_contents'
      ? 'Public contents'
      : p.corroboration === 'public_verdict'
        ? 'Public approval record'
        : p.state === 'ok' || p.state === 'late' ? 'Not found publicly' : '';
    const label = { ok: 'Paid on time', late: 'Paid late', missing: 'Missed', pending: 'Due, within grace period' }[p.state];
    const link = p.updateId
      ? `<a href="${esc(explorerUrl)}${esc(encodeURIComponent(p.updateId))}" rel="noopener">View transaction</a>`
      : '';
    return `<tr class="${p.state}"><td class="num">${esc(p.sequence)}</td><td>${esc(stamp(p.paidAt))}</td>`
      + `<td><span class="dot"></span>${esc(label)}</td><td>${esc(verified)}</td><td>${link}</td></tr>`;
  }).join('');
}

function streamCard(rel, appName, explorerUrl) {
  const s = rel.scheduledSettlementsSucceeded ?? {};
  const asset = rel.asset?.label ?? 'unknown';
  const active = rel.activeThroughoutWindow?.status;
  return `<details class="stream${rel.qualifies ? ' qualifies' : ''}">
<summary>
<span class="badge ${rel.qualifies ? 'good' : 'muted'}">${rel.qualifies ? 'Qualifies' : 'Does not qualify'}</span>
<span class="who">${esc(appName)}</span>
<span class="chip">${esc(asset)}</span>
<span class="meta">${esc(cadenceLabel(rel.periodSeconds))}</span>
<span class="meta mono">${esc(String(rel.streamId ?? '').slice(0, 8))} · ${esc(rel.legId)}</span>
<span class="meta right">${esc(s.settledOnTime ?? 0)} / ${esc(s.due ?? 0)} on time</span>
</summary>
<dl>
<div><dt>Stream id</dt><dd class="mono">${esc(rel.streamId)} · ${esc(rel.legId)}</dd></div>
<div><dt>Scheduled</dt><dd>${esc(day(rel.startTime))} → ${esc(rel.endTime ? day(rel.endTime) : 'open-ended')}</dd></div>
<div><dt>Active for the whole window</dt><dd>${esc(active === 'pass' ? 'Yes' : active === 'pending' ? 'Not decided yet' : 'No')}</dd></div>
<div><dt>Payment amount</dt><dd>${asset === 'CC' ? 'Public on the explorer' : 'Private'}</dd></div>
</dl>
${rel.reasons?.length ? `<p class="reasons">Why not: ${esc(rel.reasons.join(', '))}</p>` : ''}
<div class="scroll"><table><thead><tr><th class="num">Payment</th><th>Paid</th><th>Result</th><th>Verified by</th><th></th></tr></thead>
<tbody>${paymentRows(rel, explorerUrl) || '<tr><td colspan="5">No payments due in the window.</td></tr>'}</tbody></table></div>
</details>`;
}

export function renderEvidencePage(report, { appNames = {}, explorerUrl = 'https://ccview.io/updates/', title = 'Canton Payment Streams — MainNet adoption evidence' } = {}) {
  const m = report.milestone ?? {};
  const name = (app) => appNames[app]?.name ?? app ?? 'Unattributed';
  const featured = (report.relationships ?? []).filter((r) => r.eligibility === 'verified_featured_app');
  const ordered = [...featured].sort((a, b) => Number(b.qualifies) - Number(a.qualifies)
    || name(a.app).localeCompare(name(b.app)) || String(a.relationship).localeCompare(String(b.relationship)));
  const assets = [...new Set(featured.map((r) => r.asset?.label ?? 'unknown'))].sort();
  const byApp = new Map();
  for (const r of featured) {
    const row = byApp.get(r.app) ?? { total: 0, qualifying: 0, byAsset: {} };
    row.total += 1;
    if (r.qualifies) {
      row.qualifying += 1;
      const label = r.asset?.label ?? 'unknown';
      row.byAsset[label] = (row.byAsset[label] ?? 0) + 1;
    }
    byApp.set(r.app, row);
  }
  const due = featured.reduce((n, r) => n + (r.scheduledSettlementsSucceeded?.due ?? 0), 0);
  const onTime = featured.reduce((n, r) => n + (r.scheduledSettlementsSucceeded?.settledOnTime ?? 0), 0);
  const apps = m.verifiedFeaturedApps ?? { count: 0, target: 5 };
  const streams = m.qualifyingStreams ?? { count: 0, target: 50 };
  const byAsset = m.qualifyingStreamsByAsset ?? {};
  const corroboration = m.settlementCorroboration ?? { publicContents: 0, publicVerdict: 0 };
  const statusClass = m.status === 'passed' ? 'good' : m.status === 'not_met' ? 'warn' : 'muted';
  const appRows = [...byApp].sort((a, b) => b[1].qualifying - a[1].qualifying || name(a[0]).localeCompare(name(b[0])))
    .map(([app, row]) => `<tr><td>${esc(name(app))}</td>${assets.map((a) => `<td class="num">${esc(row.byAsset[a] ?? 0)}</td>`).join('')}`
      + `<td class="num strong">${esc(row.qualifying)}</td><td class="num">${esc(row.total)}</td></tr>`).join('');
  const ecosystem = m.ecosystemAdoption?.qualifying ?? 0;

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
main{max-width:1040px;margin:0 auto;padding:40px 24px 64px;display:grid;gap:28px}
h1{font-size:26px;line-height:1.2;margin:0;text-wrap:balance}
h2{font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:var(--ink-3);margin:0 0 10px;font-weight:600}
p{margin:0;max-width:68ch;color:var(--ink-2)}
header{display:grid;gap:10px}
.sub{color:var(--ink-3);font-size:13.5px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px}
.tile{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:16px 18px;display:grid;gap:4px}
.tile .k{font-size:12px;color:var(--ink-3);letter-spacing:.04em;text-transform:uppercase}
.tile .v{font-size:28px;font-weight:600;font-variant-numeric:tabular-nums}
.tile .v small{font-size:15px;color:var(--ink-3);font-weight:500}
.badge{display:inline-block;font-size:12px;font-weight:600;padding:3px 9px;border-radius:999px;background:var(--accent-soft);color:var(--accent)}
.badge.good{background:var(--good-soft);color:var(--good)}
.badge.warn{background:var(--warn-soft);color:var(--warn)}
.badge.muted{background:transparent;border:1px solid var(--line);color:var(--ink-3)}
.chip{font-size:12px;font-weight:600;padding:2px 8px;border-radius:6px;border:1px solid var(--line);color:var(--ink-2)}
.panel{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:18px}
.scroll{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:13.5px}
th{text-align:left;font-weight:600;color:var(--ink-3);font-size:12px;letter-spacing:.03em;padding:8px 10px;border-bottom:1px solid var(--line)}
td{padding:8px 10px;border-bottom:1px solid var(--line)}
tr:last-child td{border-bottom:none}
.num{text-align:right;font-variant-numeric:tabular-nums}
.strong{font-weight:600}
.mono{font-family:var(--mono);font-size:12.5px}
a{color:var(--accent)}
a:focus-visible,summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.streams{display:grid;gap:8px}
details.stream{background:var(--surface);border:1px solid var(--line);border-radius:10px}
details.stream.qualifies{border-left:3px solid var(--good)}
summary{cursor:pointer;list-style:none;display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:12px 16px}
summary::-webkit-details-marker{display:none}
summary .who{font-weight:600}
summary .meta{color:var(--ink-3);font-size:13px}
summary .right{margin-left:auto;font-variant-numeric:tabular-nums}
details dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px 18px;margin:0;padding:4px 16px 12px}
dt{font-size:12px;color:var(--ink-3)}
dd{margin:0}
.reasons{padding:0 16px 10px;font-size:13px;color:var(--warn)}
details .scroll{padding:0 6px 8px}
.dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:7px;background:var(--good);vertical-align:middle}
tr.late .dot,tr.pending .dot{background:var(--warn)}
tr.missing .dot{background:var(--bad)}
.legend{display:grid;gap:8px}
.legend p{font-size:14px}
</style>
</head>
<body>
<main>
<header>
<div><span class="badge ${statusClass}">${esc(STATUS_TEXT[m.status] ?? m.status ?? 'Unknown')}</span></div>
<h1>${esc(title)}</h1>
<p class="sub">Observation window ${esc(day(m.window?.start))} → ${esc(day(m.window?.end))} · generated ${esc(stamp(report.generatedAt))}${m.incompleteReasons?.length ? ` · open items: ${esc(m.incompleteReasons.join(', '))}` : ''}</p>
</header>

<section class="tiles" aria-label="Summary">
<div class="tile"><span class="k">Verified featured apps</span><span class="v">${esc(apps.count)} <small>/ ${esc(apps.target)}</small></span></div>
<div class="tile"><span class="k">Qualifying streams</span><span class="v">${esc(streams.count)} <small>/ ${esc(streams.target)}</small></span></div>
<div class="tile"><span class="k">Scheduled payments on time</span><span class="v">${esc(onTime)} <small>/ ${esc(due)}</small></span></div>
<div class="tile"><span class="k">Qualifying by asset</span><span class="v" style="font-size:18px;display:flex;gap:8px;flex-wrap:wrap">${Object.keys(byAsset).length ? Object.entries(byAsset).sort().map(([a, n]) => `<span class="chip">${esc(a)} ${esc(n)}</span>`).join('') : '<small>none yet</small>'}</span></div>
</section>

<section class="panel legend">
<h2>How to check this</h2>
<p>A stream qualifies when it belongs to a verified featured app, stays active for the whole ${esc(windowLength(m.qualifyDays ?? 30))} window, and every payment that falls due in the window is made on time. Every payment links to its MainNet transaction.</p>
<p><strong>Public contents</strong> (CC): the explorer shows the payment itself, including the stream tag and amount. <strong>Public approval record</strong> (USDCx and other private tokens): the explorer shows that the network accepted the transaction, when, that the Canton Payment Streams operator submitted it, and that the payer, the recipient and the token's registrar took part. Amounts of private tokens stay private and are not needed to show a stream is active.</p>
<p>Payments verified by contents: ${esc(corroboration.publicContents)} · by approval record: ${esc(corroboration.publicVerdict)}.</p>
</section>

<section>
<h2>By featured app</h2>
<div class="panel scroll"><table>
<thead><tr><th>Featured app</th>${assets.map((a) => `<th class="num">${esc(a)}</th>`).join('')}<th class="num">Qualifying</th><th class="num">All streams</th></tr></thead>
<tbody>${appRows || `<tr><td colspan="${assets.length + 3}">No streams from verified featured apps yet.</td></tr>`}</tbody>
</table></div>
${ecosystem ? `<p class="sub" style="margin-top:8px">${esc(ecosystem)} more qualifying stream(s) come from apps that are not verified featured apps; they are not counted.</p>` : ''}
</section>

<section>
<h2>Stream evidence</h2>
<div class="streams">${ordered.map((r) => streamCard(r, name(r.app), explorerUrl)).join('\n') || '<p>No streams to show yet.</p>'}</div>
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
  const html = renderEvidencePage(report, { appNames, explorerUrl: process.env.EXPLORER_URL || undefined });
  if (process.env.OUT) writeFileSync(process.env.OUT, html);
  else process.stdout.write(html);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
