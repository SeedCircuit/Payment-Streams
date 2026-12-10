import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as jose from 'jose';

import { WalletLogin, WalletLoginError, cantonFingerprint } from '../dist/wallet-login.js';

const ISSUER = 'https://streams.example/auth';
const AUDIENCE = 'streams-test';

async function sessionFiles() {
  const dir = mkdtempSync(join(tmpdir(), 'wallet-login-'));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const keyFile = join(dir, 'session.pem');
  writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const jwk = await jose.exportJWK(publicKey);
  const jwksFile = join(dir, 'jwks.json');
  writeFileSync(jwksFile, JSON.stringify({ keys: [{ ...jwk, kid: 's1', alg: 'EdDSA', use: 'sig' }] }));
  return { keyFile, jwksFile };
}

async function login(overrides = {}) {
  const { keyFile, jwksFile } = await sessionFiles();
  const env = {
    PROXY_WALLET_LOGIN: 'true',
    PROXY_LOGIN_DOMAIN: 'streams.example',
    PROXY_LOGIN_NETWORK: 'testnet',
    PROXY_JWT_ISSUER: ISSUER,
    PROXY_JWT_AUDIENCE: AUDIENCE,
    PROXY_SESSION_SIGNING_KEY_FILE: keyFile,
    PROXY_JWT_JWKS_FILE: jwksFile,
    ...overrides,
  };
  return { wl: await WalletLogin.create(env), jwksFile };
}

function ed25519Wallet(fingerprintOver = 'raw') {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const raw = der.subarray(der.length - 32);
  const party = `alice::${cantonFingerprint(fingerprintOver === 'raw' ? raw : der)}`;
  return {
    party,
    publicKeyHex: raw.toString('hex'),
    publicKeyDerB64: der.toString('base64'),
    sign: (msg) => sign(null, Buffer.from(msg, 'utf8'), privateKey),
  };
}

function ecWallet(curve) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: curve });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return {
    party: `bob::${cantonFingerprint(der)}`,
    publicKeyDerB64: der.toString('base64'),
    sign: (msg) => sign('sha256', Buffer.from(msg, 'utf8'), privateKey),
  };
}

test('fingerprint matches the Canton multihash layout', () => {
  const fp = cantonFingerprint(Buffer.from('abc'));
  const expected = createHash('sha256').update(Buffer.from([0, 0, 0, 12])).update(Buffer.from('abc')).digest('hex');
  assert.equal(fp, `1220${expected}`);
});

test('Ed25519 wallet signs in with a hex signature and a raw hex key', async () => {
  const { wl, jwksFile } = await login();
  const w = ed25519Wallet('raw');
  const c = wl.challenge(w.party);
  assert.match(c.message, /^streams\.example wants you to sign in with your Canton party:\n/);
  assert.match(c.message, /does not authorize any transfer/);
  const session = await wl.verify({
    challengeId: c.challengeId,
    party: w.party,
    publicKey: w.publicKeyHex,
    signature: w.sign(c.message).toString('hex'),
    walletKind: 'loop',
  });
  assert.equal(session.party, w.party);
  assert.equal(session.variant, 'utf8');
  const jwks = jose.createLocalJWKSet(JSON.parse((await import('node:fs')).readFileSync(jwksFile, 'utf8')));
  const { payload } = await jose.jwtVerify(session.token, jwks, { issuer: ISSUER, audience: AUDIENCE });
  assert.equal(payload.party, w.party);
  assert.equal(payload.sub, w.party);
});

test('Ed25519 wallet with a DER key, DER fingerprint and base64 signature wrapped in an object', async () => {
  const { wl } = await login();
  const w = ed25519Wallet('der');
  const c = wl.challenge(w.party);
  const session = await wl.verify({
    challengeId: c.challengeId,
    party: w.party,
    publicKey: w.publicKeyDerB64,
    signature: { signature: w.sign(c.message).toString('base64') },
  });
  assert.equal(session.party, w.party);
});

test('accepts a signature nested in a wallet response object', async () => {
  const { wl } = await login();
  const w = ed25519Wallet();
  const c = wl.challenge(w.party);
  const session = await wl.verify({
    challengeId: c.challengeId,
    party: w.party,
    publicKey: w.publicKeyHex,
    signature: { signed_message: { signature: w.sign(c.message).toString('hex') }, request_id: 'r1' },
  });
  assert.equal(session.party, w.party);
});

