import { useEffect, useState, type FormEvent } from 'react';
import Decimal from 'decimal.js';
import { Check, Copy, Pause, Pencil, Play, CircleStop, WalletCards, XCircle } from 'lucide-react';
import type { ChangeDistributionAmountResult, DistributionRecord, StopDistributionMemberResult } from '../../api/client.js';
import {
  useCancelBatch,
  useChangeDistributionAmount,
  useFundBatch,
  usePauseDistribution,
  useResumeDistribution,
  useSetBatchState,
  useStopDistributionMember,
} from '../../hooks/useDistributions.js';
import { useAssets } from '../../hooks/useAssets.js';
import { displayName, instrumentLabel } from '../../lib/format.js';
import {
  BATCH_STATUS_LABEL,
  MEMBER_STATUS_LABEL,
  batchStatus,
  batchTotals,
  memberActions,
  memberAmount,
  memberNeedsFunding,
  memberNotStarted,
  memberStatus,
  replacementOf,
  scheduledStart,
  startsIn,
  type BatchGroup,
  type MemberStatus,
} from '../../lib/batchGroups.js';
import {
  cadence,
  defaultPeriodsToFund,
  formatSpan,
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
  StatusChip,
  eyebrowStyle,
  findAsset,
  formatWhen,
  inputStyle,
  inviteUrl,
  labelStyle,
  toLocalDateTimeInput,
  trim,
} from './shared.js';

const ROW_COLUMNS = 'minmax(0, 1.3fr) minmax(90px, auto) minmax(110px, auto) minmax(80px, auto) minmax(120px, auto) minmax(0, 1.6fr)';

function chipTone(status: MemberStatus): 'good' | 'muted' | 'warn' | 'danger' {
  if (status === 'Active' || status === 'Finished') return 'good';
  if (status === 'Paused') return 'warn';
  if (status === 'Stopped') return 'danger';
  return 'muted';
}

function nextPaymentLabel(record: DistributionRecord, status: MemberStatus): string {
  if (status === 'Active') {
    const next = nextPayment(record);
    return next ? formatWhen(next.at) : '—';
  }
  if (status === 'AwaitingAuthorization') return 'After they authorize';
  if (status === 'AwaitingFunding') return 'After funding';
  if (status === 'Paused') return 'Paused';
  return '—';
}

