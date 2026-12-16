import { useMemo, useState, type CSSProperties, type FormEvent } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { useAssets } from '../hooks/useAssets.js';
import { useCreateDistribution } from '../hooks/useDistributions.js';
import { useAuth } from '../store/auth.js';
import { displayName, fmtAmount, instrumentLabel } from '../lib/format.js';
import { PageHeader } from '../components/common/index.js';
import { PaymentMethodSwitch } from '../components/streams/PaymentMethodSwitch.js';
import { LaneSwitch } from '../components/streams/LaneSwitch.js';
import {
  BATCH_LIMITS,
  validateBatchStream,
  type PeriodUnit,
} from '../lib/schemas/createBatchStream.js';
import { formatSpan } from '../lib/distributionSchedule.js';
import { formatWhen, toLocalDateTimeInput } from '../components/distributions/shared.js';

const inputStyle: CSSProperties = {
  width: '100%',
  background: 'var(--bg-elev)',
  border: '1px solid var(--line-2)',
  borderRadius: 'var(--r-sm)',
  padding: '9px 11px',
  fontSize: 13,
  color: 'var(--fg)',
  outline: 'none',
};

const labelStyle: CSSProperties = { display: 'grid', gap: 6, fontSize: 12, color: 'var(--fg-2)' };

const eyebrowStyle: CSSProperties = {
  fontSize: 10.5,
  textTransform: 'uppercase',
  letterSpacing: '0.08em',
  color: 'var(--fg-4)',
};

const NEXT_STEPS = [
  'You reserve the total from your wallet. It stays in your wallet, locked for these payments.',
  'You send the recipient a link. They authorize receipt once with their wallet.',
  'Each payment goes out on schedule. Pause or stop at any time; anything not yet paid comes back to you.',
];

function defaultStart(): string {
  const start = new Date(Date.now() + 10 * 60_000);
  start.setSeconds(0, 0);
  return toLocalDateTimeInput(start);
}

