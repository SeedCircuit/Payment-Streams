import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import Decimal from 'decimal.js';
import { Check, Copy, Layers, Plus, RotateCcw, Search, WalletCards, XCircle } from 'lucide-react';
import type { DistributionAccount, DistributionRecord } from '../api/client.js';
import {
  useAuthorizeDistributionReceipt,
  useCancelDistribution,
  useDistributions,
  useFundDistribution,
} from '../hooks/useDistributions.js';
import { useAssets } from '../hooks/useAssets.js';
import { useAuth } from '../store/auth.js';
import { displayName, fmtAmount, instrumentLabel } from '../lib/format.js';
import { ErrorState, Modal, PageHeader, Skeleton } from '../components/common/index.js';
import { StatusBadge } from '../components/primitives/StatusBadge.js';
import type { PeriodUnit } from '../lib/schemas/createBatchStream.js';
import {
  cadence,
  defaultPeriodsToFund,
  effectiveStatus,
  elapsedPeriods,
  isAuthorized,
  legAmount,
  nextPayment,
  scheduledPeriods,
  statusLabel,
  suggestedFundingDeadline,
} from '../lib/distributionSchedule.js';
import {
  authorizedMessage,
  groupDistributions,
  isReservedStream,
  itemEnded,
  itemSearchText,
  itemStartedAt,
} from '../lib/batchGroups.js';
import { ListViewTabs, inListView, listCounts, type ListView } from '../components/primitives/ListViewTabs.js';
import {
  FundingBalance,
  Metric,
  eyebrowStyle,
  formatWhen,
  inputStyle,
  inviteUrl,
  labelStyle,
  toLocalDateTimeInput,
  trim,
} from '../components/distributions/shared.js';
import { MemberBatchCard } from '../components/distributions/MemberBatchCard.js';
import { MemberRecipientCard } from '../components/distributions/MemberRecipientCard.js';

export {
  cadence,
  effectiveStatus,
  elapsedPeriods,
  nextPayment,
  scheduledPeriods,
  statusLabel,
  suggestedFundingDeadline,
};

function periodToDraft(seconds: number): { every: string; unit: PeriodUnit } {
  if (seconds % 604_800 === 0) return { every: String(seconds / 604_800), unit: 'weeks' };
  if (seconds % 86_400 === 0) return { every: String(seconds / 86_400), unit: 'days' };
  if (seconds % 3_600 === 0) return { every: String(seconds / 3_600), unit: 'hours' };
  return { every: String(Math.max(1, Math.round(seconds / 60))), unit: 'minutes' };
}

function accountKey(account: DistributionAccount): string {
  return `${account.owner}|${account.provider ?? ''}|${account.id}`;
}

