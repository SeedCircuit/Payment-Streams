import { createHash, createPublicKey, randomBytes, randomUUID, verify, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import './webcrypto.js';
import * as jose from 'jose';

export class WalletLoginError extends Error {
  constructor(
    readonly statusCode: number,
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = 'WalletLoginError';
  }
}

const PARTY_PATTERN = /^[^:\s]{1,185}::(1220[0-9a-f]{64})$/;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const FINGERPRINT_PURPOSE = 12;

export function parsePartyNamespace(party: string): string {
  const match = PARTY_PATTERN.exec(String(party ?? '').trim());
  if (!match) throw new WalletLoginError(400, 'invalid_party', 'party must look like name::1220<64 hex>');
  return match[1]!;
}

export function cantonFingerprint(keyBytes: Buffer): string {
  const purpose = Buffer.alloc(4);
  purpose.writeUInt32BE(FINGERPRINT_PURPOSE);
  return '1220' + createHash('sha256').update(purpose).update(keyBytes).digest('hex');
}

function decodeBytes(value: string): Buffer[] {
  const text = value.trim().replace(/^0x/i, '');
  const out: Buffer[] = [];
  if (/^[0-9a-fA-F]+$/.test(text) && text.length % 2 === 0) out.push(Buffer.from(text, 'hex'));
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) {
    const b = Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (b.length > 0 && !out.some((x) => x.equals(b))) out.push(b);
  }
  return out;
}

export interface NormalizedKey {
  key: KeyObject;
  fingerprintCandidates: Buffer[];
}

export function normalizePublicKey(input: string): NormalizedKey[] {
  const keys: NormalizedKey[] = [];
  for (const bytes of decodeBytes(String(input ?? ''))) {
    if (bytes.length === 32) {
      const spki = Buffer.concat([ED25519_SPKI_PREFIX, bytes]);
      keys.push({ key: createPublicKey({ key: spki, format: 'der', type: 'spki' }), fingerprintCandidates: [bytes, spki] });
      continue;
    }
    try {
      const key = createPublicKey({ key: bytes, format: 'der', type: 'spki' });
      const type = key.asymmetricKeyType;
      if (type !== 'ed25519' && type !== 'ec') continue;
      if (type === 'ec') {
        const curve = key.asymmetricKeyDetails?.namedCurve;
        if (curve !== 'prime256v1' && curve !== 'secp256k1') continue;
      }
      const candidates = [bytes];
      if (type === 'ed25519') candidates.push(bytes.subarray(bytes.length - 32));
      keys.push({ key, fingerprintCandidates: candidates });
    } catch {
      continue;
    }
  }
  return keys;
}

export function keyMatchingNamespace(publicKey: string, namespace: string): KeyObject | null {
  for (const candidate of normalizePublicKey(publicKey)) {
    if (candidate.fingerprintCandidates.some((b) => cantonFingerprint(b) === namespace)) return candidate.key;
  }
  return null;
}

export function decodeSignature(input: unknown): Buffer[] {
  let value = input;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{')) {
      try {
        value = JSON.parse(trimmed);
      } catch {
        value = trimmed;
      }
    }
  }
  for (let depth = 0; depth < 3 && value && typeof value === 'object'; depth++) {
    const record = value as Record<string, unknown>;
    const key = ['signature', 'signed_message', 'signedMessage', 'sig'].find((k) => k in record);
    if (!key) break;
    value = record[key];
  }
  if (typeof value !== 'string' || !value.trim()) return [];
  return decodeBytes(value);
}

export type SignatureVariant = 'utf8' | 'sha256' | 'utf8-der' | 'utf8-p1363' | 'sha256-der' | 'sha256-p1363';

export function parseVariants(raw: string | undefined): Set<SignatureVariant> | null {
  const list = String(raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean) as SignatureVariant[];
  return list.length > 0 ? new Set(list) : null;
}

export function verifyWalletSignature(
  message: string,
  key: KeyObject,
  signature: unknown,
  allowed: Set<SignatureVariant> | null = null,
): SignatureVariant | null {
  const utf8 = Buffer.from(message, 'utf8');
  const digest = createHash('sha256').update(utf8).digest();
  const payloads: Array<['utf8' | 'sha256', Buffer]> = [
    ['utf8', utf8],
    ['sha256', digest],
  ];
  const ok = (v: SignatureVariant) => !allowed || allowed.has(v);
  for (const sig of decodeSignature(signature)) {
    for (const [name, data] of payloads) {
      if (key.asymmetricKeyType === 'ed25519') {
        if (ok(name) && safeVerify(null, data, key, sig)) return name;
        continue;
      }
      for (const encoding of ['der', 'ieee-p1363'] as const) {
        const variant = `${name}-${encoding === 'der' ? 'der' : 'p1363'}` as SignatureVariant;
        if (ok(variant) && safeVerify('sha256', data, { key, dsaEncoding: encoding }, sig)) return variant;
      }
    }
  }
  return null;
}

