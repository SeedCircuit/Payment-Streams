import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import Decimal from 'decimal.js';
import { Check, Copy, Pause, Play, WalletCards, XCircle } from 'lucide-react';
import type { DistributionRecord } from '../../api/client.js';
import {
  useCancelBatch,
  useFundBatch,
  usePauseDistribution,
  useResumeDistribution,
} from '../../hooks/useDistributions.js';
import { useAssets } from '../../hooks/useAssets.js';
import { displayName, instrumentLabel } from '../../lib/format.js';
import {
  batchStatus,
  memberAmount,
  memberStatus,
  scheduledStart,
  startsIn,
  type BatchGroup,
} from '../../lib/batchGroups.js';
import {
  cadence,
  defaultPeriodsToFund,
  nextPayment,
  scheduledPeriods,
  suggestedFundingDeadline,
} from '../../lib/distributionSchedule.js';
import { Modal } from '../common/index.js';
import { StatusBadge } from '../primitives/StatusBadge.js';
import { useNow } from '../primitives/useNow.js';
import {
  FundingBalance,
  Metric,
  eyebrowStyle,
  findAsset,
  formatWhen,
  inputStyle,
  inviteUrl,
  labelStyle,
  toLocalDateTimeInput,
  trim,
} from '../distributions/shared.js';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function streamBadge(record: DistributionRecord, now: number): string {
  const status = memberStatus(record);
  if (status === 'AwaitingFunding') return 'Awaiting funding';
  if (status === 'AwaitingAuthorization') return 'Awaiting recipient';
  if (status === 'Active') return Date.parse(record.startTime) > now ? 'Scheduled' : 'Active';
  if (status === 'Paused') return 'Paused';
  if (status === 'Finished') return 'Completed';
  return 'Cancelled';
}

function NextStep({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <div
      style={{
        display: 'grid',
        gap: 10,
        padding: 14,
        borderRadius: 'var(--r-md)',
        border: '1px solid var(--accent)',
        background: 'var(--accent-soft)',
        fontSize: 12.5,
        lineHeight: 1.55,
        color: 'var(--fg-2)',
      }}
    >
      <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--fg)' }}>{title}</div>
      {children}
    </div>
  );
}

