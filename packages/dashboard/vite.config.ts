/// <reference types="vitest" />
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const here = path.dirname(fileURLToPath(import.meta.url));

function mainnetEnvGuard(): Plugin {
  return {
    name: 'mainnet-env-guard',
    apply: 'build',
    configResolved(config) {
      const env = loadEnv(config.mode, config.envDir ?? here, 'VITE_');
      const merged = { ...env, ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('VITE_'))) };
      if ((merged['VITE_WALLET_NETWORK'] ?? '').toLowerCase() !== 'mainnet') return;
      const problems: string[] = [];
      for (const [key, value] of Object.entries(merged)) {
        if (typeof value === 'string' && /devnet|testnet|localhost|127\.0\.0\.1|ngrok/i.test(value)) {
          problems.push(`${key}=${value}`);
        }
      }
      if (merged['VITE_PROXY_AUTH'] !== 'wallet-session') problems.push('VITE_PROXY_AUTH must be wallet-session');
      if (merged['VITE_ALLOW_DEV_CREDENTIALS'] === 'true') problems.push('VITE_ALLOW_DEV_CREDENTIALS must not be true');
      if (merged['VITE_WALLET_GATEWAY_URL'] === undefined) problems.push('set VITE_WALLET_GATEWAY_URL (empty for no gateway)');
      if (problems.length > 0) {
        throw new Error(`Refusing MainNet build:\n- ${problems.join('\n- ')}`);
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), mainnetEnvGuard()],
  resolve: {
    alias: {
      // @canton-network/dapp-sdk declares @walletconnect/sign-client +
      // @walletconnect/types as OPTIONAL peerDependencies, but Vite's
      // dep-optimizer fails to resolve them anyway. Stub them so the
      // dev-credential smoke path works without WalletConnect.
      // See packages/dashboard/src/stubs/walletconnect-sign-client-stub.js
      '@walletconnect/sign-client': path.resolve(
        here,
        'src/stubs/walletconnect-sign-client-stub.js',
      ),
      '@walletconnect/types': path.resolve(
        here,
        'src/stubs/walletconnect-sign-client-stub.js',
      ),
    },
  },
  server: {
    port: 3000,
    // Accept proxied Host headers (e.g. a tunnel/ngrok public URL) for live demos.
    allowedHosts: true,
    // Proxy /api requests to the Canton Streams REST proxy in development.
    // The proxy server wraps the Node gRPC SDK (which cannot run in the browser).
    proxy: {
      '/api': {
        target: 'http://localhost:4000',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    // Do not ship original TypeScript to production by default —
    // sourcemaps disclose the full app source + internal structure.
    // Opt in for a debugging build with VITE_SOURCEMAP=true.
    sourcemap: process.env['VITE_SOURCEMAP'] === 'true',
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/test/**', 'src/main.tsx', 'src/**/*.d.ts'],
    },
  },
});
