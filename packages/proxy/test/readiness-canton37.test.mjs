import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { createReadinessConfig, runStartupReadinessChecks } from '../dist/readiness.js';

const PKG = 'b'.repeat(64);
const OTHER = 'c'.repeat(64);

async function withLedger(vettedIds, fn) {
  const calls = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v2/packages') return res.end(JSON.stringify({ packageIds: [PKG, OTHER] }));
      if (req.url === '/v2/parties/participant-id') return res.end(JSON.stringify({ participantId: 'p::1220' }));
      if (req.url === '/v2/package-vetting/list') {
        return res.end(JSON.stringify({
          vettedPackages: [{ participantId: 'p::1220', synchronizerId: 's::1', topologySerial: 1, packages: vettedIds.map((packageId) => ({ packageId })) }],
          nextPageToken: '',
        }));
      }
      if (req.url === '/v2/interactive-submission/prepare') { res.statusCode = 400; return res.end('{}'); }
      if (req.url.endsWith('/status')) return res.end(JSON.stringify({ packageStatus: 'PACKAGE_STATUS_REGISTERED' }));
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`, calls);
  } finally {
    server.close();
  }
}

function config(url) {
  return createReadinessConfig({
    CANTON_JSON_API_URL: url,
    CANTON_JSON_API_TOKEN: 'tok',
    CANTON_SYNCHRONIZER_ID: 's::1',
    PROXY_STARTUP_REQUIRED_PACKAGE_IDS: PKG,
    PROXY_STARTUP_REQUIRE_PACKAGE_ENDPOINT: '1',
    PROXY_STARTUP_REQUIRE_VETTED_PACKAGES: '1',
    PROXY_STARTUP_FAIL_ON_UNKNOWN_PACKAGE_VETTING: '1',
  });
}

test('readiness reads packageIds and topology vetting', async () => {
  await withLedger([PKG], async (url, calls) => {
    const report = await runStartupReadinessChecks(config(url));
    assert.equal(report.checks.packageEndpoint.status, 'ok');
    assert.equal(report.checks.vettedPackages.status, 'ok');
    const list = calls.find((c) => c.url === '/v2/package-vetting/list');
    assert.deepEqual(list.body.topologyStateFilter, { participantIds: ['p::1220'], synchronizerIds: ['s::1'] });
    assert.deepEqual(list.body.packageMetadataFilter, { packageIds: [PKG] });
    assert.ok(calls.every((c) => c.auth === 'Bearer tok'));
    assert.ok(!calls.some((c) => c.url.endsWith('/status')));
  });
});

test('readiness reports an uploaded but unvetted package', async () => {
  await withLedger([], async (url) => {
    const report = await runStartupReadinessChecks(config(url));
    assert.equal(report.checks.packageEndpoint.status, 'ok');
    assert.equal(report.checks.vettedPackages.status, 'error');
    assert.deepEqual(report.checks.vettedPackages.details.nonVetted, [PKG]);
  });
});