export function CreateReservedStreamPage() {
  const { party } = useAuth();
  const navigate = useNavigate();
  const assets = useAssets();
  const create = useCreateDistribution();

  const location = useLocation();
  const [query] = useSearchParams();
  const [recipient, setRecipient] = useState(
    () =>
      (location.state as { recipient?: string } | null)?.recipient ?? query.get('recipient') ?? '',
  );
  const [amount, setAmount] = useState('');
  const [assetKey, setAssetKey] = useState('');
  const [label, setLabel] = useState('');
  const [every, setEvery] = useState('1');
  const [unit, setUnit] = useState<PeriodUnit>('weeks');
  const [start, setStart] = useState(defaultStart);
  const [periods, setPeriods] = useState('4');
  const [submitted, setSubmitted] = useState(false);
  const [idempotencyKey] = useState(() => `stream-${crypto.randomUUID()}`);

  const assetList = assets.data ?? [];
  const asset = assetList.find((option) => option.key === assetKey) ?? assetList[0];
  const unitLabel = asset ? instrumentLabel(asset.instrumentId) : '';

  const validation = useMemo(
    () =>
      validateBatchStream(
        { name: label, recipients: [{ party: recipient, amount }], every, unit, start, periods },
        party ?? '',
        asset,
        new Date(),
      ),
    [label, recipient, amount, every, unit, start, periods, party, asset],
  );
  const errors = validation.ok ? {} : validation.errors;
  const showError = (key: string) => (submitted ? errors[key] : undefined);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (!validation.ok) return;
    try {
      const result = await create.mutateAsync({
        ...validation.request,
        idempotencyKey,
        kind: 'stream',
      });
      navigate(`/reserved/${encodeURIComponent(result.batchId ?? result.streamId)}?fund=1`);
    } catch {
      return;
    }
  };

  return (
    <div style={{ paddingTop: 28, maxWidth: 980 }}>
      <PageHeader
        title="Create a stream"
        subtitle="Pay someone a fixed amount on a schedule."
        actions={<LaneSwitch lane="v1" kind="create" />}
      />
      <PaymentMethodSwitch method="reserved" />

      <form
        onSubmit={submit}
        style={{ display: 'flex', flexWrap: 'wrap', gap: 18, alignItems: 'flex-start' }}
      >
        <div style={{ display: 'grid', gap: 18, flex: '1 1 480px', minWidth: 0 }}>
          <section className="card" style={{ padding: 20, display: 'grid', gap: 14 }}>
            <div style={eyebrowStyle}>Recipient and amount</div>
            <label style={labelStyle}>
              Pay to
              <input
                style={{ ...inputStyle, fontFamily: 'var(--font-mono)', fontSize: 12 }}
                placeholder="name::1220…"
                value={recipient}
                onChange={(event) => setRecipient(event.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
              {showError('recipients.0.party') && (
                <FieldError text={showError('recipients.0.party')!} />
              )}
            </label>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'minmax(0, 1fr) minmax(120px, 180px)',
                gap: 12,
              }}
            >
              <label style={labelStyle}>
                Amount per payment
                <input
                  style={{ ...inputStyle, fontVariantNumeric: 'tabular-nums' }}
                  inputMode="decimal"
                  placeholder="0.00"
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                />
                {showError('recipients.0.amount') && (
                  <FieldError text={showError('recipients.0.amount')!} />
                )}
              </label>
              <label style={labelStyle}>
                Asset
                <select
                  style={inputStyle}
                  value={asset?.key ?? ''}
                  onChange={(event) => setAssetKey(event.target.value)}
                >
                  {assetList.map((option) => (
                    <option key={option.key} value={option.key}>
                      {option.displayName}
                    </option>
                  ))}
                </select>
                {showError('asset') && <FieldError text={showError('asset')!} />}
              </label>
            </div>
            <label style={labelStyle}>
              <span>
                Label{' '}
                <span style={{ color: 'var(--fg-4)' }}>(optional, shown to the recipient)</span>
              </span>
              <input
                style={inputStyle}
                value={label}
                maxLength={BATCH_LIMITS.maxNameLength}
                placeholder="Design retainer"
                onChange={(event) => setLabel(event.target.value)}
              />
              {showError('name') && <FieldError text={showError('name')!} />}
            </label>
          </section>

          <section className="card" style={{ padding: 20, display: 'grid', gap: 14 }}>
            <div style={eyebrowStyle}>Schedule</div>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
                gap: 12,
                alignItems: 'end',
              }}
            >
              <label style={labelStyle}>
                Pay every
                <span
                  style={{ display: 'grid', gridTemplateColumns: 'minmax(56px, 80px) 1fr', gap: 8 }}
                >
                  <input
                    style={inputStyle}
                    inputMode="numeric"
                    aria-label="Number of periods between payments"
                    value={every}
                    onChange={(event) => setEvery(event.target.value)}
                  />
                  <select
                    style={inputStyle}
                    aria-label="Period unit"
                    value={unit}
                    onChange={(event) => setUnit(event.target.value as PeriodUnit)}
                  >
                    <option value="minutes">minutes</option>
                    <option value="hours">hours</option>
                    <option value="days">days</option>
                    <option value="weeks">weeks</option>
                  </select>
                </span>
              </label>
              <label style={labelStyle}>
                Number of payments
                <input
                  style={inputStyle}
                  inputMode="numeric"
                  value={periods}
                  onChange={(event) => setPeriods(event.target.value)}
                />
              </label>
              <label style={labelStyle}>
                Starts
                <input
                  style={inputStyle}
                  type="datetime-local"
                  value={start}
                  onChange={(event) => setStart(event.target.value)}
                />
              </label>
            </div>
            {(showError('period') || showError('start') || showError('periods')) && (
              <div style={{ display: 'grid', gap: 4 }}>
                {['period', 'start', 'periods'].map((key) =>
                  showError(key) ? <FieldError key={key} text={showError(key)!} /> : null,
                )}
              </div>
            )}
            <p style={{ margin: 0, fontSize: 11.5, color: 'var(--fg-4)' }}>
              Each payment is made at the end of its period, so the first one arrives one period
              after the start. A stream has up to {BATCH_LIMITS.maxPeriods} payments; for a longer
              stream, pay daily or weekly. The whole schedule is reserved up front.
            </p>
          </section>
        </div>

        <aside
          className="card"
          style={{
            padding: 20,
            display: 'grid',
            gap: 14,
            position: 'sticky',
            top: 20,
            flex: '1 1 260px',
            maxWidth: 380,
            minWidth: 0,
          }}
        >
          <div style={eyebrowStyle}>Review</div>
          {validation.ok ? (
            <>
              <div>
                <div style={{ fontSize: 11.5, color: 'var(--fg-4)' }}>Reserved in your wallet</div>
                <div className="mono" style={{ fontSize: 22, color: 'var(--fg)', marginTop: 4 }}>
                  {fmtAmount(validation.summary.totalLocked.toFixed())} {unitLabel}
                </div>
              </div>
              <SummaryRow label="To" value={displayName(recipient.trim())} />
              <SummaryRow
                label="Each payment"
                value={`${fmtAmount(validation.summary.perPeriod.toFixed())} ${unitLabel}`}
              />
              <SummaryRow label="Payments" value={String(validation.summary.periods)} />
              <SummaryRow
                label="First payment"
                value={formatWhen(validation.summary.firstPaymentAt)}
              />
              <SummaryRow
                label="Last payment"
                value={formatWhen(validation.summary.lastPaymentAt)}
              />
              <SummaryRow
                label="Runs for"
                value={formatSpan(validation.summary.periodSeconds * validation.summary.periods)}
              />
            </>
          ) : (
            <p style={{ margin: 0, fontSize: 12.5, color: 'var(--fg-3)' }}>
              Add a recipient, an amount and a schedule to see the total.
            </p>
          )}
          <div style={{ borderTop: '1px solid var(--line)', paddingTop: 12 }}>
            <div style={{ ...eyebrowStyle, marginBottom: 8 }}>What happens next</div>
            <ol
              style={{
                margin: 0,
                padding: 0,
                listStyle: 'none',
                fontSize: 11.5,
                lineHeight: 1.55,
                color: 'var(--fg-3)',
                display: 'grid',
                gap: 8,
              }}
            >
              {NEXT_STEPS.map((step, index) => (
                <li
                  key={index}
                  style={{ display: 'grid', gridTemplateColumns: '18px 1fr', gap: 8 }}
                >
                  <span
                    aria-hidden="true"
                    className="mono"
                    style={{
                      width: 18,
                      height: 18,
                      borderRadius: 999,
                      background: 'var(--card-2)',
                      color: 'var(--fg-2)',
                      fontSize: 10,
                      display: 'grid',
                      placeItems: 'center',
                    }}
                  >
                    {index + 1}
                  </span>
                  <span>{step}</span>
                </li>
              ))}
            </ol>
          </div>
          {create.isError && <FieldError text={(create.error as Error).message} />}
          <button className="btn btn-primary" type="submit" disabled={create.isPending || !party}>
            {create.isPending ? 'Creating…' : 'Create stream'}
          </button>
          <p style={{ margin: 0, fontSize: 11, color: 'var(--fg-4)' }}>
            Creating does not move funds. You reserve them from your wallet on the next screen.
          </p>
        </aside>
      </form>
    </div>
  );
}

function SummaryRow({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 12.5 }}>
      <span style={{ color: 'var(--fg-3)' }}>{label}</span>
      <span
        className="mono"
        title={value}
        style={{
          color: 'var(--fg)',
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        {value}
      </span>
    </div>
  );
}

function FieldError({ text }: { readonly text: string }) {
  return <span style={{ fontSize: 11.5, color: 'var(--danger)' }}>{text}</span>;
}
