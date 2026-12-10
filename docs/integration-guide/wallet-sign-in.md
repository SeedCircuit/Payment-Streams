# Wallet sign-in

A public deployment must not act for a party just because a browser names it. With wallet sign-in, a user proves control of their party by signing a one-time message in their own wallet. The proxy then issues a short-lived session token for that party. Every user write is still signed by the user's wallet; the session only scopes what the proxy reads and prepares.

## Flow

1. The dashboard connects a wallet (Loop, or any CIP-103 / dApp SDK wallet).
2. `POST /api/auth/challenge` with `{ "party": "<party id>" }`. The proxy returns `{ challengeId, message, expiresAt }`.
3. The wallet signs `message` with `signMessage`.
4. `POST /api/auth/verify` with `{ challengeId, party, publicKey, signature, signingProviderId?, walletKind? }`. The proxy returns `{ token, party, expiresAt }`.
5. The dashboard sends `Authorization: Bearer <token>` on every proxy call. `GET /api/auth/session` returns the party the token belongs to.

A challenge is single-use and expires after `PROXY_LOGIN_CHALLENGE_TTL_SECONDS` (default 300). The session lasts `PROXY_SESSION_TTL_SECONDS` (default 28800). A `401` from any route means the session ended and the user signs in again.

## Message

The proxy builds the message; the client never chooses its content.

```
<domain> wants you to sign in with your Canton party:
<party id>

Sign in to Canton Payment Streams. This signature does not authorize any transfer.

URI: https://<domain>
Network: <network>
Nonce: <random>
Issued At: <ISO time>
Expiration Time: <ISO time>
```

## Verification rule

A Canton party id is `hint::<namespace>`, where the namespace is the fingerprint of the key that controls the party: `1220` followed by the SHA-256 of a 4-byte big-endian purpose `12` and the public key bytes. The proxy accepts a sign-in only when:

- the supplied public key's fingerprint equals the party's namespace,
- the signature verifies over the exact message with that key, and
- the account is not signed by its participant (`signingProviderId: "participant"`).

Keys may be a raw 32-byte Ed25519 key or a DER SubjectPublicKeyInfo (Ed25519, P-256, secp256k1), in hex or base64. Signatures may be hex, base64 or base64url, over the UTF-8 message or its SHA-256; ECDSA signatures may be DER or IEEE P1363. `PROXY_WALLET_SIG_VARIANTS` narrows the accepted forms.

Parties whose namespace is held by a validator rather than the user's own key cannot sign in this way.

## Proxy configuration

| Variable | Purpose |
|---|---|
| `PROXY_WALLET_LOGIN=true` | Enables the `/api/auth/*` routes. |
| `PROXY_AUTH_MODE=jwt` | Verifies session tokens on every route. |
| `PROXY_LOGIN_DOMAIN` | Domain shown in the message, e.g. `streams.example`. |
| `PROXY_LOGIN_NETWORK` | `mainnet`, `testnet`, … shown in the message. |
| `PROXY_JWT_ISSUER`, `PROXY_JWT_AUDIENCE` | Issuer and audience of session tokens. |
| `PROXY_SESSION_SIGNING_KEY_FILE` | PKCS#8 PEM private key that signs session tokens. |
| `PROXY_JWT_JWKS_FILE` | JWKS holding the matching public key; startup fails if it is missing. |
| `PROXY_LOGIN_RATE_LIMIT_MAX` | Sign-in requests per IP per minute (default 20). |

`scripts/generate-session-key.mjs <dir>` writes a new Ed25519 session key and its JWKS. Rotating the key signs every user out.

`PROXY_FEATURES` limits which route families the proxy serves (`v1`, `inbox`, `distributions`, `vault`, `flows`, `v2`, `policies`, `v1-receiver-claim`, `hosted-submit`); a disabled family answers `404 feature_disabled`. `/api/health` reports the enabled features and the auth mode. A MainNet deployment requires wallet sign-in and refuses `vault`, `flows`, `v2`, `policies`, `v1-receiver-claim` and `hosted-submit`.

## Dashboard configuration

Build with `VITE_PROXY_AUTH=wallet-session`. See `packages/dashboard/.env.mainnet.example`. A build with `VITE_WALLET_NETWORK=mainnet` fails if any `VITE_*` value points at devnet, testnet or localhost.
