import test from 'node:test';
import assert from 'node:assert/strict';

import { featureForPath, featureMap, parseFeatures } from '../dist/features.js';

test('maps route prefixes to features', () => {
  assert.equal(featureForPath('/api/v1/escrows/x/refund'), 'vault');
  assert.equal(featureForPath('/api/v1/escrow-info'), 'vault');
  assert.equal(featureForPath('/api/flows/a/b/stop'), 'flows');
  assert.equal(featureForPath('/api/streams'), 'v2');
  assert.equal(featureForPath('/api/stream-requests'), 'v2');
  assert.equal(featureForPath('/api/execution-logs'), 'policies');
  assert.equal(featureForPath('/api/v1/streams/s1/prepare-receiver-claim'), 'v1-receiver-claim');
  assert.equal(featureForPath('/api/v1/streams/s1/settle'), 'hosted-submit');
  assert.equal(featureForPath('/api/v1/streams/s1/accept'), 'hosted-submit');
  assert.equal(featureForPath('/api/v1/received/accept'), 'hosted-submit');
  assert.equal(featureForPath('/api/v1/streams/s1/prepare-settle'), 'v1');
  assert.equal(featureForPath('/api/v1/streams'), 'v1');
  assert.equal(featureForPath('/api/v1/received/prepare-accept'), 'inbox');
  assert.equal(featureForPath('/api/distributions/c1/prepare-funding'), 'distributions');
  assert.equal(featureForPath('/api/health'), null);
  assert.equal(featureForPath('/api/auth/challenge'), null);
  assert.equal(featureForPath('/api/streamsx'), null);
});

test('defaults to every feature and parses an explicit list', () => {
  assert.equal(parseFeatures({}).size, 9);
  const enabled = parseFeatures({ PROXY_FEATURES: 'v1, inbox ,distributions' });
  assert.deepEqual([...enabled].sort(), ['distributions', 'inbox', 'v1']);
  assert.equal(featureMap(enabled).vault, false);
  assert.throws(() => parseFeatures({ PROXY_FEATURES: 'v1,nope' }), /unknown feature "nope"/);
});