function refundMessage(name: string, result: StopDistributionMemberResult): string {
  if (result.refund === 'now') {
    return `Payments to ${name} stopped. Their unpaid reserved amount is back in your wallet.`;
  }
  if (result.refund === 'next_payment') {
    return `Payments to ${name} stopped. Their unpaid reserved amount returns to your wallet at the batch's next payment.`;
  }
  return `Payments to ${name} stopped. Nothing was reserved for them, so there is nothing to refund.`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function MemberBatchCard({
  batch,
  party,
  focused,
  autoFund,
  onAutoFundConsumed,
}: {
  readonly batch: BatchGroup;
  readonly party: string | null;
  readonly focused: boolean;
  readonly autoFund: boolean;
  readonly onAutoFundConsumed: () => void;
}) {
  const assets = useAssets();
  const fund = useFundBatch();
  const pause = usePauseDistribution();
  const resume = useResumeDistribution();
  const stop = useStopDistributionMember();
  const change = useChangeDistributionAmount();
  const setState = useSetBatchState();
  const cancelBatch = useCancelBatch();

  const [fundingOpen, setFundingOpen] = useState(false);
  const [periods, setPeriods] = useState('1');
  const [deadline, setDeadline] = useState('');
  const [fundMessage, setFundMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [changing, setChanging] = useState<DistributionRecord | null>(null);
  const [newAmount, setNewAmount] = useState('');
  const [changeResult, setChangeResult] = useState<ChangeDistributionAmountResult | null>(null);
  const [stopping, setStopping] = useState<DistributionRecord | null>(null);
  const [stopResult, setStopResult] = useState<StopDistributionMemberResult | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const members = batch.members;
  const first = members[0]!;
  const unit = instrumentLabel(first.instrumentId.id);
  const status = batchStatus(members);
  const totals = batchTotals(members);
  const now = useNow(15_000);
  const startsAt = status === 'Active' ? scheduledStart(members, now) : undefined;
  const scheduled = scheduledPeriods(first);
  const closed = status === 'Finished' || status === 'Cancelled';
  const unfunded = members.filter(memberNeedsFunding);
  const fundingBase = unfunded[0] ?? first;
  const asset = findAsset(assets.data, first.instrumentId);
  const reservationEnds = members.find((record) => record.currentSettlementDeadline)?.currentSettlementDeadline;

  const openFunding = () => {
    const count = defaultPeriodsToFund(fundingBase);
    setPeriods(String(count));
    setDeadline(toLocalDateTimeInput(suggestedFundingDeadline(fundingBase, count)));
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
        batchId: batch.batchId,
        payerParty: party,
        periods: Number(periods),
        settlementDeadline: new Date(deadline),
        instrumentId: first.instrumentId,
        ...(asset?.holdingTemplateId ? { holdingTemplateId: asset.holdingTemplateId } : {}),
      });
      setFundMessage(
        result.confirmation === 'confirmed'
          ? 'Funds reserved in your wallet. Send each recipient their invite link; each one is paid as soon as they authorize.'
          : 'Your wallet accepted the request but did not confirm it yet. Do not fund again; this page updates once the reservation is seen.',
      );
    } catch {
      return;
    }
  };

  const copyInvite = async (streamId: string) => {
    await navigator.clipboard.writeText(inviteUrl(streamId));
    setCopied(streamId);
    window.setTimeout(() => setCopied(null), 2000);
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

  const openChange = (record: DistributionRecord) => {
    change.reset();
    setChangeResult(null);
    setNewAmount(memberAmount(record).toFixed());
    setChanging(record);
  };

  const submitChange = async (event: FormEvent) => {
    event.preventDefault();
    if (!changing) return;
    try {
      setChangeResult(await change.mutateAsync({ contractId: changing.contractId, amountPerPeriod: newAmount }));
    } catch {
      return;
    }
  };

  const openStop = (record: DistributionRecord) => {
    stop.reset();
    setStopResult(null);
    setStopping(record);
  };

  const confirmStop = async () => {
    if (!stopping) return;
    try {
      setStopResult(await stop.mutateAsync(stopping.contractId));
    } catch {
      return;
    }
  };

  const confirmCancel = async () => {
    try {
      const result = await cancelBatch.mutateAsync(batch.batchId);
      setCancelOpen(false);
      setNotice(
        result.released.length > 0
          ? 'Batch cancelled. Everything not yet paid is released back to your wallet.'
          : 'Batch cancelled. No further payments will be made.',
      );
    } catch {
      return;
    }
  };

  const changingName = changing ? displayName(changing.legs[0]?.receiver.owner) : '';
  const stoppingName = stopping ? displayName(stopping.legs[0]?.receiver.owner) : '';
  const stoppingOutstanding = stopping
    ? new Decimal(stopping.totalFunded ?? 0).minus(stopping.totalGrossSettled ?? 0)
    : new Decimal(0);

  return (
    <article
      id={`batch-${batch.batchId}`}
      className="card"
      style={{ padding: 20, outline: focused ? '2px solid var(--accent)' : undefined, outlineOffset: 2 }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
        <div>
          <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--fg)' }}>
            {batch.name ?? 'Batch stream'}
            <span className="mono" style={{ marginLeft: 8, fontSize: 11.5, fontWeight: 400, color: 'var(--fg-4)' }}>
              {batch.batchId.slice(0, 8)}
            </span>
          </div>
          <div style={{ marginTop: 5, fontSize: 11.5, color: 'var(--fg-4)' }}>
            {cadence(first.periodSeconds)} · {unit}
            {scheduled !== undefined && ` · ${scheduled} payments · runs for ${formatSpan(first.periodSeconds * scheduled)}`} · starts{' '}
            {formatWhen(first.startTime)}
          </div>
        </div>
        <StatusBadge status={startsAt ? 'Scheduled' : BATCH_STATUS_LABEL[status]} />
      </div>

      {!closed && (
        <p style={{ margin: '12px 0 0', fontSize: 12, color: 'var(--fg-3)' }}>
          {status === 'NeedsFunding' && 'Fund the batch, then send each recipient their invite link. '}
          {startsAt
            ? `Payments start ${formatWhen(startsAt)} (${startsIn(startsAt, now)}). Each payment is made at the end of its period.`
            : 'Each recipient starts receiving payments as soon as they authorize.'}
        </p>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, margin: '16px 0' }}>
        {startsAt && <Metric label="Starts" value={startsIn(startsAt, now)} emphasis mono={false} />}
        {status === 'Active' && totals.nextPaymentAt && (
          <Metric label={startsAt ? 'First payment' : 'Next payment'} value={formatWhen(totals.nextPaymentAt)} emphasis={!startsAt} mono={false} />
        )}
        {!closed && <Metric label="Per period" value={`${trim(totals.perPeriod)} ${unit}`} emphasis={status === 'Active'} />}
        <Metric label="Total paid" value={`${trim(totals.paid)} ${unit}`} />
        {!closed && <Metric label="Remaining reserved" value={`${trim(totals.reserved)} ${unit}`} />}
        {!closed && (
          <Metric
            label={startsAt ? 'Recipients ready' : 'Recipients being paid'}
            value={`${totals.activeCount} of ${totals.liveCount}`}
          />
        )}
      </div>

      {!closed && reservationEnds && (
        <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginBottom: 14 }}>
          Reservation ends: <span style={{ color: 'var(--fg)' }}>{formatWhen(reservationEnds)}</span>
        </div>
      )}

      <div style={{ borderTop: '1px solid var(--line)', paddingTop: 12, overflowX: 'auto' }}>
        <div style={{ ...eyebrowStyle, marginBottom: 8 }}>Recipients</div>
        <div role="table" aria-label="Recipients" style={{ display: 'grid', gap: 6, minWidth: 720 }}>
          <div
            role="row"
            style={{ display: 'grid', gridTemplateColumns: ROW_COLUMNS, gap: 12, padding: '0 10px', fontSize: 11, color: 'var(--fg-4)' }}
          >
            <span role="columnheader">Recipient</span>
            <span role="columnheader">Per period</span>
            <span role="columnheader">Status</span>
            <span role="columnheader">Paid so far</span>
            <span role="columnheader">Next payment</span>
            <span role="columnheader" />
          </div>
          {members.map((record) => {
            const owner = record.legs[0]?.receiver.owner ?? '';
            const state = memberStatus(record);
            const actions = memberActions(record);
            const replacement = replacementOf(record, members);
            const replaced = state === 'Replaced';
            const chipLabel = replaced && replacement
              ? `Replaced → ${trim(memberAmount(replacement))} ${unit}`
              : memberNotStarted(record, now)
                ? 'Scheduled'
                : MEMBER_STATUS_LABEL[state];
            const busy =
              (pause.isPending && pause.variables === record.contractId) ||
              (resume.isPending && resume.variables === record.contractId);
            return (
              <div
                key={record.contractId}
                role="row"
                style={{
                  display: 'grid',
                  gridTemplateColumns: ROW_COLUMNS,
                  gap: 12,
                  alignItems: 'center',
                  padding: '7px 10px',
                  borderRadius: 8,
                  background: 'var(--card-2)',
                  fontSize: 12.5,
                  opacity: replaced ? 0.55 : 1,
                }}
              >
                <span
                  role="cell"
                  title={owner}
                  style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--fg)' }}
                >
                  {displayName(owner)}
                </span>
                <span
                  role="cell"
                  className="mono"
                  style={{ color: 'var(--fg-2)', textDecoration: replaced ? 'line-through' : undefined }}
                >
                  {trim(memberAmount(record))} {unit}
                </span>
                <span role="cell">
                  <StatusChip label={chipLabel} tone={memberNotStarted(record, now) ? 'muted' : chipTone(state)} />
                </span>
                <span role="cell" className="mono" style={{ color: 'var(--fg-2)' }}>
                  {trim(new Decimal(record.totalGrossSettled ?? 0))} {unit}
                </span>
                <span role="cell" style={{ color: 'var(--fg-3)', fontSize: 12 }}>
                  {nextPaymentLabel(record, state)}
                </span>
                <span role="cell" style={{ display: 'flex', justifyContent: 'flex-end', gap: 4, flexWrap: 'wrap' }}>
                  {actions.copyInvite && (
                    <button
                      className="btn btn-ghost btn-sm"
                      onClick={() => void copyInvite(record.streamId)}
                      title="Copy the link this recipient opens to authorize receipt"
                    >
                      {copied === record.streamId ? <Check size={13} /> : <Copy size={13} />}
                      {copied === record.streamId ? 'Copied' : 'Copy invite'}
                    </button>
                  )}
                  {actions.pause && (
                    <button
                      className="btn btn-ghost btn-sm"
                      disabled={busy}
                      onClick={() => void runAction(() => pause.mutateAsync(record.contractId), `Payments to ${displayName(owner)} paused.`)}
                    >
                      <Pause size={13} /> Pause
                    </button>
                  )}
                  {actions.resume && (
                    <button
                      className="btn btn-ghost btn-sm"
                      disabled={busy}
                      onClick={() =>
                        void runAction(
                          () => resume.mutateAsync(record.contractId),
                          `Payments to ${displayName(owner)} resumed. Any held payments are paid in catch-up.`,
                        )
                      }
                    >
                      <Play size={13} /> Resume
                    </button>
                  )}
                  {actions.changeAmount && (
                    <button className="btn btn-ghost btn-sm" onClick={() => openChange(record)}>
                      <Pencil size={13} /> Change amount
                    </button>
                  )}
                  {actions.stop && (
                    <button className="btn btn-ghost btn-sm" onClick={() => openStop(record)}>
                      <CircleStop size={13} /> Stop
                    </button>
                  )}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {(notice || actionError) && (
        <p style={{ margin: '12px 0 0', fontSize: 12, color: actionError ? 'var(--danger)' : 'var(--accent)' }}>
          {actionError ?? notice}
        </p>
      )}

      {!closed && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16, flexWrap: 'wrap' }}>
          {totals.activeCount > 0 && (
            <button
              className="btn btn-secondary"
              disabled={setState.isPending}
              onClick={() =>
                void runAction(
                  () => setState.mutateAsync({ batchId: batch.batchId, action: 'pause' }),
                  'Payments to every recipient are paused.',
                )
              }
            >
              <Pause size={14} /> Pause all
            </button>
          )}
          {totals.pausedCount > 0 && (
            <button
              className="btn btn-secondary"
              disabled={setState.isPending}
              onClick={() =>
                void runAction(
                  () => setState.mutateAsync({ batchId: batch.batchId, action: 'resume' }),
                  'Payments resumed. Any held payments are paid in catch-up.',
                )
              }
            >
              <Play size={14} /> Resume all
            </button>
          )}
          <button className="btn btn-secondary" onClick={() => { cancelBatch.reset(); setCancelOpen(true); }}>
            <XCircle size={14} /> Cancel and refund
          </button>
          {status === 'NeedsFunding' && (
            <button className="btn btn-primary" onClick={openFunding}>
              <WalletCards size={14} /> Fund with wallet
            </button>
          )}
        </div>
      )}

      <Modal
        open={fundingOpen}
        onClose={() => !fund.isPending && setFundingOpen(false)}
        title="Fund batch stream"
        subtitle="Reserve the payments in your wallet"
        closeOnBackdrop={!fund.isPending}
        footer={
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button className="btn btn-secondary" onClick={() => setFundingOpen(false)} disabled={fund.isPending}>
              Close
            </button>
            {!fundMessage && (
              <button
                className="btn btn-primary"
                type="submit"
                form={`batch-funding-form-${batch.batchId}`}
                disabled={fund.isPending}
              >
                {fund.isPending ? 'Waiting for wallet…' : 'Review in wallet'}
              </button>
            )}
          </div>
        }
      >
        <form id={`batch-funding-form-${batch.batchId}`} onSubmit={submitFunding}>
          <label style={labelStyle}>
            Payments to fund now
            <input
              style={inputStyle}
              type="number"
              min={1}
              max={defaultPeriodsToFund(fundingBase)}
              step={1}
              value={periods}
              onChange={(event) => {
                const nextPeriods = Number(event.target.value);
                setPeriods(event.target.value);
                if (Number.isSafeInteger(nextPeriods) && nextPeriods > 0) {
                  setDeadline(toLocalDateTimeInput(suggestedFundingDeadline(fundingBase, nextPeriods)));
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
          {periods && Number(periods) > 0 && (
            <div style={{ marginTop: 14, padding: 12, borderRadius: 10, background: 'var(--card-2)', fontSize: 12, color: 'var(--fg-3)' }}>
              <FundingBalance
                party={party ?? undefined}
                instrumentId={first.instrumentId}
                asset={asset}
                reserving={totals.unfundedPerPeriod.times(Number(periods))}
                canTopUpLater={false}
              />
              <div style={{ ...eyebrowStyle, marginBottom: 9 }}>Paid each period</div>
              {unfunded.map((record, index) => (
                <div key={record.contractId} style={{ display: 'flex', justifyContent: 'space-between', gap: 16, marginTop: index ? 7 : 0 }}>
                  <span title={record.legs[0]?.receiver.owner}>{displayName(record.legs[0]?.receiver.owner)}</span>
                  <span className="mono">
                    {trim(memberAmount(record))} {unit}
                  </span>
                </div>
              ))}
              <p style={{ margin: '10px 0 0', fontSize: 11.5, lineHeight: 1.5 }}>
                The funds stay in your wallet, locked for these payments. Each recipient is paid from
                this reservation as soon as they authorize. A batch is funded once: if you fund fewer
                payments than scheduled, the batch ends after those. Anything unpaid when the
                reservation ends, or when you stop a recipient or cancel, is released back to you.
                Network or wallet transaction fees may also apply; your wallet shows them before you
                approve.
              </p>
            </div>
          )}
          {fund.isError && (
            <p style={{ margin: '12px 0 0', color: 'var(--danger)', fontSize: 12 }}>{errorMessage(fund.error)}</p>
          )}
          {fundMessage && (
            <p style={{ margin: '12px 0 0', color: 'var(--accent)', fontSize: 12, lineHeight: 1.5 }}>{fundMessage}</p>
          )}
        </form>
      </Modal>

      <Modal
        open={changing !== null}
        onClose={() => !change.isPending && setChanging(null)}
        title="Change amount"
        subtitle={changing ? `Payments to ${changingName}` : undefined}
        closeOnBackdrop={!change.isPending}
        footer={
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button className="btn btn-secondary" onClick={() => setChanging(null)} disabled={change.isPending}>
              Close
            </button>
            {!changeResult && (
              <button
                className="btn btn-primary"
                type="submit"
                form={`change-amount-form-${batch.batchId}`}
                disabled={change.isPending}
              >
                {change.isPending ? 'Changing…' : 'Change amount'}
              </button>
            )}
          </div>
        }
      >
        {changing && (
          <form
            id={`change-amount-form-${batch.batchId}`}
            onSubmit={submitChange}
            style={{ fontSize: 12.5, lineHeight: 1.6, color: 'var(--fg-2)' }}
          >
            <p style={{ marginTop: 0 }}>
              Currently{' '}
              <strong className="mono">
                {trim(memberAmount(changing))} {unit}
              </strong>{' '}
              per period.
            </p>
            {!changeResult && (
              <label style={labelStyle}>
                New amount per period ({unit})
                <input
                  style={{ ...inputStyle, fontVariantNumeric: 'tabular-nums' }}
                  inputMode="decimal"
                  value={newAmount}
                  onChange={(event) => setNewAmount(event.target.value)}
                  required
                  autoFocus
                />
              </label>
            )}
            <p style={{ color: 'var(--fg-3)' }}>
              The remaining payments to {changingName} move to the new amount
              {memberNeedsFunding(changing) ? '' : ', funded from what is already reserved for this batch'}.{' '}
              {changingName} must authorize again with a new invite link before the new amount is paid;
              any invite link you already sent them stops working.
            </p>
            {change.isError && <p style={{ color: 'var(--danger)' }}>{errorMessage(change.error)}</p>}
            {changeResult && (
              <div style={{ display: 'grid', gap: 8 }}>
                <p style={{ margin: 0, color: 'var(--accent)' }}>
                  Changed to {trim(new Decimal(changeResult.amountPerPeriod))} {unit} for the remaining{' '}
                  {changeResult.periods} payments. Send {changingName} the new invite link so they can
                  authorize the new amount.
                </p>
                <div>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void copyInvite(changeResult.newStreamId)}>
                    {copied === changeResult.newStreamId ? <Check size={13} /> : <Copy size={13} />}
                    {copied === changeResult.newStreamId ? 'Copied' : 'Copy new invite'}
                  </button>
                </div>
              </div>
            )}
          </form>
        )}
      </Modal>

      <Modal
        open={stopping !== null}
        onClose={() => !stop.isPending && setStopping(null)}
        title={stopping ? `Stop payments to ${stoppingName}` : 'Stop payments'}
        closeOnBackdrop={!stop.isPending}
        footer={
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button className="btn btn-secondary" onClick={() => setStopping(null)} disabled={stop.isPending}>
              {stopResult ? 'Close' : 'Keep paying'}
            </button>
            {!stopResult && (
              <button className="btn btn-danger" onClick={() => void confirmStop()} disabled={stop.isPending}>
                {stop.isPending ? 'Stopping…' : 'Stop payments'}
              </button>
            )}
          </div>
        }
      >
        {stopping && (
          <div style={{ fontSize: 12.5, lineHeight: 1.6, color: 'var(--fg-2)' }}>
            {stopResult ? (
              <p style={{ margin: 0, color: 'var(--accent)' }}>{refundMessage(stoppingName, stopResult)}</p>
            ) : (
              <>
                <p style={{ marginTop: 0 }}>
                  No further payments go to {stoppingName}. They keep what they have already been paid,
                  and everyone else in the batch keeps being paid.
                </p>
                {stoppingOutstanding.gt(0) && (
                  <p>
                    Their unpaid{' '}
                    <strong className="mono">
                      {trim(stoppingOutstanding)} {unit}
                    </strong>{' '}
                    goes back to your wallet: right away if no other recipient is still being paid,
                    otherwise at the batch&apos;s next payment.
                  </p>
                )}
                <p style={{ marginBottom: 0, color: 'var(--fg-3)' }}>This cannot be undone.</p>
                {stop.isError && <p style={{ color: 'var(--danger)' }}>{errorMessage(stop.error)}</p>}
              </>
            )}
          </div>
        )}
      </Modal>

      <Modal
        open={cancelOpen}
        onClose={() => !cancelBatch.isPending && setCancelOpen(false)}
        title="Cancel batch stream"
        closeOnBackdrop={!cancelBatch.isPending}
        footer={
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button className="btn btn-secondary" onClick={() => setCancelOpen(false)} disabled={cancelBatch.isPending}>
              Keep it
            </button>
            <button className="btn btn-danger" onClick={() => void confirmCancel()} disabled={cancelBatch.isPending}>
              {cancelBatch.isPending ? 'Cancelling…' : 'Cancel and refund'}
            </button>
          </div>
        }
      >
        <div style={{ fontSize: 12.5, lineHeight: 1.6, color: 'var(--fg-2)' }}>
          <p style={{ marginTop: 0 }}>
            No further payments go to any recipient. Recipients keep what they have already been paid.
          </p>
          {totals.reserved.gt(0) && (
            <p>
              <strong className="mono">
                {trim(totals.reserved)} {unit}
              </strong>{' '}
              still reserved is released back to your wallet.
            </p>
          )}
          <p style={{ marginBottom: 0, color: 'var(--fg-3)' }}>This cannot be undone.</p>
          {cancelBatch.isError && <p style={{ color: 'var(--danger)' }}>{errorMessage(cancelBatch.error)}</p>}
        </div>
      </Modal>
    </article>
  );
}
