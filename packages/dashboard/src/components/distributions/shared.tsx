import type { CSSProperties } from 'react';
import Decimal from 'decimal.js';
import type { SupportedAsset } from '../../api/client.js';
import { useCantonCoinBalance } from '../../hooks/useCantonCoinBalance.js';
import { useAssetBalance } from '../../hooks/useAssetBalance.js';
import { fmtAmount, instrumentLabel } from '../../lib/format.js';

export const inputStyle: CSSProperties = {
  width: '100%',
  background: 'var(--bg-elev)',
  border: '1px solid var(--line-2)',
  borderRadius: 'var(--r-sm)',
  padding: '9px 11px',
  fontSize: 13,
  color: 'var(--fg)',
  outline: 'none',
};

export const eyebrowStyle: CSSProperties = {
  fontSize: 10.5,
  textTransform: 'uppercase',
  letterSpacing: '0.08em',
  color: 'var(--fg-4)',
};

export const labelStyle: CSSProperties = {
  display: 'grid',
  gap: 6,
  marginBottom: 13,
  fontSize: 12,
  color: 'var(--fg-2)',
};

export function trim(value: Decimal): string {
  return fmtAmount(value.toFixed());
}

export function formatWhen(value: string | Date): string {
  return new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function inviteUrl(streamId: string): string {
  return `${window.location.origin}/distributions/invite/${encodeURIComponent(streamId)}`;
}

export function toLocalDateTimeInput(value: Date): string {
  return new Date(value.getTime() - value.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function findAsset(
  assets: readonly SupportedAsset[] | undefined,
  instrumentId: { readonly admin: string; readonly id: string },
): SupportedAsset | undefined {
  return assets?.find(
    (asset) => asset.instrumentAdmin === instrumentId.admin && asset.instrumentId === instrumentId.id,
  );
}

export function FundingBalance({
  party,
  instrumentId,
  asset,
  reserving,
  canTopUpLater = true,
}: {
  readonly party: string | undefined;
  readonly instrumentId: { readonly admin: string; readonly id: string };
  readonly asset: SupportedAsset | undefined;
  readonly reserving: Decimal;
  readonly canTopUpLater?: boolean;
}) {
  const isCc = instrumentId.id === 'Amulet';
  const cc = useCantonCoinBalance();
  const other = useAssetBalance(
    party,
    isCc
      ? undefined
      : {
          id: instrumentId.id,
          admin: instrumentId.admin,
          ...(asset?.holdingTemplateId ? { holdingTemplateId: asset.holdingTemplateId } : {}),
        },
  );
  const balance = isCc ? cc : other;
  const unit = instrumentLabel(instrumentId.id);
  const available = balance.display === null ? null : new Decimal(balance.display);
  const remaining = available?.minus(reserving);
  const row = (label: string, value: string, color = 'var(--fg-2)') => (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, marginBottom: 7, color }}>
      <span>{label}</span>
      <span className="mono">{value}</span>
    </div>
  );
  return (
    <div style={{ marginBottom: 12, paddingBottom: 10, borderBottom: '1px solid var(--line)' }}>
      {row(
        'Available in your wallet',
        available ? `${trim(available)} ${unit}` : balance.isLoading ? 'Checking…' : 'Not available',
      )}
      {row('Reserved for these payments', `${trim(reserving)} ${unit}`, 'var(--fg)')}
      {row('Transaction fees', 'Shown by your wallet')}
      {remaining &&
        row(
          'Left after reserving',
          `${trim(remaining)} ${unit}`,
          remaining.isNegative() ? 'var(--danger)' : 'var(--fg-2)',
        )}
      {remaining?.isNegative() && (
        <p style={{ margin: '4px 0 0', color: 'var(--danger)', fontSize: 11.5 }}>
          {canTopUpLater
            ? `Your wallet does not hold enough ${unit} for this many payments. Fund fewer payments now and the rest later.`
            : `Your wallet does not hold enough ${unit} for this many payments. Add ${unit} to your wallet, or fund fewer payments and the batch ends after those.`}
        </p>
      )}
    </div>
  );
}

export function Metric({
  label,
  value,
  emphasis = false,
  mono = true,
}: {
  readonly label: string;
  readonly value: string;
  readonly emphasis?: boolean;
  readonly mono?: boolean;
}) {
  return (
    <div
      style={{
        padding: 11,
        borderRadius: 10,
        background: emphasis ? 'var(--accent-soft)' : 'var(--card-2)',
      }}
    >
      <div style={{ fontSize: 10.5, color: emphasis ? 'var(--fg-2)' : 'var(--fg-3)', marginBottom: 4 }}>{label}</div>
      <div
        className={mono ? 'mono' : undefined}
        style={{
          fontSize: emphasis ? 14.5 : 13,
          fontWeight: emphasis ? 600 : undefined,
          color: 'var(--fg)',
          fontVariantNumeric: 'tabular-nums',
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        {value}
      </div>
    </div>
  );
}

export function StatusChip({ label, tone }: { readonly label: string; readonly tone: 'good' | 'muted' | 'warn' | 'danger' }) {
  const palette: Record<typeof tone, CSSProperties> = {
    good: { color: 'var(--success, var(--accent))', background: 'var(--accent-soft)', border: 'none' },
    muted: { color: 'var(--fg-3)', background: 'transparent', border: '1px solid var(--line-2)' },
    warn: { color: 'var(--warn)', background: 'var(--warn-soft)', border: 'none' },
    danger: { color: 'var(--danger)', background: 'var(--danger-soft)', border: 'none' },
  };
  return (
    <span style={{ fontSize: 11, padding: '2px 8px', borderRadius: 999, whiteSpace: 'nowrap', ...palette[tone] }}>
      {label}
    </span>
  );
}
