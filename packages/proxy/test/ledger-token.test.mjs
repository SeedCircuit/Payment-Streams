import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readTokenFile, resolveLedgerToken } from '../dist/ledger-token.js';
import { createReadinessConfig } from '../dist/readiness.js';

function tokenFile(contents) {
  const path = join(mkdtempSync(join(tmpdir(), 'ledger-token-')), 'token');
  writeFileSync(path, contents);
  return path;
}

test('reads and trims the token file', () => {
  const path = tokenFile('abc.def.ghi\n');
  assert.equal(readTokenFile(path), 'abc.def.ghi');
});

test('picks up a rotated token file', () => {
  const path = tokenFile('first-token');
  assert.equal(readTokenFile(path), 'first-token');
  writeFileSync(path, 'second-token-longer');
  const later = new Date(Date.now() + 5_000);
  utimesSync(path, later, later);
  assert.equal(readTokenFile(path), 'second-token-longer');
});

test('rejects an empty token file', () => {
  assert.throws(() => readTokenFile(tokenFile('  \n')), /is empty/);
});

test('the token file takes precedence over the static token', () => {
  const path = tokenFile('from-file');
  assert.equal(resolveLedgerToken('static', { CANTON_LEDGER_TOKEN_FILE: path }), 'from-file');
  assert.equal(resolveLedgerToken('static', {}), 'static');
  assert.equal(resolveLedgerToken(undefined, {}), undefined);
});

test('readiness probes use the token file before the service token', () => {
  const path = tokenFile('ledger-from-file');
  const config = createReadinessConfig({ CANTON_LEDGER_TOKEN_FILE: path }, 'service-token');
  assert.equal(config.token, 'ledger-from-file');
  const explicit = createReadinessConfig(
    { CANTON_LEDGER_TOKEN_FILE: path, CANTON_JSON_API_TOKEN: 'explicit' },
    'service-token',
  );
  assert.equal(explicit.token, 'explicit');
});