export function ReservedStreamCard({
  stream,
  party,
  autoFund,
  onAutoFundConsumed,
}: {
  readonly stream: BatchGroup;
  readonly party: string | null;
  readonly autoFund: boolean;
  readonly onAutoFundConsumed: () => void;
}) {
  const assets = useAssets();
  const fund = useFundBatch();
  const pause = usePauseDistribution();
  const resume = useResumeDistribution();
  const cancel = useCancelBatch();
  const now = useNow(15_000);

  const [fundingOpen, setFundingOpen] = useState(false);
  const [periods, setPeriods] = useState('1');
  const [deadline, setDeadline] = useState('');
  const [fundMessage, setFundMessage] = useState<string | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const record = stream.members.find((member) => !member.replacedBy) ?? stream.members[0]!;
  const recipient = record.legs[0]?.receiver.owner ?? '';
  const unit = instrumentLabel(record.instrumentId.id);
  const asset = findAsset(assets.data, record.instrumentId);
  const status = batchStatus(stream.members);
  const state = memberStatus(record);
  const startsAt = status === 'Active' ? scheduledStart(stream.members, now) : undefined;
  const closed = status === 'Finished' || status === 'Cancelled';
  const scheduled = scheduledPeriods(record) ?? 0;
  const amount = memberAmount(record);
  const paid = new Decimal(record.totalGrossSettled ?? 0);
  const reserved = Decimal.max(0, new Decimal(record.totalFunded ?? 0).minus(paid));
  const progress = scheduled > 0 ? Math.min(1, record.settlementCount / scheduled) : 0;
  const next = state === 'Active' ? nextPayment(record) : undefined;
  const link = inviteUrl(record.streamId);

  const openFunding = () => {
    const count = defaultPeriodsToFund(record);
    setPeriods(String(count));
    setDeadline(toLocalDateTimeInput(suggestedFundingDeadline(record, count)));
    setFundMessage(null);
    fund.reset();
    setFundingOpen(true);
  };

  useEffect(() => {
    if (!autoFund) return;
    if (status === 'NeedsFunding') openFunding();
    onAutoFundConsumed();
  }, [autoFund]);

  const submitFunding = async (event: FormEvent) => {
    event.preventDefault();
    if (!party) return;
    try {
      const result = await fund.mutateAsync({
        batchId: stream.batchId,
        payerParty: party,
        periods: Number(periods),
        settlementDeadline: new Date(deadline),
        instrumentId: record.instrumentId,
        ...(asset?.holdingTemplateId ? { holdingTemplateId: asset.holdingTemplateId } : {}),
      });
      setFundMessage(
        result.confirmation === 'confirmed'
          ? 'Funds reserved. Now send the recipient their link so they can authorize receipt.'
          : 'Your wallet accepted the request but has not confirmed it yet. Do not reserve again; this page updates once the reservation is seen.',
      );
    } catch {
      return;
    }
  };

  const copyLink = async () => {
    await navigator.clipboard.writeText(link);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  const runAction = async (action: () => Promise<unknown>, success: string) => {
    setActionError(null);
    setNotice(null);
    try {
      await action();
      setNotice(success);
    } catch (error) {
      setActionError(errorMessage(error));
    }
  };

  const confirmCancel = async () => {
    try {
      const result = await cancel.mutateAsync(stream.batchId);
      setCancelOpen(false);
      setNotice(
        result.released.length > 0
          ? 'Stream stopped. Everything not yet paid is back in your wallet.'
          : 'Stream stopped. No further payments will be made.',
      );
    } catch {
      return;
    }
  };

  const fundTotal = amount.times(Number(periods) || 0);
  const busy = pause.isPending || resume.isPending;

  return (
    <article className="card" style={{ padding: 22, display: 'grid', gap: 18 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 16, fontWeight: 600, color: 'var(--fg)' }} title={recipient}>
            {stream.name ?? `To ${displayName(recipient)}`}
          </div>
          <div style={{ marginTop: 5, fontSize: 12, color: 'var(--fg-3)' }}>
            {stream.name && <span title={recipient}>To {displayName(recipient)} · </span>}
            {trim(amount)} {unit} {cadence(record.periodSeconds).toLowerCase()}
            {scheduled > 0 && ` · ${scheduled} payments`}
          </div>
        </div>
        <StatusBadge status={streamBadge(record, now)} />
      </div>

      {scheduled > 0 && (
        <div style={{ display: 'grid', gap: 6 }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              fontSize: 12,
              color: 'var(--fg-3)',
            }}
          >
            <span>
              Paid {record.settlementCount} of {scheduled} payments
            </span>
            <span className="mono" style={{ color: 'var(--fg-2)' }}>
              {trim(paid)} of {trim(amount.times(scheduled))} {unit}
            </span>
          </div>
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={scheduled}
            aria-valuenow={record.settlementCount}
            style={{
              height: 6,
              borderRadius: 999,
              background: 'var(--card-2)',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                width: `${progress * 100}%`,
                height: '100%',
                background: 'var(--accent)',
                transition: 'width 300ms ease',
              }}
            />
          </div>
        </div>
      )}

      {status === 'NeedsFunding' && (
        <NextStep
          title={`Reserve ${trim(amount.times(defaultPeriodsToFund(record)))} ${unit} to start`}
        >
          <span>
            The funds stay in your wallet, locked for this stream. Nothing is paid until the
            recipient authorizes receipt.
          </span>
          <div>
            <button className="btn btn-primary" onClick={openFunding}>
              <WalletCards size={14} /> Reserve with wallet
            </button>
          </div>
        </NextStep>
      )}

      {status === 'AwaitingRecipients' && (
        <NextStep title="Send the recipient their link">
          <span>
            They open it with their wallet and authorize receipt once. Payments start as soon as
            they do; any payments already due are made straight away.
          </span>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              style={{ ...inputStyle, fontFamily: 'var(--font-mono)', fontSize: 11.5 }}
              value={link}
              readOnly
              aria-label="Recipient link"
              onFocus={(event) => event.currentTarget.select()}
            />
            <button
              className="btn btn-secondary"
              onClick={() => void copyLink()}
              style={{ whiteSpace: 'nowrap' }}
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
              {copied ? 'Copied' : 'Copy link'}
            </button>
          </div>
          {record.currentSettlementDeadline && (
            <span style={{ fontSize: 11.5, color: 'var(--fg-3)' }}>
              They need to authorize before {formatWhen(record.currentSettlementDeadline)}, when the
              reservation ends.
            </span>
          )}
        </NextStep>
      )}

      {startsAt && (
        <NextStep title={`Starts ${startsIn(startsAt, now)}`}>
          <span>
            The recipient has authorized receipt. Payments start {formatWhen(startsAt)}
            {next ? `; the first one goes out ${formatWhen(next.at)}` : ''}.
          </span>
        </NextStep>
      )}

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
          gap: 10,
        }}
      >
        {next && !startsAt && (
          <Metric label="Next payment" value={formatWhen(next.at)} emphasis mono={false} />
        )}
        <Metric label="Each payment" value={`${trim(amount)} ${unit}`} />
        <Metric label="Paid so far" value={`${trim(paid)} ${unit}`} />
        {!closed && status !== 'NeedsFunding' && (
          <Metric label="Still reserved" value={`${trim(reserved)} ${unit}`} />
        )}
      </div>

      {state === 'Paused' && (
        <p style={{ margin: 0, fontSize: 12, color: 'var(--fg-3)' }}>
          Paused. Payments that fall due while paused are made in catch-up when you resume.
        </p>
      )}
      {!closed && record.currentSettlementDeadline && status !== 'AwaitingRecipients' && (
        <div style={{ fontSize: 11.5, color: 'var(--fg-3)' }}>
          Reservation ends:{' '}
          <span style={{ color: 'var(--fg)' }}>{formatWhen(record.currentSettlementDeadline)}</span>
        </div>
      )}

      {(notice || actionError) && (
        <p
          style={{
            margin: 0,
            fontSize: 12,
            color: actionError ? 'var(--danger)' : 'var(--accent)',
          }}
        >
          {actionError ?? notice}
        </p>
      )}

      {!closed && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
          {state === 'Active' && (
            <button
              className="btn btn-secondary"
              disabled={busy}
              onClick={() =>
                void runAction(() => pause.mutateAsync(record.contractId), 'Stream paused.')
              }
            >
              <Pause size={14} /> Pause
            </button>
          )}
          {state === 'Paused' && (
            <button
              className="btn btn-secondary"
              disabled={busy}
              onClick={() =>
                void runAction(
                  () => resume.mutateAsync(record.contractId),
                  'Stream resumed. Any held payments are made in catch-up.',
                )
              }
            >
              <Play size={14} /> Resume
            </button>
          )}
          <button
            className="btn btn-secondary"
            onClick={() => {
              cancel.reset();
              setCancelOpen(true);
            }}
          >
            <XCircle size={14} /> {reserved.gt(0) ? 'Stop and refund' : 'Cancel stream'}
          </button>
        </div>
      )}

      <Modal
        open={fundingOpen}
        onClose={() => !fund.isPending && setFundingOpen(false)}
        title="Reserve funds"
        subtitle={`For payments to ${displayName(recipient)}`}
        closeOnBackdrop={!fund.isPending}
        footer={
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button
              className="btn btn-secondary"
              onClick={() => setFundingOpen(false)}
              disabled={fund.isPending}
            >
              Close
            </button>
            {!fundMessage && (
              <button
                className="btn btn-primary"
                type="submit"
                form={`stream-funding-${stream.batchId}`}
                disabled={fund.isPending}
              >
                {fund.isPending ? 'Waiting for wallet…' : 'Review in wallet'}
              </button>
            )}
          </div>
        }
      >
        <form
          id={`stream-funding-${stream.batchId}`}
          onSubmit={submitFunding}
          style={{ display: 'grid', gap: 12 }}
        >
          <div>
            <div style={{ fontSize: 11.5, color: 'var(--fg-4)' }}>You reserve</div>
            <div className="mono" style={{ fontSize: 22, color: 'var(--fg)', marginTop: 4 }}>
              {trim(fundTotal)} {unit}
            </div>
            <div style={{ fontSize: 12, color: 'var(--fg-3)', marginTop: 2 }}>
              {periods} × {trim(amount)} {unit}
            </div>
          </div>
          <div
            style={{
              padding: 12,
              borderRadius: 10,
              background: 'var(--card-2)',
              fontSize: 12,
              color: 'var(--fg-3)',
            }}
          >
            <FundingBalance
              party={party ?? undefined}
              instrumentId={record.instrumentId}
              asset={asset}
              reserving={fundTotal}
              canTopUpLater={false}
            />
            <p style={{ margin: 0, fontSize: 11.5, lineHeight: 1.5 }}>
              The funds stay in your wallet, locked for this stream. Anything not paid when you
              stop, or when the reservation ends, is released back to you. Network or wallet fees
              may apply; your wallet shows them before you approve.
            </p>
          </div>
          <details>
            <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--fg-3)' }}>
              Reservation settings
            </summary>
            <div style={{ display: 'grid', gap: 10, marginTop: 10 }}>
              <label style={labelStyle}>
                Payments to reserve
                <input
                  style={inputStyle}
                  type="number"
                  min={1}
                  max={defaultPeriodsToFund(record)}
                  step={1}
                  value={periods}
                  onChange={(event) => {
                    const count = Number(event.target.value);
                    setPeriods(event.target.value);
                    if (Number.isSafeInteger(count) && count > 0) {
                      setDeadline(toLocalDateTimeInput(suggestedFundingDeadline(record, count)));
                    }
                  }}
                  required
                />
              </label>
              <label style={labelStyle}>
                Reservation ends
                <input
                  style={inputStyle}
                  type="datetime-local"
                  value={deadline}
                  onChange={(event) => setDeadline(event.target.value)}
                  required
                />
              </label>
              <span
                style={{ ...eyebrowStyle, textTransform: 'none', letterSpacing: 0, fontSize: 11 }}
              >
                Reserving fewer payments than scheduled ends the stream after those.
              </span>
            </div>
          </details>
          {fund.isError && (
            <p style={{ margin: 0, color: 'var(--danger)', fontSize: 12 }}>
              {errorMessage(fund.error)}
            </p>
          )}
          {fundMessage && (
            <p style={{ margin: 0, color: 'var(--accent)', fontSize: 12, lineHeight: 1.5 }}>
              {fundMessage}
            </p>
          )}
        </form>
      </Modal>

      <Modal
        open={cancelOpen}
        onClose={() => !cancel.isPending && setCancelOpen(false)}
        title={reserved.gt(0) ? 'Stop this stream' : 'Cancel this stream'}
        closeOnBackdrop={!cancel.isPending}
        footer={
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button
              className="btn btn-secondary"
              onClick={() => setCancelOpen(false)}
              disabled={cancel.isPending}
            >
              Keep paying
            </button>
            <button
              className="btn btn-danger"
              onClick={() => void confirmCancel()}
              disabled={cancel.isPending}
            >
              {cancel.isPending
                ? 'Stopping…'
                : reserved.gt(0)
                  ? 'Stop and refund'
                  : 'Cancel stream'}
            </button>
          </div>
        }
      >
        <div style={{ fontSize: 12.5, lineHeight: 1.6, color: 'var(--fg-2)' }}>
          <p style={{ marginTop: 0 }}>
            No further payments go to {displayName(recipient)}. They keep what they have already
            been paid.
          </p>
          {reserved.gt(0) && (
            <p>
              <strong className="mono">
                {trim(reserved)} {unit}
              </strong>{' '}
              still reserved goes back to your wallet.
            </p>
          )}
          <p style={{ marginBottom: 0, color: 'var(--fg-3)' }}>This cannot be undone.</p>
          {cancel.isError && <p style={{ color: 'var(--danger)' }}>{errorMessage(cancel.error)}</p>}
        </div>
      </Modal>
    </article>
  );
}
