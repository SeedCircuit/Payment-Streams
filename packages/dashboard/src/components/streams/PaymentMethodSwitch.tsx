import type { CSSProperties } from 'react';
import { useNavigate } from 'react-router';
import { Hand, ShieldCheck } from 'lucide-react';
import { useFeatures } from '../../hooks/useFeatures.js';

export type PaymentMethod = 'reserved' | 'approve';

const OPTIONS: ReadonlyArray<{
  readonly id: PaymentMethod;
  readonly route: string;
  readonly title: string;
  readonly detail: string;
  readonly Icon: typeof ShieldCheck;
}> = [
  {
    id: 'reserved',
    route: '/reserved/new',
    title: 'Reserve and pay automatically',
    detail:
      'Reserve the total in your wallet once. Each payment goes out on schedule with no approvals.',
    Icon: ShieldCheck,
  },
  {
    id: 'approve',
    route: '/v1/create',
    title: 'Approve each payment',
    detail: 'Nothing is reserved. You approve every payment from your wallet when it is due.',
    Icon: Hand,
  },
];

function optionStyle(selected: boolean): CSSProperties {
  return {
    display: 'grid',
    gridTemplateColumns: 'auto 1fr',
    gap: 10,
    alignItems: 'start',
    textAlign: 'left',
    padding: '12px 14px',
    borderRadius: 'var(--r-md)',
    border: `1px solid ${selected ? 'var(--accent)' : 'var(--line-2)'}`,
    background: selected ? 'var(--accent-soft)' : 'var(--bg-elev)',
    color: 'var(--fg-2)',
    cursor: selected ? 'default' : 'pointer',
    font: 'inherit',
  };
}

export function PaymentMethodSwitch({ method }: { readonly method: PaymentMethod }) {
  const navigate = useNavigate();
  const features = useFeatures();
  if (!features.isEnabled('distributions')) return null;
  return (
    <div
      role="radiogroup"
      aria-label="How payments are made"
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
        gap: 10,
        marginBottom: 18,
      }}
    >
      {OPTIONS.map(({ id, route, title, detail, Icon }) => {
        const selected = id === method;
        return (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => !selected && navigate(route)}
            style={optionStyle(selected)}
          >
            <Icon
              size={16}
              style={{ marginTop: 1, color: selected ? 'var(--accent)' : 'var(--fg-4)' }}
            />
            <span style={{ display: 'grid', gap: 3 }}>
              <span
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: 13,
                  color: 'var(--fg)',
                  fontWeight: 500,
                }}
              >
                {title}
                {id === 'reserved' && (
                  <span className="badge accent" style={{ fontSize: 10 }}>
                    Recommended
                  </span>
                )}
              </span>
              <span style={{ fontSize: 11.5, lineHeight: 1.5, color: 'var(--fg-3)' }}>
                {detail}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