for (const curve of ['prime256v1', 'secp256k1']) {
  test(`ECDSA ${curve} wallet signs in`, async () => {
    const { wl } = await login();
    const w = ecWallet(curve);
    const c = wl.challenge(w.party);
    const session = await wl.verify({
      challengeId: c.challengeId,
      party: w.party,
      publicKey: w.publicKeyDerB64,
      signature: w.sign(c.message).toString('base64url'),
    });
    assert.equal(session.variant, 'utf8-der');
  });
}

async function rejects(promise, reason) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof WalletLoginError, String(err));
    assert.equal(err.reason, reason);
    return true;
  });
}

test('rejects a key that does not own the party namespace', async () => {
  const { wl } = await login();
  const victim = ed25519Wallet();
  const attacker = ed25519Wallet();
  const c = wl.challenge(victim.party);
  await rejects(
    wl.verify({ challengeId: c.challengeId, party: victim.party, publicKey: attacker.publicKeyHex, signature: attacker.sign(c.message).toString('hex') }),
    'key_not_party_owner',
  );
});

test('rejects a tampered message, a reused challenge and a party swap', async () => {
  const { wl } = await login();
  const w = ed25519Wallet();
  const other = ed25519Wallet();
  const c1 = wl.challenge(w.party);
  await rejects(
    wl.verify({ challengeId: c1.challengeId, party: w.party, publicKey: w.publicKeyHex, signature: w.sign(c1.message + ' ').toString('hex') }),
    'bad_signature',
  );
  await rejects(
    wl.verify({ challengeId: c1.challengeId, party: w.party, publicKey: w.publicKeyHex, signature: w.sign(c1.message).toString('hex') }),
    'challenge_unknown',
  );
  const c2 = wl.challenge(w.party);
  await rejects(
    wl.verify({ challengeId: c2.challengeId, party: other.party, publicKey: other.publicKeyHex, signature: other.sign(c2.message).toString('hex') }),
    'party_mismatch',
  );
});

test('rejects an expired challenge and participant-signed accounts', async () => {
  const { wl } = await login({ PROXY_LOGIN_CHALLENGE_TTL_SECONDS: '0' });
  const w = ed25519Wallet();
  const c = wl.challenge(w.party);
  await new Promise((r) => setTimeout(r, 5));
  await rejects(
    wl.verify({ challengeId: c.challengeId, party: w.party, publicKey: w.publicKeyHex, signature: w.sign(c.message).toString('hex') }),
    'challenge_expired',
  );
  const { wl: wl2 } = await login();
  const c2 = wl2.challenge(w.party);
  await rejects(
    wl2.verify({ challengeId: c2.challengeId, party: w.party, publicKey: w.publicKeyHex, signature: w.sign(c2.message).toString('hex'), signingProviderId: 'participant' }),
    'participant_signed_party',
  );
});

test('rejects malformed parties and honours a narrowed signature variant list', async () => {
  const { wl } = await login({ PROXY_WALLET_SIG_VARIANTS: 'sha256' });
  assert.throws(() => wl.challenge('not-a-party'), (err) => err.reason === 'invalid_party');
  const w = ed25519Wallet();
  const c = wl.challenge(w.party);
  await rejects(
    wl.verify({ challengeId: c.challengeId, party: w.party, publicKey: w.publicKeyHex, signature: w.sign(c.message).toString('hex') }),
    'bad_signature',
  );
});

test('refuses a session key that is not published in the JWKS file', async () => {
  const { jwksFile } = await sessionFiles();
  const { keyFile } = await sessionFiles();
  await assert.rejects(
    WalletLogin.create({
      PROXY_WALLET_LOGIN: 'true',
      PROXY_LOGIN_DOMAIN: 'streams.example',
      PROXY_LOGIN_NETWORK: 'testnet',
      PROXY_JWT_ISSUER: ISSUER,
      PROXY_JWT_AUDIENCE: AUDIENCE,
      PROXY_SESSION_SIGNING_KEY_FILE: keyFile,
      PROXY_JWT_JWKS_FILE: jwksFile,
    }),
    /does not contain the public key/,
  );
});
