import test from 'node:test';
import assert from 'node:assert/strict';

import { parseAuthConfig } from '../dist/auth.js';
import {
  assertMainnetConfigSafe,
  assertMainnetSigningProviderSafe,
} from '../dist/mainnet.js';
import { createReadinessConfig } from '../dist/readiness.js';

function validMainnetEnv() {
  return {
    PROXY_DEPLOYMENT_TARGET: 'mainnet',
    NODE_ENV: 'production',
    PROXY_AUTH_MODE: 'jwt',
    PROXY_OIDC_ISSUER: 'https://identity.example',
    PROXY_JWT_AUDIENCE: 'canton-streams',
    PROXY_SERVICE_TOKEN: '0123456789abcdef0123456789abcdef',
    PROXY_ESCROW_OPERATOR: 'operator::1220',
    CANTON_HOST: 'localhost',
    CANTON_JSON_API_URL: 'http://localhost:7575',
    CANTON_SYNCHRONIZER_ID: 'global-domain::1220',
    CANTON_LEDGER_TOKEN: 'ledger-token',
    CANTON_STREAMS_PACKAGE_ID: 'a'.repeat(64),
    ALLOWED_ORIGINS: 'https://streams.example',
    REGISTRY_API_URL: 'https://scan.canton.network',
    PROXY_STARTUP_REQUIRE_PACKAGE_ENDPOINT: 'true',
    PROXY_STARTUP_REQUIRE_VETTED_PACKAGES: 'true',
    PROXY_STARTUP_FAIL_ON_UNKNOWN_PACKAGE_VETTING: 'true',
    PROXY_STARTUP_REQUIRE_INTERACTIVE_SUBMISSION_ENDPOINT: 'true',
    PROXY_WALLET_LOGIN: 'true',
    PROXY_JWT_JWKS_FILE: '/etc/streams/jwks.json',
    PROXY_SESSION_SIGNING_KEY_FILE: '/etc/streams/session.pem',
    PROXY_LOGIN_DOMAIN: 'streams.example',
    PROXY_LOGIN_NETWORK: 'mainnet',
    PROXY_FEATURES: 'v1,inbox,distributions',
    V1_OPERATOR_PARTY: 'operator::1220',
    PROXY_DISTRIBUTION_OPERATOR: 'operator::1220',
  };
}

function parseWithEnv(env) {
  const original = process.env;
  process.env = env;
  try {
    return parseAuthConfig();
  } finally {
    process.env = original;
  }
}

test('accepts a fail-closed MainNet configuration', () => {
  const env = validMainnetEnv();
  const auth = parseWithEnv(env);
  const readiness = createReadinessConfig(env, auth.serviceToken ?? undefined);
  assert.doesNotThrow(() => assertMainnetConfigSafe(env, auth, readiness));
});

test('rejects an unsafe MainNet configuration with all actionable failures', () => {
  const env = {
    ...validMainnetEnv(),
    PROXY_AUTH_MODE: 'dev',
    PROXY_ALLOW_DEV_AUTH: 'true',
    PROXY_ALLOW_ANY_AUDIENCE: 'true',
    PROXY_JWT_AUDIENCE: '',
    CANTON_HOST: 'participant.internal',
    CANTON_USE_TLS: 'false',
    ALLOWED_ORIGINS: 'http://streams.example',
    PROXY_STARTUP_REQUIRE_VETTED_PACKAGES: 'false',
    PROXY_ESCROW_OPERATOR_PRIVATE_KEY: 'secret',
  };
  const auth = parseWithEnv(env);
  const readiness = createReadinessConfig(env, auth.serviceToken ?? undefined);

  assert.throws(
    () => assertMainnetConfigSafe(env, auth, readiness),
    (error) => {
      assert.match(error.message, /use PROXY_AUTH_MODE=jwt/);
      assert.match(error.message, /set PROXY_JWT_AUDIENCE/);
      assert.match(error.message, /set CANTON_USE_TLS=true/);
      assert.match(error.message, /use only HTTPS ALLOWED_ORIGINS/);
      assert.match(error.message, /enable PROXY_STARTUP_REQUIRE_VETTED_PACKAGES/);
      assert.match(error.message, /remove in-process wallet private keys/);
      return true;
    },
  );
});

