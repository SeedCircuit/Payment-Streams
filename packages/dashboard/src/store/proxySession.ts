import { WALLET_NETWORK } from './wallet/config.js';
import type { StreamsWalletClient } from './wallet/types.js';

export interface ProxySession {
  readonly token: string;
  readonly party: string;
  readonly expiresAt: number;
}

export const SESSION_EXPIRED_EVENT = 'cs:proxy-session-expired';

const STORAGE_KEY = `cs.proxySession.${WALLET_NETWORK}`;
const EXPIRY_SKEW_MS = 60_000;
export const WALLET_RESPONSE_TIMEOUT_MS = 120_000;
export const WALLET_NO_RESPONSE_MESSAGE =
  'Your wallet did not respond. If your browser blocked a pop-up, allow pop-ups for this site, then click Sign to continue.';

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(WALLET_NO_RESPONSE_MESSAGE)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export function canOpenWalletWindow(): boolean {
  if (typeof navigator === 'undefined') return true;
  const activation = (navigator as { userActivation?: { isActive: boolean } }).userActivation;
  return activation ? activation.isActive : true;
}

function isLive(s: ProxySession | null, party: string | null): s is ProxySession {
  return Boolean(
    s && party && s.party === party && s.expiresAt - EXPIRY_SKEW_MS > Date.now(),
  );
}

export function loadProxySession(party: string | null): ProxySession | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as ProxySession;
    return isLive(s, party) ? s : null;
  } catch {
    return null;
  }
}

export function clearProxySession(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    return;
  }
}

export function signalSessionExpired(): void {
  clearProxySession();
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; reason?: string };
  if (!res.ok) {
    throw new Error(signInErrorMessage(data.reason, data.error ?? `HTTP ${res.status}`));
  }
  return data as T;
}

function signInErrorMessage(reason: string | undefined, fallback: string): string {
  switch (reason) {
    case 'key_not_party_owner':
      return 'This wallet signed with a key that does not control the connected party, so it cannot sign in here.';
    case 'participant_signed_party':
      return 'This account is signed by its validator, not by your own key. Use a wallet whose party holds its own key.';
    case 'bad_signature':
      return 'The wallet signature could not be verified. Try signing in again.';
    case 'challenge_expired':
    case 'challenge_unknown':
      return 'The sign-in request expired. Try again.';
    default:
      return fallback;
  }
}

export async function signInWithWallet(
  baseUrl: string,
  wallet: StreamsWalletClient,
): Promise<ProxySession> {
  if (!wallet.getSigningIdentity || !wallet.signMessage) {
    throw new Error('The connected wallet cannot sign in.');
  }
  const identity = await withTimeout(wallet.getSigningIdentity(), WALLET_RESPONSE_TIMEOUT_MS);
  const challenge = await postJson<{ challengeId: string; message: string }>(
    `${baseUrl}/api/auth/challenge`,
    { party: identity.partyId },
  );
  const signature = await withTimeout(wallet.signMessage(challenge.message), WALLET_RESPONSE_TIMEOUT_MS);
  const verified = await postJson<{ token: string; party: string; expiresAt: number | string }>(
    `${baseUrl}/api/auth/verify`,
    {
      challengeId: challenge.challengeId,
      party: identity.partyId,
      publicKey: identity.publicKey,
      signature,
      signingProviderId: identity.signingProviderId,
      walletKind: identity.walletKind,
    },
  );
  const session: ProxySession = {
    token: verified.token,
    party: verified.party,
    expiresAt:
      typeof verified.expiresAt === 'number'
        ? verified.expiresAt
        : Date.parse(verified.expiresAt),
  };
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  } catch {
    return session;
  }
  return session;
}
