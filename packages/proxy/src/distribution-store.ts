import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';

interface StoreShape {
  activatedAt: Record<string, string>;
  names: Record<string, string>;
  replacements: Record<string, string>;
  holds: Record<string, true>;
  creates: Array<{ payer: string; at: number; streamId: string }>;
}

const CREATE_HISTORY_MS = 24 * 60 * 60 * 1000;

export class DistributionStore {
  private state: StoreShape = { activatedAt: {}, names: {}, replacements: {}, holds: {}, creates: [] };

  constructor(private readonly file: string | undefined) {
    if (file) acquireStateLock(file);
    if (file && existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<StoreShape>;
      this.state = {
        activatedAt: parsed.activatedAt ?? {},
        names: parsed.names ?? {},
        replacements: parsed.replacements ?? {},
        holds: parsed.holds ?? {},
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

  replacedBy(streamId: string): string | undefined {
    return this.state.replacements[streamId];
  }

  replaces(streamId: string): string | undefined {
    return Object.entries(this.state.replacements).find(([, next]) => next === streamId)?.[0];
  }

  setReplacement(previous: string, next: string): void {
    if (this.state.replacements[previous] === next) return;
    this.state.replacements[previous] = next;
    this.persist();
  }

  held(streamId: string): boolean {
    return this.state.holds[streamId] === true;
  }

  setHolds(streamIds: ReadonlyArray<string>, hold: boolean): void {
    let changed = false;
    for (const streamId of streamIds) {
      if (hold && !this.state.holds[streamId]) {
        this.state.holds[streamId] = true;
        changed = true;
      } else if (!hold && this.state.holds[streamId]) {
        delete this.state.holds[streamId];
        changed = true;
      }
    }
    if (changed) this.persist();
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

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function acquireStateLock(file: string): void {
  const lock = `${file}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lock, 'wx');
      writeSync(fd, String(process.pid));
      closeSync(fd);
      const release = () => {
        try {
          if (readFileSync(lock, 'utf8') === String(process.pid)) unlinkSync(lock);
        } catch {
          return;
        }
      };
      process.once('exit', release);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const holder = Number(readFileSync(lock, 'utf8'));
      if (Number.isInteger(holder) && holder > 0 && holder !== process.pid && processAlive(holder)) {
        throw new Error(
          `Distribution state ${file} is in use by process ${holder}; run a single proxy instance per state file`,
        );
      }
      unlinkSync(lock);
    }
  }
  throw new Error(`Could not lock distribution state ${file}`);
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