function safeVerify(
  algorithm: string | null,
  data: Buffer,
  key: KeyObject | { key: KeyObject; dsaEncoding: 'der' | 'ieee-p1363' },
  signature: Buffer,
): boolean {
  try {
    return verify(algorithm, data, key, signature);
  } catch {
    return false;
  }
}

export interface Challenge {
  id: string;
  party: string;
  message: string;
  expiresAt: number;
}

export class ChallengeStore {
  private readonly entries = new Map<string, Challenge>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 10_000,
  ) {
    const timer = setInterval(() => this.sweep(), Math.max(1_000, Math.min(ttlMs, 60_000)));
    timer.unref?.();
  }

  issue(party: string, build: (nonce: string, issuedAt: Date, expiresAt: Date) => string): Challenge {
    this.sweep();
    if (this.entries.size >= this.maxEntries) {
      throw new WalletLoginError(503, 'login_busy', 'Too many pending sign-ins, try again shortly');
    }
    const issuedAt = new Date();
    const expiresAt = new Date(issuedAt.getTime() + this.ttlMs);
    const challenge: Challenge = {
      id: randomUUID(),
      party,
      message: build(randomBytes(16).toString('base64url'), issuedAt, expiresAt),
      expiresAt: expiresAt.getTime(),
    };
    this.entries.set(challenge.id, challenge);
    return challenge;
  }

  consume(id: string): Challenge {
    const challenge = this.entries.get(String(id ?? ''));
    if (!challenge) throw new WalletLoginError(401, 'challenge_unknown', 'Sign-in challenge is unknown or already used');
    this.entries.delete(challenge.id);
    if (Date.now() > challenge.expiresAt) {
      throw new WalletLoginError(401, 'challenge_expired', 'Sign-in challenge expired, request a new one');
    }
    return challenge;
  }

  private sweep(): void {
    const now = Date.now();
    for (const [id, c] of this.entries) if (now > c.expiresAt) this.entries.delete(id);
  }
}

export function buildChallengeMessage(opts: {
  domain: string;
  network: string;
  party: string;
  nonce: string;
  issuedAt: Date;
  expiresAt: Date;
}): string {
  return [
    `${opts.domain} wants you to sign in with your Canton party:`,
    opts.party,
    '',
    'Sign in to Canton Payment Streams. This signature does not authorize any transfer.',
    '',
    `URI: https://${opts.domain}`,
    `Network: ${opts.network}`,
    `Nonce: ${opts.nonce}`,
    `Issued At: ${opts.issuedAt.toISOString()}`,
    `Expiration Time: ${opts.expiresAt.toISOString()}`,
  ].join('\n');
}

export interface WalletLoginConfig {
  domain: string;
  network: string;
  issuer: string;
  audience: string;
  challengeTtlMs: number;
  sessionTtlSeconds: number;
  variants: Set<SignatureVariant> | null;
  signingKeyFile: string;
  jwksFile: string;
  kid: string;
}

export function walletLoginEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['PROXY_WALLET_LOGIN'] === 'true';
}

export function parseWalletLoginConfig(env: NodeJS.ProcessEnv = process.env): WalletLoginConfig {
  const need = (name: string): string => {
    const value = String(env[name] ?? '').trim();
    if (!value) throw new Error(`PROXY_WALLET_LOGIN=true requires ${name}`);
    return value;
  };
  const issuer = String(env['PROXY_JWT_ISSUER'] ?? env['PROXY_OIDC_ISSUER'] ?? '').trim();
  if (!issuer) throw new Error('PROXY_WALLET_LOGIN=true requires PROXY_JWT_ISSUER');
  return {
    domain: need('PROXY_LOGIN_DOMAIN'),
    network: need('PROXY_LOGIN_NETWORK'),
    issuer,
    audience: need('PROXY_JWT_AUDIENCE'),
    challengeTtlMs: Number(env['PROXY_LOGIN_CHALLENGE_TTL_SECONDS'] ?? 300) * 1000,
    sessionTtlSeconds: Number(env['PROXY_SESSION_TTL_SECONDS'] ?? 28800),
    variants: parseVariants(env['PROXY_WALLET_SIG_VARIANTS']),
    signingKeyFile: need('PROXY_SESSION_SIGNING_KEY_FILE'),
    jwksFile: need('PROXY_JWT_JWKS_FILE'),
    kid: String(env['PROXY_SESSION_KID'] ?? '').trim(),
  };
}