export function DistributionsPage() {
  const { party } = useAuth();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const focusStream = params.get('stream');
  const distributions = useDistributions();
  const fund = useFundDistribution();
  const cancel = useCancelDistribution();
  const assets = useAssets();
  const authorizeReceipt = useAuthorizeDistributionReceipt();
  const [selected, setSelected] = useState<DistributionRecord | null>(null);
  const [cancelling, setCancelling] = useState<DistributionRecord | null>(null);
  const [periods, setPeriods] = useState('1');
  const [deadline, setDeadline] = useState('');
  const [submissionMessage, setSubmissionMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [authorizationResult, setAuthorizationResult] = useState<{
    recordId: string;
    message: string;
  } | null>(null);
  const [autoFundBatch, setAutoFundBatch] = useState<string | null>(null);
  const [view, setView] = useState<ListView>(focusStream ? 'all' : 'current');
  const [search, setSearch] = useState('');

  const records = (distributions.data ?? []).filter((record) => !isReservedStream(record));
  const isPayerRecord = (record: DistributionRecord) =>
    record.payerAccount.owner === party && record.viewerRole !== 'recipient';
  const items = useMemo(() => groupDistributions(records, isPayerRecord), [records, party]);
  const sorted = useMemo(
    () => items.map((item) => ({ item, ended: itemEnded(item) })).sort((a, b) => itemStartedAt(b.item) - itemStartedAt(a.item)),
    [items],
  );
  const counts = listCounts(sorted.map((entry) => entry.ended));
  const query = search.trim().toLowerCase();
  const shown = sorted
    .filter((entry) => inListView(entry.ended, view))
    .filter((entry) => !query || itemSearchText(entry.item).includes(query))
    .map((entry) => entry.item);

  const openFunding = (record: DistributionRecord) => {
    const count = defaultPeriodsToFund(record);
    setSelected(record);
    setPeriods(String(count));
    setDeadline(toLocalDateTimeInput(suggestedFundingDeadline(record, count)));
    setSubmissionMessage(null);
    fund.reset();
  };

  useEffect(() => {
    if (!focusStream || params.get('fund') !== '1' || !party) return;
    const member = records.find((candidate) => candidate.batchId === focusStream);
    const record = records.find((candidate) => candidate.streamId === focusStream);
    if (!member && !record) return;
    if (member) {
      if (isPayerRecord(member)) setAutoFundBatch(focusStream);
    } else if (record && record.payerAccount.owner === party && effectiveStatus(record) === 'AwaitingFunding') {
      openFunding(record);
    }
    const next = new URLSearchParams(params);
    next.delete('fund');
    setParams(next, { replace: true });
  }, [focusStream, records, party]);

  useEffect(() => {
    if (!focusStream) return;
    document.getElementById(`batch-${focusStream}`)?.scrollIntoView({ block: 'center' });
  }, [focusStream, records.length]);

  const submitFunding = async (event: FormEvent) => {
    event.preventDefault();
    if (!selected || !party) return;
    const asset = assets.data?.find(
      (a) =>
        a.instrumentAdmin === selected.instrumentId.admin &&
        a.instrumentId === selected.instrumentId.id,
    );
    try {
      const result = await fund.mutateAsync({
        record: selected,
        payerParty: party,
        periods: Number(periods),
        settlementDeadline: new Date(deadline),
        ...(asset?.holdingTemplateId ? { holdingTemplateId: asset.holdingTemplateId } : {}),
      });
      setSubmissionMessage(
        result.confirmation === 'confirmed'
          ? 'Funds reserved in your wallet. Send each recipient their invite link so they can authorize receipt.'
          : 'Your wallet accepted the request but did not confirm it yet. Do not fund again; this page updates once the reservation is seen.',
      );
    } catch {
      return;
    }
  };

  const authorizeReceiver = async (record: DistributionRecord, account: DistributionAccount) => {
    if (!party) return;
    setAuthorizationResult(null);
    try {
      const result = await authorizeReceipt.mutateAsync({
        record,
        receiverParty: party,
        receiverAccount: account,
      });
      setAuthorizationResult({
        recordId: record.contractId,
        message:
          result.confirmation === 'confirmed'
            ? record.batchId
              ? authorizedMessage(record, Date.now())
              : 'Receipt authorized. Payments start once every recipient has authorized.'
            : 'Your wallet accepted the authorization but did not confirm it yet. Do not authorize again; this page updates shortly.',
      });
    } catch {
      return;
    }
  };

  const copyInvite = async (streamId: string, owner: string) => {
    await navigator.clipboard.writeText(inviteUrl(streamId));
    setCopied(`${streamId}|${owner}`);
    window.setTimeout(() => setCopied(null), 2000);
  };

  const recreateWithout = (record: DistributionRecord) => {
    const asset = assets.data?.find(
      (a) =>
        a.instrumentAdmin === record.instrumentId.admin && a.instrumentId === record.instrumentId.id,
    );
    navigate('/distributions/new', {
      state: {
        ...(record.name ? { name: record.name } : {}),
        recipients: record.legs
          .map((leg, index) => ({ leg, index }))
          .filter(({ leg }) => isAuthorized(record, leg.receiver))
          .map(({ leg, index }) => ({ party: leg.receiver.owner, amount: legAmount(record, index).toFixed() })),
        assetKey: asset?.key,
        ...periodToDraft(record.periodSeconds),
        periods: String(scheduledPeriods(record) ?? 1),
      },
    });
  };

  const confirmCancel = async () => {
    if (!cancelling) return;
    try {
      await cancel.mutateAsync(cancelling.contractId);
      setCancelling(null);
    } catch {
      return;
    }
  };

  const now = Date.now();

  return (
    <div style={{ paddingTop: 28 }}>
      <PageHeader
        title="Batch streams"
        subtitle="Pay a fixed amount to a list of recipients every period, reserved in your own wallet"
        actions={
          <button className="btn btn-primary" onClick={() => navigate('/distributions/new')}>
            <Plus size={14} /> New batch stream
          </button>
        }
      />

      {distributions.isPending && <Skeleton.Row count={3} height={150} />}
      {distributions.isError && (
        <ErrorState
          error={distributions.error}
          title="Could not load batch streams"
          onRetry={() => distributions.refetch()}
        />
      )}
      {!distributions.isPending && !distributions.isError && records.length === 0 && (
        <div className="card" style={{ padding: 42, textAlign: 'center' }}>
          <Layers size={28} style={{ margin: '0 auto 10px', color: 'var(--fg-5)' }} />
          <div style={{ fontSize: 13.5, color: 'var(--fg)' }}>No batch streams yet</div>
          <p style={{ margin: '6px auto 16px', maxWidth: 520, fontSize: 12.5, lineHeight: 1.55, color: 'var(--fg-3)' }}>
            Add the parties you pay and an amount for each. You reserve the total once from your wallet,
            each recipient authorizes receipt once, and from then on they are paid automatically every
            period.
          </p>
          <button className="btn btn-primary" onClick={() => navigate('/distributions/new')}>
            <Plus size={14} /> New batch stream
          </button>
        </div>
      )}

      {records.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 18 }}>
          <ListViewTabs view={view} counts={counts} onChange={setView} />
          <div
            style={{
              display: 'flex', alignItems: 'center', gap: 6,
              background: 'var(--bg-elev)', border: '1px solid var(--line-2)', borderRadius: 'var(--r-md)',
              padding: '6px 10px', minWidth: 220, maxWidth: 320,
            }}
          >
            <Search size={12} style={{ color: 'var(--fg-4)' }} />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search by name or party…"
              aria-label="Search batch streams"
              style={{ background: 'transparent', border: 'none', outline: 'none', fontSize: 12.5, color: 'var(--fg)', width: '100%' }}
            />
          </div>
        </div>
      )}
      {records.length > 0 && shown.length === 0 && (
        <div className="card" style={{ padding: 28, textAlign: 'center', fontSize: 12.5, color: 'var(--fg-3)' }}>
          {query
            ? 'No batch streams match your search.'
            : view === 'current'
              ? 'No current batch streams. Ended ones are under Ended.'
              : 'No ended batch streams.'}
        </div>
      )}

      <div style={{ display: 'grid', gap: 14 }}>
        {shown.map((item) => {
          if (item.kind === 'batch') {
            return (
              <MemberBatchCard
                key={`batch-${item.batch.batchId}`}
                batch={item.batch}
                party={party}
                focused={item.batch.batchId === focusStream}
                autoFund={autoFundBatch === item.batch.batchId}
                onAutoFundConsumed={() => setAutoFundBatch(null)}
              />
            );
          }
          const record = item.record;
          if (item.kind === 'member') {
            return (
              <MemberRecipientCard
                key={record.contractId}
                record={record}
                party={party}
                focused={record.streamId === focusStream || record.batchId === focusStream}
                authorizing={authorizeReceipt.isPending}
                onAuthorize={(target, account) => void authorizeReceiver(target, account)}
                {...(authorizationResult?.recordId === record.contractId
                  ? { message: authorizationResult.message }
                  : {})}
                {...(authorizeReceipt.isError && authorizeReceipt.variables?.record.contractId === record.contractId
                  ? { error: (authorizeReceipt.error as Error).message }
                  : {})}
              />
            );
          }
          const isPayer = record.payerAccount.owner === party && record.viewerRole !== 'recipient';
          const status = effectiveStatus(record);
          const closed = status === 'DistributionCompleted' || status === 'DistributionCancelled';
          const unit = instrumentLabel(record.instrumentId.id);
          const scheduled = scheduledPeriods(record);
          const focused = record.streamId === focusStream;
          return (
            <article
              key={record.contractId}
              id={`batch-${record.streamId}`}
              className="card"
              style={{
                padding: 20,
                outline: focused ? '2px solid var(--accent)' : undefined,
                outlineOffset: 2,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
                <div>
                  <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--fg)' }}>
                    {record.name ?? (isPayer ? 'Batch stream' : `From ${displayName(record.payerAccount.owner)}`)}
                    <span className="mono" style={{ marginLeft: 8, fontSize: 11.5, fontWeight: 400, color: 'var(--fg-4)' }}>
                      {record.streamId.slice(0, 8)}
                    </span>
                  </div>
                  <div style={{ marginTop: 5, fontSize: 11.5, color: 'var(--fg-4)' }}>
                    {record.name && !isPayer && `From ${displayName(record.payerAccount.owner)} · `}
                    {cadence(record.periodSeconds)} · {unit}
                    {scheduled !== undefined && ` · ${scheduled} payments`} · starts {formatWhen(record.startTime)}
                  </div>
                </div>
                <StatusBadge status={statusLabel(status)} />
              </div>

              {isPayer ? (
                <PayerBody
                  record={record}
                  unit={unit}
                  now={now}
                  closed={closed}
                  copied={copied}
                  onCopy={copyInvite}
                />
              ) : (
                <RecipientBody record={record} unit={unit} />
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16, flexWrap: 'wrap' }}>
                {isPayer && !closed && record.status === 'AwaitingRecipients' &&
                  record.legs.some((leg) => !isAuthorized(record, leg.receiver)) && (
                    <button className="btn btn-secondary" onClick={() => recreateWithout(record)}>
                      <RotateCcw size={14} /> Recreate without pending recipients
                    </button>
                  )}
                {isPayer && !closed && (
                  <button className="btn btn-secondary" onClick={() => { cancel.reset(); setCancelling(record); }}>
                    <XCircle size={14} /> Cancel and refund
                  </button>
                )}
                {isPayer && !closed && record.status === 'AwaitingFunding' && !record.currentAllocationCid && (
                  <button className="btn btn-primary" onClick={() => openFunding(record)}>
                    <WalletCards size={14} /> Fund with wallet
                  </button>
                )}
                {!isPayer && record.status === 'AwaitingRecipients' &&
                  record.legs
                    .filter((leg) => leg.receiver.owner === party && !isAuthorized(record, leg.receiver))
                    .map((leg) => (
                      <button
                        key={accountKey(leg.receiver)}
                        className="btn btn-primary"
                        disabled={authorizeReceipt.isPending}
                        onClick={() => void authorizeReceiver(record, leg.receiver)}
                      >
                        <WalletCards size={14} />
                        {authorizeReceipt.isPending ? 'Waiting for wallet…' : 'Authorize receipt'}
                      </button>
                    ))}
              </div>
              {authorizationResult?.recordId === record.contractId && (
                <p style={{ margin: '12px 0 0', color: 'var(--accent)', fontSize: 12 }}>
                  {authorizationResult.message}
                </p>
              )}
              {authorizeReceipt.isError && !isPayer && record.status === 'AwaitingRecipients' && (
                <p style={{ margin: '12px 0 0', color: 'var(--danger)', fontSize: 12 }}>
                  {(authorizeReceipt.error as Error).message}
                </p>
              )}
            </article>
          );
        })}
      </div>

      <Modal
        open={cancelling !== null}
        onClose={() => !cancel.isPending && setCancelling(null)}
        title="Cancel batch stream"
        closeOnBackdrop={!cancel.isPending}
        footer={
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button className="btn btn-secondary" onClick={() => setCancelling(null)} disabled={cancel.isPending}>
              Keep it
            </button>
            <button className="btn btn-danger" onClick={() => void confirmCancel()} disabled={cancel.isPending}>
              {cancel.isPending ? 'Cancelling…' : 'Cancel and refund'}
            </button>
          </div>
        }
      >
        {cancelling && (
          <div style={{ fontSize: 12.5, lineHeight: 1.6, color: 'var(--fg-2)' }}>
            <p style={{ marginTop: 0 }}>
              No further payments will be made. Recipients keep what they have already been paid.
            </p>
            {cancelling.totalFunded && cancelling.totalGrossSettled &&
              new Decimal(cancelling.totalFunded).gt(cancelling.totalGrossSettled) && (
              <p>
                <strong className="mono">
                  {trim(new Decimal(cancelling.totalFunded).minus(cancelling.totalGrossSettled))}{' '}
                  {instrumentLabel(cancelling.instrumentId.id)}
                </strong>{' '}
                still reserved is released back to your wallet.
              </p>
            )}
            <p style={{ marginBottom: 0, color: 'var(--fg-3)' }}>This cannot be undone.</p>
            {cancel.isError && (
              <p style={{ color: 'var(--danger)' }}>{(cancel.error as Error).message}</p>
            )}
          </div>
        )}
      </Modal>

      <Modal
        open={selected !== null}
        onClose={() => !fund.isPending && setSelected(null)}
        title="Fund batch stream"
        subtitle={selected ? 'Reserve the payments in your wallet' : undefined}
        closeOnBackdrop={!fund.isPending}
        footer={
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button className="btn btn-secondary" onClick={() => setSelected(null)} disabled={fund.isPending}>
              Close
            </button>
            {!submissionMessage && (
              <button className="btn btn-primary" type="submit" form="distribution-funding-form" disabled={fund.isPending}>
                {fund.isPending ? 'Waiting for wallet…' : 'Review in wallet'}
              </button>
            )}
          </div>
        }
      >
        <form id="distribution-funding-form" onSubmit={submitFunding}>
          <label style={labelStyle}>
            Payments to fund now
            <input
              style={inputStyle}
              type="number"
              min={1}
              max={selected ? defaultPeriodsToFund(selected) : undefined}
              step={1}
              value={periods}
              onChange={(event) => {
                const nextPeriods = Number(event.target.value);
                setPeriods(event.target.value);
                if (selected && Number.isSafeInteger(nextPeriods) && nextPeriods > 0) {
                  setDeadline(toLocalDateTimeInput(suggestedFundingDeadline(selected, nextPeriods)));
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
          {selected?.grossAmountPerPeriod && periods && Number(periods) > 0 && (
            <div style={{ marginTop: 14, padding: 12, borderRadius: 10, background: 'var(--card-2)', fontSize: 12, color: 'var(--fg-3)' }}>
              <FundingBalance
                party={party ?? undefined}
                instrumentId={selected.instrumentId}
                asset={assets.data?.find(
                  (a) => a.instrumentAdmin === selected.instrumentId.admin && a.instrumentId === selected.instrumentId.id,
                )}
                reserving={new Decimal(selected.grossAmountPerPeriod).times(Number(periods))}
              />
              <div style={{ ...eyebrowStyle, marginBottom: 9 }}>Paid each period</div>
              {selected.legs.map((leg, index) => (
                <div key={leg.legId} style={{ display: 'flex', justifyContent: 'space-between', gap: 16, marginTop: index ? 7 : 0 }}>
                  <span title={leg.receiver.owner}>{displayName(leg.receiver.owner)}</span>
                  <span className="mono">
                    {trim(legAmount(selected, index))} {instrumentLabel(selected.instrumentId.id)}
                  </span>
                </div>
              ))}
              <p style={{ margin: '10px 0 0', fontSize: 11.5, lineHeight: 1.5 }}>
                The funds stay in your wallet, locked for these payments. Anything unpaid when the
                reservation ends, or when you cancel, is released back to you. Network or wallet
                transaction fees may also apply; your wallet shows them before you approve.
              </p>
            </div>
          )}
          {fund.isError && (
            <p style={{ margin: '12px 0 0', color: 'var(--danger)', fontSize: 12 }}>
              {(fund.error as Error).message}
            </p>
          )}
          {submissionMessage && (
            <p style={{ margin: '12px 0 0', color: 'var(--accent)', fontSize: 12, lineHeight: 1.5 }}>
              {submissionMessage}
            </p>
          )}
        </form>
      </Modal>
    </div>
  );
}

function PayerBody({
  record,
  unit,
  now,
  closed,
  copied,
  onCopy,
}: {
  readonly record: DistributionRecord;
  readonly unit: string;
  readonly now: number;
  readonly closed: boolean;
  readonly copied: string | null;
  readonly onCopy: (streamId: string, owner: string) => Promise<void>;
}) {
  const perPeriod = new Decimal(record.grossAmountPerPeriod ?? 0);
  const reserved = new Decimal(record.totalFunded ?? 0).minus(record.totalGrossSettled ?? 0);
  const scheduled = scheduledPeriods(record);
  const authorizedCount = record.legs.filter((leg) => isAuthorized(record, leg.receiver)).length;
  const estimate = perPeriod.times(elapsedPeriods(record, now));
  const paid = new Decimal(record.totalGrossSettled ?? 0);
  const funded = record.status !== 'AwaitingFunding' || reserved.gt(0);
  const active = !closed && record.status === 'DistributionActive';
  const next = nextPayment(record);
  return (
    <>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, margin: '18px 0' }}>
        {active && next ? (
          <>
            <Metric label="Next payment" value={formatWhen(next.at)} emphasis mono={false} />
            <Metric label="Next amount" value={`${trim(perPeriod)} ${unit}`} emphasis />
            <Metric label="Total paid" value={`${trim(paid)} ${unit}`} />
            <Metric label="Remaining reserved" value={`${trim(reserved)} ${unit}`} />
          </>
        ) : (
          <>
            <Metric label="Per period" value={`${trim(perPeriod)} ${unit}`} />
            <Metric label={closed ? 'Total paid' : 'Reserved now'} value={`${trim(closed ? paid : reserved)} ${unit}`} />
          </>
        )}
        <Metric
          label="Payments made"
          value={`${record.settlementCount}${scheduled !== undefined ? ` of ${scheduled}` : ''}`}
        />
        {!closed && !active && (
          <Metric label="Recipients authorized" value={`${authorizedCount} of ${record.legs.length}`} />
        )}
      </div>

      {!closed && funded && (
        <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', fontSize: 11.5, color: 'var(--fg-3)', marginBottom: 14 }}>
          {!active && (
            <span>
              Paid out: <span className="mono" style={{ color: 'var(--fg)' }}>{trim(paid)} {unit}</span>
            </span>
          )}
          <span title="Periods that have ended since the start, times the amount per period. Payments go out one period at a time once every recipient has authorized.">
            Due so far (estimate): <span className="mono" style={{ color: 'var(--fg)' }}>{trim(estimate)} {unit}</span>
          </span>
          {record.currentSettlementDeadline && (
            <span>
              Reservation ends: <span style={{ color: 'var(--fg)' }}>{formatWhen(record.currentSettlementDeadline)}</span>
            </span>
          )}
        </div>
      )}

      <div style={{ borderTop: '1px solid var(--line)', paddingTop: 12 }}>
        <div style={{ ...eyebrowStyle, marginBottom: 8 }}>Recipients</div>
        <div style={{ display: 'grid', gap: 6 }}>
          {record.legs.map((leg, index) => {
            const authorized = isAuthorized(record, leg.receiver);
            const state = closed
              ? effectiveStatus(record) === 'DistributionCompleted'
                ? 'Finished'
                : null
              : record.status === 'AwaitingFunding' && !authorized
                ? 'Invite after funding'
                : authorized
                  ? 'Authorized'
                  : 'Awaiting authorization';
            const copyKey = `${record.streamId}|${leg.receiver.owner}`;
            return (
              <div
                key={leg.legId}
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'minmax(0, 1fr) auto auto auto',
                  gap: 12,
                  alignItems: 'center',
                  padding: '7px 10px',
                  borderRadius: 8,
                  background: 'var(--card-2)',
                  fontSize: 12.5,
                }}
              >
                <span title={leg.receiver.owner} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--fg)' }}>
                  {displayName(leg.receiver.owner)}
                </span>
                <span className="mono" style={{ color: 'var(--fg-2)' }}>
                  {trim(legAmount(record, index))} {unit}
                </span>
                {state ? (
                  <span
                    style={{
                      fontSize: 11,
                      padding: '2px 8px',
                      borderRadius: 999,
                      color: authorized || state === 'Finished' ? 'var(--success, var(--accent))' : 'var(--fg-3)',
                      background: authorized || state === 'Finished' ? 'var(--accent-soft)' : 'transparent',
                      border: authorized || state === 'Finished' ? 'none' : '1px solid var(--line-2)',
                    }}
                  >
                    {state}
                  </span>
                ) : (
                  <span />
                )}
                {!closed && !authorized ? (
                  <button
                    className="btn btn-ghost btn-sm"
                    onClick={() => void onCopy(record.streamId, leg.receiver.owner)}
                    title="Copy the link this recipient opens to authorize receipt"
                  >
                    {copied === copyKey ? <Check size={13} /> : <Copy size={13} />}
                    {copied === copyKey ? 'Copied' : 'Copy invite'}
                  </button>
                ) : (
                  <span />
                )}
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}

function RecipientBody({ record, unit }: { readonly record: DistributionRecord; readonly unit: string }) {
  const ownAuthorized = record.legs.every((leg) => isAuthorized(record, leg.receiver));
  return (
    <>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, margin: '18px 0 6px' }}>
        <Metric label="You receive per period" value={`${fmtAmount(record.ownAmountPerPeriod ?? '0')} ${unit}`} />
        <Metric label="Paid to you" value={`${fmtAmount(record.ownSettledTotal ?? '0')} ${unit}`} />
        <Metric label="Your authorization" value={
            ownAuthorized
              ? 'Authorized'
              : effectiveStatus(record) === 'DistributionCompleted'
                ? 'Finished'
                : effectiveStatus(record) === 'DistributionCancelled'
                  ? 'Cancelled'
                  : 'Not yet'
          } />
      </div>
      {effectiveStatus(record) === 'AwaitingFunding' && (
        <p style={{ margin: '10px 0 0', fontSize: 12, color: 'var(--fg-3)' }}>
          Waiting for the payer to reserve the funds. You can authorize receipt after that.
        </p>
      )}
    </>
  );
}
