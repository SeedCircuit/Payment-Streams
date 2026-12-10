import { readFileSync, statSync } from 'node:fs';

interface CachedToken {
  path: string;
  mtimeMs: number;
  size: number;
  token: string;
}

let cached: CachedToken | null = null;

export function readTokenFile(path: string): string {
  const stat = statSync(path);
  if (cached && cached.path === path && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.token;
  }
  const token = readFileSync(path, 'utf8').trim();
  if (!token) throw new Error(`Ledger token file ${path} is empty`);
  cached = { path, mtimeMs: stat.mtimeMs, size: stat.size, token };
  return token;
}

export function ledgerTokenFile(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return String(env['CANTON_LEDGER_TOKEN_FILE'] ?? '').trim() || undefined;
}

export function resolveLedgerToken(
  fallback?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const file = ledgerTokenFile(env);
  if (file) return readTokenFile(file);
  return String(fallback ?? '').trim() || undefined;
}