export interface SessionToken {
  token: string;
  party: string;
  expiresAt: string;
}

export class SessionIssuer {
  private constructor(
    private readonly key: jose.CryptoKey,
    private readonly alg: string,
    private readonly kid: string,
    private readonly config: WalletLoginConfig,
  ) {}

  static async create(config: WalletLoginConfig): Promise<SessionIssuer> {
    const pem = readFileSync(config.signingKeyFile, 'utf8');
    const publicJwk = await jose.exportJWK(createPublicKey(pem));
    const alg = publicJwk.kty === 'OKP' ? 'EdDSA' : publicJwk.crv === 'P-256' ? 'ES256' : null;
    if (!alg) throw new Error('PROXY_SESSION_SIGNING_KEY_FILE must hold an Ed25519 or P-256 private key');
    const jwks = JSON.parse(readFileSync(config.jwksFile, 'utf8')) as jose.JSONWebKeySet;
    const published = jwks.keys.find((k) => k.x === publicJwk.x && k.y === publicJwk.y && (!config.kid || k.kid === config.kid));
    if (!published) throw new Error('PROXY_JWT_JWKS_FILE does not contain the public key of PROXY_SESSION_SIGNING_KEY_FILE');
    const key = await jose.importPKCS8(pem, alg);
    return new SessionIssuer(key, alg, String(published.kid ?? config.kid ?? ''), config);
  }

  async issue(party: string, walletKind: string): Promise<SessionToken> {
    const now = Math.floor(Date.now() / 1000);
    const exp = now + this.config.sessionTtlSeconds;
    const token = await new jose.SignJWT({ party, amr: ['canton-wallet-sig'], wal: walletKind })
      .setProtectedHeader({ alg: this.alg, ...(this.kid ? { kid: this.kid } : {}), typ: 'JWT' })
      .setIssuer(this.config.issuer)
      .setAudience(this.config.audience)
      .setSubject(party)
      .setIssuedAt(now)
      .setExpirationTime(exp)
      .setJti(randomUUID())
      .sign(this.key);
    return { token, party, expiresAt: new Date(exp * 1000).toISOString() };
  }
}

export interface VerifyRequest {
  challengeId: string;
  party: string;
  publicKey: string;
  signature: unknown;
  signingProviderId?: string;
  walletKind?: string;
}

export class WalletLogin {
  private readonly store: ChallengeStore;

  constructor(
    private readonly config: WalletLoginConfig,
    private readonly issuer: SessionIssuer,
  ) {
    this.store = new ChallengeStore(config.challengeTtlMs);
  }

  static async create(env: NodeJS.ProcessEnv = process.env): Promise<WalletLogin> {
    const config = parseWalletLoginConfig(env);
    return new WalletLogin(config, await SessionIssuer.create(config));
  }

  challenge(party: string): { challengeId: string; message: string; expiresAt: string } {
    parsePartyNamespace(party);
    const c = this.store.issue(party, (nonce, issuedAt, expiresAt) =>
      buildChallengeMessage({ domain: this.config.domain, network: this.config.network, party, nonce, issuedAt, expiresAt }),
    );
    return { challengeId: c.id, message: c.message, expiresAt: new Date(c.expiresAt).toISOString() };
  }

  async verify(req: VerifyRequest): Promise<SessionToken & { variant: SignatureVariant }> {
    const challenge = this.store.consume(req.challengeId);
    if (challenge.party !== String(req.party ?? '').trim()) {
      throw new WalletLoginError(401, 'party_mismatch', 'Signed party does not match the challenge');
    }
    if (String(req.signingProviderId ?? '').toLowerCase() === 'participant') {
      throw new WalletLoginError(
        403,
        'participant_signed_party',
        'This account is signed by its participant, not a wallet key, so it cannot prove ownership',
      );
    }
    const namespace = parsePartyNamespace(challenge.party);
    const key = keyMatchingNamespace(String(req.publicKey ?? ''), namespace);
    if (!key) {
      throw new WalletLoginError(401, 'key_not_party_owner', 'Public key does not match the party namespace');
    }
    const variant = verifyWalletSignature(challenge.message, key, req.signature, this.config.variants);
    if (!variant) throw new WalletLoginError(401, 'bad_signature', 'Signature does not verify');
    const session = await this.issuer.issue(challenge.party, String(req.walletKind ?? 'unknown').slice(0, 32));
    return { ...session, variant };
  }
}