test('requires a readable participant token on MainNet', () => {
  const missing = { ...validMainnetEnv(), CANTON_LEDGER_TOKEN: '' };
  const auth = parseWithEnv(missing);
  assert.throws(
    () => assertMainnetConfigSafe(missing, auth, createReadinessConfig(missing)),
    /set CANTON_LEDGER_TOKEN_FILE or CANTON_LEDGER_TOKEN/,
  );

  const unreadable = {
    ...validMainnetEnv(),
    CANTON_LEDGER_TOKEN: '',
    CANTON_LEDGER_TOKEN_FILE: '/nonexistent/ledger-token',
  };
  assert.throws(
    () => assertMainnetConfigSafe(unreadable, parseWithEnv(unreadable), createReadinessConfig(unreadable)),
    /make CANTON_LEDGER_TOKEN_FILE \(\/nonexistent\/ledger-token\) a readable, non-empty file/,
  );
});

test('requires explicit custody controls when the MainNet escrow lane is enabled', () => {
  const env = { ...validMainnetEnv(), ESCROW_PARTY: 'escrow::1220' };
  const auth = parseWithEnv(env);
  const readiness = createReadinessConfig(env, auth.serviceToken ?? undefined);

  assert.throws(
    () => assertMainnetConfigSafe(env, auth, readiness),
    /set ESCROW_DISCLOSED_CUSTODY=true[\s\S]*set a positive ESCROW_MAX_TOTAL_CC[\s\S]*set a positive ESCROW_SOLVENCY_MONITOR_SECONDS/,
  );
});

test('does not apply MainNet-only requirements to local and TestNet deployments', () => {
  const env = { PROXY_DEPLOYMENT_TARGET: 'testnet' };
  const auth = parseWithEnv(env);
  const readiness = createReadinessConfig(env);
  assert.doesNotThrow(() => assertMainnetConfigSafe(env, auth, readiness));
});

test('rejects the dev-only wallet gateway signing provider on MainNet', () => {
  assert.throws(
    () => assertMainnetSigningProviderSafe(
      { PROXY_DEPLOYMENT_TARGET: 'mainnet' },
      'wallet-gateway-internal',
    ),
    /Refusing MainNet signing with provider wallet-gateway-internal/,
  );
  assert.doesNotThrow(() => assertMainnetSigningProviderSafe(
    { PROXY_DEPLOYMENT_TARGET: 'mainnet' },
    'participant',
  ));
});

test('requires wallet sign-in and the MainNet feature set', () => {
  const env = {
    ...validMainnetEnv(),
    PROXY_WALLET_LOGIN: '',
    PROXY_LOGIN_NETWORK: 'testnet',
    PROXY_FEATURES: 'v1,vault,v2,hosted-submit',
    V1_OPERATOR_PARTY: '',
  };
  const auth = parseWithEnv(env);
  const readiness = createReadinessConfig(env, auth.serviceToken ?? undefined);
  assert.throws(
    () => assertMainnetConfigSafe(env, auth, readiness),
    (error) => {
      assert.match(error.message, /set PROXY_WALLET_LOGIN=true/);
      assert.match(error.message, /set PROXY_LOGIN_NETWORK=mainnet/);
      assert.match(error.message, /remove vault, v2, hosted-submit from PROXY_FEATURES/);
      assert.match(error.message, /set V1_OPERATOR_PARTY/);
      return true;
    },
  );
});

test('rejects an unknown feature name on MainNet', () => {
  const env = { ...validMainnetEnv(), PROXY_FEATURES: 'v1,teleport' };
  const auth = parseWithEnv(env);
  const readiness = createReadinessConfig(env, auth.serviceToken ?? undefined);
  assert.throws(() => assertMainnetConfigSafe(env, auth, readiness), /unknown feature "teleport"/);
});
