#!/usr/bin/env node
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
if (!dir) {
  console.error('usage: generate-session-key.mjs <output-dir>');
  process.exit(2);
}
const keyFile = join(dir, 'session-key.pem');
const jwksFile = join(dir, 'session-jwks.json');
if (existsSync(keyFile) || existsSync(jwksFile)) {
  console.error(`refusing to overwrite ${keyFile} or ${jwksFile}`);
  process.exit(1);
}
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const kid = `session-${randomBytes(4).toString('hex')}`;
writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
const jwk = publicKey.export({ format: 'jwk' });
writeFileSync(jwksFile, JSON.stringify({ keys: [{ ...jwk, kid, alg: 'EdDSA', use: 'sig' }] }, null, 2) + '\n');
console.log(`PROXY_SESSION_SIGNING_KEY_FILE=${keyFile}`);
console.log(`PROXY_JWT_JWKS_FILE=${jwksFile}`);
console.log(`PROXY_SESSION_KID=${kid}`);
