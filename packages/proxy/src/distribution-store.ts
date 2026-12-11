import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

interface StoreShape {
  activatedAt: Record<string, string>;
  names: Record<string, string>;
  creates: Array<{ payer: string; at: number; streamId: string }>;
}

const CREATE_HISTORY_MS = 24 * 60 * 60 * 1000;

export class DistributionStore {
  private state: StoreShape = { activatedAt: {}, names: {}, creates: [] };

  constructor(private readonly file: string | undefined) {
    if (file && existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<StoreShape>;
      this.state = {
        activatedAt: parsed.activatedAt ?? {},
        names: parsed.names ?? {},
        creates: Array.isArray(parsed.creates) ? parsed.creates : [],
      };
    }
  }

  activatedAt(streamId: string): string | undefined {
    return this.state.activatedAt[streamId];
  }

  markActivated(streamId: string, at: Date): void {
    if (this.state.activatedAt[streamId]) return;
    this.state.activatedAt[streamId] = at.toISOString();
    this.persist();
  }

  name(streamId: string): string | undefined {
    return this.state.names[streamId];
  }

  setName(streamId: string, name: string): void {
    if (this.state.names[streamId] === name) return;
    this.state.names[streamId] = name;
    this.persist();
  }

  recordCreate(payer: string, streamId: string, at: Date): void {
    this.prune(at.getTime());
    this.state.creates.push({ payer, at: at.getTime(), streamId });
    this.persist();
  }

  createsSince(sinceMs: number, payer?: string): number {
    return this.state.creates.filter(
      (entry) => entry.at >= sinceMs && (payer === undefined || entry.payer === payer),
    ).length;
  }

  private prune(nowMs: number): void {
    this.state.creates = this.state.creates.filter((entry) => entry.at >= nowMs - CREATE_HISTORY_MS);
  }

  private persist(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state));
    renameSync(tmp, this.file);
  }
}

export function loadIntegratorRegistry(file: string | undefined): Map<string, string> {
  const byParty = new Map<string, string>();
  if (!file) return byParty;
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
    apps?: Record<string, { parties?: string[] }>;
  };
  for (const [appId, info] of Object.entries(parsed.apps ?? {})) {
    for (const party of info.parties ?? []) byParty.set(party, appId);
  }
  return byParty;
}
