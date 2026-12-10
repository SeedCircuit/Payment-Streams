import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as jose from 'jose';

const ISSUER = 'https://streams-idp.example';
const AUDIENCE = 'canton-streams';
const PARTY = 'payroll-payer::1220abcd';

const { publicKey, privateKey } = await jose.generateKeyPair('RS256');
const { privateKey: otherKey } = await jose.generateKeyPair('RS256');
const jwk = { ...(await jose.exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
const jwksPath = join(mkdtempSync(join(tmpdir(), 'jwks-')), 'jwks.json');
writeFileSync(jwksPath, JSON.stringify({ keys: [jwk] }));

process.env.PROXY_AUTH_MODE = 'jwt';
process.env.PROXY_JWT_ISSUER = ISSUER;
process.env.PROXY_JWT_AUDIENCE = AUDIENCE;
process.env.PROXY_JWT_JWKS_FILE = jwksPath;

const { parseAuthConfig, authorizeRequest } = await import('../dist/auth.js');
const config = parseAuthConfig();

function sign(key, { issuer = ISSUER, audience = AUDIENCE } = {}) {
  return new jose.SignJWT({ party: PARTY })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key);
}

function request(token) {
  return { headers: { authorization: `Bearer ${token}` } };
}

test('accepts a token signed by a key in the local JWKS file', async () => {
  const result = await authorizeRequest(request(await sign(privateKey)), 'query', config);
  assert.equal(result.party, PARTY);
});

test('rejects a token signed by a key outside the JWKS file', async () => {
  await assert.rejects(authorizeRequest(request(await sign(otherKey)), 'query', config));
});

test('rejects a token from another issuer', async () => {
  const token = await sign(privateKey, { issuer: 'https://other-idp.example' });
  await assert.rejects(authorizeRequest(request(token), 'query', config));
});
