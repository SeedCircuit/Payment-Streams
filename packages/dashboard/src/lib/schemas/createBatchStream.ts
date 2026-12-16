import Decimal from 'decimal.js';
import type { CreateBatchStreamParams } from '../../api/client.js';

export type PeriodUnit = 'minutes' | 'hours' | 'days' | 'weeks';

export interface BatchRecipientDraft {
  readonly party: string;
  readonly amount: string;
}

export interface BatchStreamDraft {
  readonly name?: string;
  readonly recipients: readonly BatchRecipientDraft[];
  readonly every: string;
  readonly unit: PeriodUnit;
  readonly start: string;
  readonly periods: string;
}

export interface BatchStreamAsset {
  readonly instrumentAdmin: string;
  readonly instrumentId: string;
  readonly decimals?: number;
}

export interface BatchStreamSummary {
  readonly periodSeconds: number;
  readonly periods: number;
  readonly perPeriod: Decimal;
  readonly totalLocked: Decimal;
  readonly firstPaymentAt: Date;
  readonly lastPaymentAt: Date;
  readonly perRecipientTotal: readonly Decimal[];
}

export type BatchStreamValidation =
  | {
      readonly ok: true;
      readonly summary: BatchStreamSummary;
      readonly request: Omit<CreateBatchStreamParams, 'idempotencyKey'>;
    }
  | { readonly ok: false; readonly errors: Readonly<Record<string, string>> };

function configuredMinPeriodSeconds(): number {
  const configured = Number(import.meta.env.VITE_BATCH_MIN_PERIOD_SECONDS ?? 300);
  return Number.isSafeInteger(configured) && configured >= 60 ? configured : 300;
}

function configuredMaxPeriods(): number {
  const configured = Number(import.meta.env.VITE_BATCH_MAX_PERIODS ?? 80);
  return Number.isSafeInteger(configured) && configured >= 1 ? configured : 80;
}

export function describePeriod(seconds: number): string {
  if (seconds % 86_400 === 0) return seconds === 86_400 ? '1 day' : `${seconds / 86_400} days`;
  if (seconds % 3_600 === 0) return seconds === 3_600 ? '1 hour' : `${seconds / 3_600} hours`;
  if (seconds % 60 === 0) return seconds === 60 ? '1 minute' : `${seconds / 60} minutes`;
  return `${seconds} seconds`;
}

export const BATCH_LIMITS = {
  maxNameLength: 80,
  maxRecipients: 25,
  maxPeriods: configuredMaxPeriods(),
  minPeriodSeconds: configuredMinPeriodSeconds(),
  maxPeriodSeconds: 31 * 86_400,
  startSkewMs: 5 * 60_000,
  maxStartAheadMs: 30 * 86_400_000,
} as const;

const PARTY_PATTERN = /^[^,\r\n\s]+::[0-9a-fA-F]{8,}$/;
const AMOUNT_PATTERN = /^\d+(\.\d+)?$/;
const UNIT_SECONDS: Record<PeriodUnit, number> = {
  minutes: 60,
  hours: 3_600,
  days: 86_400,
  weeks: 604_800,
};

export function periodSecondsOf(every: string, unit: PeriodUnit): number {
  const count = Number(every);
  return Number.isSafeInteger(count) && count > 0 ? count * UNIT_SECONDS[unit] : Number.NaN;
}

export function parseRecipientList(text: string): BatchRecipientDraft[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
    .map((line) => {
      const [party = '', amount = ''] = line.split(/[,\t;]/).map((part) => part.trim());
      return { party, amount };
    });
}

