import { useMemo, useState, type CSSProperties, type FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { ArrowLeft, ClipboardList, Plus, Trash2 } from 'lucide-react';
import { useAssets } from '../hooks/useAssets.js';
import { useCreateDistribution } from '../hooks/useDistributions.js';
import { useAuth } from '../store/auth.js';
import { displayName, fmtAmount, instrumentLabel } from '../lib/format.js';
import { PageHeader } from '../components/common/index.js';
import {
  BATCH_LIMITS,
  parseRecipientList,
  validateBatchStream,
  type BatchRecipientDraft,
  type PeriodUnit,
} from '../lib/schemas/createBatchStream.js';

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

const labelStyle: CSSProperties = {
  display: 'grid',
  gap: 6,
  fontSize: 12,
  color: 'var(--fg-2)',
};

const eyebrowStyle: CSSProperties = {
  fontSize: 10.5,
  textTransform: 'uppercase',
  letterSpacing: '0.08em',
  color: 'var(--fg-4)',
};

function toLocalDateTimeInput(value: Date): string {
  return new Date(value.getTime() - value.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function defaultStart(): string {
  const start = new Date(Date.now() + 10 * 60_000);
  start.setSeconds(0, 0);
  return toLocalDateTimeInput(start);
}

function newIdempotencyKey(): string {
  return `batch-${crypto.randomUUID()}`;
}

function formatWhen(value: Date): string {
  return value.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

interface PrefillState {
  readonly name?: string;
  readonly recipients?: readonly BatchRecipientDraft[];
  readonly assetKey?: string;
  readonly every?: string;
  readonly unit?: PeriodUnit;
  readonly periods?: string;
}

export function CreateBatchStreamPage() {
  const { party } = useAuth();
  const navigate = useNavigate();
  const prefill = (useLocation().state ?? {}) as PrefillState;
  const assets = useAssets();
  const create = useCreateDistribution();

  const [name, setName] = useState(prefill.name ?? '');
  const [assetKey, setAssetKey] = useState(prefill.assetKey ?? '');
  const [recipients, setRecipients] = useState<BatchRecipientDraft[]>(
    prefill.recipients?.length ? [...prefill.recipients] : [{ party: '', amount: '' }],
  );
  const [every, setEvery] = useState(prefill.every ?? '1');
  const [unit, setUnit] = useState<PeriodUnit>(prefill.unit ?? 'weeks');
  const [start, setStart] = useState(defaultStart);
  const [periods, setPeriods] = useState(prefill.periods ?? '6');
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [idempotencyKey] = useState(newIdempotencyKey);

  const assetList = assets.data ?? [];
  const asset = assetList.find((a) => a.key === assetKey) ?? assetList[0];
  const unitLabel = asset ? instrumentLabel(asset.instrumentId) : '';

  const validation = useMemo(
    () =>
      validateBatchStream(
        { name, recipients, every, unit, start, periods },
        party ?? '',
        asset,
        new Date(),
      ),
    [name, recipients, every, unit, start, periods, party, asset],
  );
  const errors = validation.ok ? {} : validation.errors;
  const showError = (key: string) => (submitted ? errors[key] : undefined);

  const updateRecipient = (index: number, patch: Partial<BatchRecipientDraft>) =>
    setRecipients((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));

  const applyPaste = () => {
    const parsed = parseRecipientList(pasteText);
    if (parsed.length === 0) return;
    setRecipients((rows) => {
      const kept = rows.filter((row) => row.party.trim() || row.amount.trim());
      return [...kept, ...parsed].slice(0, BATCH_LIMITS.maxRecipients);
    });
    setPasteText('');
    setPasteOpen(false);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (!validation.ok) return;
    try {
      const result = await create.mutateAsync({ ...validation.request, idempotencyKey });
      navigate(`/distributions?stream=${encodeURIComponent(result.streamId)}&fund=1`);
    } catch {
      return;
    }
  };

  return (
    <div style={{ paddingTop: 28, maxWidth: 980 }}>
      <button
        className="btn btn-ghost"
        style={{ marginBottom: 10 }}
        onClick={() => navigate('/distributions')}
        type="button"
      >
        <ArrowLeft size={14} /> Batch streams
      </button>
      <PageHeader
        title="New batch stream"
        subtitle="Pay a fixed amount to each recipient every period. The total is reserved in your own wallet and released in steps."
      />

      <form
        onSubmit={submit}
        style={{ display: 'flex', flexWrap: 'wrap', gap: 18, alignItems: 'flex-start' }}
      >
        <div style={{ display: 'grid', gap: 18, flex: '1 1 480px', minWidth: 0 }}>
          <section className="card" style={{ padding: 20, display: 'grid', gap: 14 }}>
            <div style={eyebrowStyle}>Payer and asset</div>
            <label style={labelStyle}>
              Batch name
              <input
                style={inputStyle}
                value={name}
                maxLength={BATCH_LIMITS.maxNameLength}
                placeholder="December engineering payroll"
                onChange={(event) => setName(event.target.value)}
              />
              {showError('name') && <FieldError text={showError('name')!} />}
            </label>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
              <label style={labelStyle}>
                Paid from
                <input style={{ ...inputStyle, color: 'var(--fg-3)' }} value={party ?? ''} readOnly title={party ?? ''} />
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
          </section>

          <section className="card" style={{ padding: 20, display: 'grid', gap: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={eyebrowStyle}>
                Recipients · {recipients.length} of {BATCH_LIMITS.maxRecipients}
              </div>
              <button className="btn btn-ghost" type="button" onClick={() => setPasteOpen((open) => !open)}>
                <ClipboardList size={14} /> Paste a list
              </button>
            </div>
            {pasteOpen && (
              <div style={{ display: 'grid', gap: 8 }}>
                <textarea
                  style={{ ...inputStyle, minHeight: 110, fontFamily: 'var(--font-mono)', fontSize: 12 }}
                  placeholder={'party::1220…, 250\nparty::1220…, 175.5'}
                  value={pasteText}
                  onChange={(event) => setPasteText(event.target.value)}
                />
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, color: 'var(--fg-4)' }}>
                  <span>One recipient per line: party, amount per period</span>
                  <button className="btn btn-secondary" type="button" onClick={applyPaste}>
                    Add to list
                  </button>
                </div>
              </div>
            )}
            {showError('recipients') && <FieldError text={showError('recipients')!} />}
            <div style={{ display: 'grid', gap: 8 }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(96px, 150px) 34px', gap: 8, fontSize: 11, color: 'var(--fg-4)' }}>
                <span>Party</span>
                <span>Amount per period</span>
                <span />
              </div>
              {recipients.map((recipient, index) => (
                <div key={index} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(96px, 150px) 34px', gap: 8, alignItems: 'start' }}>
                  <div style={{ display: 'grid', gap: 4 }}>
                    <input
                      style={{ ...inputStyle, fontFamily: 'var(--font-mono)', fontSize: 12 }}
                      placeholder="name::1220…"
                      value={recipient.party}
                      onChange={(event) => updateRecipient(index, { party: event.target.value })}
                      aria-label={`Recipient ${index + 1} party`}
                    />
                    {showError(`recipients.${index}.party`) && (
                      <FieldError text={showError(`recipients.${index}.party`)!} />
                    )}
                  </div>
                  <div style={{ display: 'grid', gap: 4 }}>
                    <input
                      style={{ ...inputStyle, fontVariantNumeric: 'tabular-nums' }}
                      inputMode="decimal"
                      placeholder="0.00"
                      value={recipient.amount}
                      onChange={(event) => updateRecipient(index, { amount: event.target.value })}
                      aria-label={`Recipient ${index + 1} amount per period`}
                    />
                    {showError(`recipients.${index}.amount`) && (
                      <FieldError text={showError(`recipients.${index}.amount`)!} />
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ padding: 8 }}
                    disabled={recipients.length === 1}
                    onClick={() => setRecipients((rows) => rows.filter((_, i) => i !== index))}
                    aria-label={`Remove recipient ${index + 1}`}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>
            <div>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={recipients.length >= BATCH_LIMITS.maxRecipients}
                onClick={() => setRecipients((rows) => [...rows, { party: '', amount: '' }])}
              >
                <Plus size={14} /> Add recipient
              </button>
            </div>
          </section>

          <section className="card" style={{ padding: 20, display: 'grid', gap: 14 }}>
            <div style={eyebrowStyle}>Schedule</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: 12, alignItems: 'end' }}>
              <label style={labelStyle}>
                Pay every
                <input style={inputStyle} inputMode="numeric" value={every} onChange={(event) => setEvery(event.target.value)} />
              </label>
              <label style={labelStyle}>
                &nbsp;
                <select style={inputStyle} value={unit} onChange={(event) => setUnit(event.target.value as PeriodUnit)}>
                  <option value="minutes">minutes</option>
                  <option value="hours">hours</option>
                  <option value="days">days</option>
                  <option value="weeks">weeks</option>
                </select>
              </label>
              <label style={labelStyle}>
                Starts
                <input style={inputStyle} type="datetime-local" value={start} onChange={(event) => setStart(event.target.value)} />
              </label>
              <label style={labelStyle}>
                Payments
                <input style={inputStyle} inputMode="numeric" value={periods} onChange={(event) => setPeriods(event.target.value)} />
              </label>
            </div>
            {(showError('period') || showError('start') || showError('periods')) && (
              <div style={{ display: 'grid', gap: 4 }}>
                {['period', 'start', 'periods'].map((key) =>
                  showError(key) ? <FieldError key={key} text={showError(key)!} /> : null,
                )}
              </div>
            )}
          </section>
        </div>

        <aside className="card" style={{ padding: 20, display: 'grid', gap: 14, position: 'sticky', top: 20, flex: '1 1 260px', maxWidth: 380, minWidth: 0 }}>
          <div style={eyebrowStyle}>Review</div>
          {validation.ok ? (
            <>
              <div>
                <div style={{ fontSize: 11.5, color: 'var(--fg-4)' }}>Total reserved in your wallet</div>
                <div className="mono" style={{ fontSize: 22, color: 'var(--fg)', marginTop: 4 }}>
                  {fmtAmount(validation.summary.totalLocked.toFixed())} {unitLabel}
                </div>
              </div>
              <SummaryRow label="Per period" value={`${fmtAmount(validation.summary.perPeriod.toFixed())} ${unitLabel}`} />
              <SummaryRow label="Payments" value={String(validation.summary.periods)} />
              <SummaryRow label="First payment" value={formatWhen(validation.summary.firstPaymentAt)} />
              <SummaryRow label="Last payment" value={formatWhen(validation.summary.lastPaymentAt)} />
              <SummaryRow
                label="Runs for"
                value={formatSpan(validation.summary.periodSeconds * validation.summary.periods)}
              />
              <div style={{ borderTop: '1px solid var(--line)', paddingTop: 12, display: 'grid', gap: 6 }}>
                {recipients.map((recipient, index) => (
                  <SummaryRow
                    key={index}
                    label={displayName(recipient.party.trim())}
                    value={`${fmtAmount(validation.summary.perRecipientTotal[index]!.toFixed())} ${unitLabel}`}
                  />
                ))}
              </div>
            </>
          ) : (
            <p style={{ margin: 0, fontSize: 12.5, color: 'var(--fg-3)' }}>
              Add recipients and a schedule to see the total.
            </p>
          )}
          <ul style={{ margin: 0, paddingLeft: 16, fontSize: 11.5, lineHeight: 1.6, color: 'var(--fg-3)' }}>
            <li>Payments are released in steps at the end of each period, not continuously.</li>
            <li>Each recipient authorizes receipt once after you fund. You get an invite link for each.</li>
            <li>You can cancel at any time; whatever has not been paid returns to your wallet.</li>
          </ul>
          {create.isError && <FieldError text={(create.error as Error).message} />}
          <button className="btn btn-primary" type="submit" disabled={create.isPending || !party}>
            {create.isPending ? 'Creating…' : 'Create batch stream'}
          </button>
          <p style={{ margin: 0, fontSize: 11, color: 'var(--fg-4)' }}>
            Creating does not move funds. You fund it from your wallet on the next screen.
          </p>
        </aside>
      </form>
    </div>
  );
}

export function formatSpan(seconds: number): string {
  const days = seconds / 86_400;
  if (days >= 1) return `${Number.isInteger(days) ? days : days.toFixed(1)} days`;
  const hours = seconds / 3_600;
  if (hours >= 1) return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} hours`;
  return `${Math.round(seconds / 60)} minutes`;
}

function SummaryRow({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 12.5 }}>
      <span style={{ color: 'var(--fg-3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {label}
      </span>
      <span className="mono" style={{ color: 'var(--fg)', whiteSpace: 'nowrap' }}>
        {value}
      </span>
    </div>
  );
}

function FieldError({ text }: { readonly text: string }) {
  return <span style={{ fontSize: 11.5, color: 'var(--danger)' }}>{text}</span>;
}
