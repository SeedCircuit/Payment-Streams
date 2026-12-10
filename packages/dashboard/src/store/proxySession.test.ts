import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearProxySession,
  loadProxySession,
  SESSION_EXPIRED_EVENT,
  signalSessionExpired,
  signInWithWallet,
} from './proxySession.js';
import type { StreamsWalletClient } from './wallet/types.js';

const party = 'alice::1220' + 'ab'.repeat(32);

function fakeWallet(over: Partial<StreamsWalletClient> = {}): StreamsWalletClient {
  return {
    signMessage: vi.fn(async () => 'deadbeef'),
    getSigningIdentity: vi.fn(async () => ({
      partyId: party,
      publicKey: 'cafe',
      signingProviderId: 'wallet-kernel',
      walletKind: 'loop',
    })),
    ...over,
  } as unknown as StreamsWalletClient;
}

function respond(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('proxy wallet session', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('signs the proxy challenge and stores the session for that party', async () => {
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(200, { challengeId: 'c1', message: 'sign me', expiresAt }))
      .mockResolvedValueOnce(respond(200, { token: 'jwt-1', party, expiresAt }));
    vi.stubGlobal('fetch', fetchMock);
    const wallet = fakeWallet();

    const session = await signInWithWallet('https://streams.example', wallet);

    expect(session.token).toBe('jwt-1');
    expect(wallet.signMessage).toHaveBeenCalledWith('sign me');
    expect(fetchMock.mock.calls[0]![0]).toBe('https://streams.example/api/auth/challenge');
    const verifyBody = JSON.parse(fetchMock.mock.calls[1]![1].body as string);
    expect(verifyBody).toMatchObject({
      challengeId: 'c1',
      party,
      publicKey: 'cafe',
      signature: 'deadbeef',
      walletKind: 'loop',
    });
    expect(loadProxySession(party)?.token).toBe('jwt-1');
    expect(loadProxySession('bob::1220' + 'cd'.repeat(32))).toBeNull();
  });

  it('explains a key that does not own the party', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(respond(200, { challengeId: 'c1', message: 'm', expiresAt: '' }))
        .mockResolvedValueOnce(respond(401, { error: 'x', reason: 'key_not_party_owner' })),
    );
    await expect(signInWithWallet('', fakeWallet())).rejects.toThrow(/does not control the connected party/);
    expect(loadProxySession(party)).toBeNull();
  });

  it('refuses wallets that cannot sign', async () => {
    await expect(
      signInWithWallet('', fakeWallet({ signMessage: undefined })),
    ).rejects.toThrow(/cannot sign in/);
  });

  it('drops expired sessions and announces a forced sign-out', () => {
    sessionStorage.setItem(
      Object.keys(sessionStorage)[0] ?? 'cs.proxySession.devnet',
      JSON.stringify({ token: 't', party, expiresAt: Date.now() - 1 }),
    );
    expect(loadProxySession(party)).toBeNull();
    const listener = vi.fn();
    window.addEventListener(SESSION_EXPIRED_EVENT, listener);
    signalSessionExpired();
    window.removeEventListener(SESSION_EXPIRED_EVENT, listener);
    expect(listener).toHaveBeenCalledTimes(1);
    clearProxySession();
  });
});