export function validateBatchStream(
  draft: BatchStreamDraft,
  payer: string,
  asset: BatchStreamAsset | undefined,
  now: Date,
): BatchStreamValidation {
  const errors: Record<string, string> = {};
  if (!asset) errors['asset'] = 'Choose an asset';
  const name = (draft.name ?? '').trim().replace(/\s+/g, ' ');
  if (name.length > BATCH_LIMITS.maxNameLength) {
    errors['name'] = `Keep the name to ${BATCH_LIMITS.maxNameLength} characters`;
  } else if (/[<>]/.test(name)) {
    errors['name'] = 'The name cannot contain < or >';
  }
  const decimals = Math.min(asset?.decimals ?? 10, 10);

  if (draft.recipients.length === 0) errors['recipients'] = 'Add at least one recipient';
  if (draft.recipients.length > BATCH_LIMITS.maxRecipients) {
    errors['recipients'] = `A batch can pay at most ${BATCH_LIMITS.maxRecipients} recipients`;
  }
  const seen = new Set<string>();
  const amounts: Decimal[] = [];
  draft.recipients.forEach((recipient, index) => {
    const party = recipient.party.trim();
    if (!PARTY_PATTERN.test(party)) {
      errors[`recipients.${index}.party`] = 'Enter a full party id (name::fingerprint)';
    } else if (party === payer) {
      errors[`recipients.${index}.party`] = 'You cannot pay yourself';
    } else if (seen.has(party)) {
      errors[`recipients.${index}.party`] = 'This party is already in the list';
    }
    seen.add(party);
    const amount = recipient.amount.trim();
    if (!AMOUNT_PATTERN.test(amount) || new Decimal(amount).lte(0)) {
      errors[`recipients.${index}.amount`] = 'Enter an amount greater than zero';
      amounts.push(new Decimal(0));
      return;
    }
    if (new Decimal(amount).decimalPlaces() > decimals) {
      errors[`recipients.${index}.amount`] = `Use at most ${decimals} decimal places`;
    }
    amounts.push(new Decimal(amount));
  });

  const periodSeconds = periodSecondsOf(draft.every, draft.unit);
  if (
    !Number.isFinite(periodSeconds) ||
    periodSeconds < BATCH_LIMITS.minPeriodSeconds ||
    periodSeconds > BATCH_LIMITS.maxPeriodSeconds
  ) {
    errors['period'] = `Pay every ${describePeriod(BATCH_LIMITS.minPeriodSeconds)} at the shortest and every ${describePeriod(BATCH_LIMITS.maxPeriodSeconds)} at the longest`;
  }
  const periods = Number(draft.periods);
  if (!Number.isSafeInteger(periods) || periods < 1 || periods > BATCH_LIMITS.maxPeriods) {
    errors['periods'] = `Choose between 1 and ${BATCH_LIMITS.maxPeriods} payments`;
  }
  const start = new Date(draft.start);
  if (!Number.isFinite(start.getTime())) {
    errors['start'] = 'Choose a start time';
  } else if (start.getTime() < now.getTime() - BATCH_LIMITS.startSkewMs) {
    errors['start'] = 'Start time is in the past';
  } else if (start.getTime() > now.getTime() + BATCH_LIMITS.maxStartAheadMs) {
    errors['start'] = 'Start within the next 30 days';
  }

  if (Object.keys(errors).length > 0 || !asset) return { ok: false, errors };

  const perPeriod = amounts.reduce((sum, amount) => sum.plus(amount), new Decimal(0));
  const periodMs = periodSeconds * 1000;
  const startMs = start.getTime();
  return {
    ok: true,
    summary: {
      periodSeconds,
      periods,
      perPeriod,
      totalLocked: perPeriod.times(periods),
      firstPaymentAt: new Date(startMs + periodMs),
      lastPaymentAt: new Date(startMs + periods * periodMs),
      perRecipientTotal: amounts.map((amount) => amount.times(periods)),
    },
    request: {
      ...(name ? { name } : {}),
      instrumentId: { admin: asset.instrumentAdmin, id: asset.instrumentId },
      periodSeconds,
      startTime: start.toISOString(),
      endTime: new Date(startMs + periods * periodMs).toISOString(),
      legs: draft.recipients.map((recipient, index) => ({
        receiver: { owner: recipient.party.trim() },
        rule: { type: 'fixed' as const, amountPerPeriod: amounts[index]!.toFixed() },
      })),
    },
  };
}
