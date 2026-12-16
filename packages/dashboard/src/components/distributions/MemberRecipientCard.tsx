import Decimal from 'decimal.js';
import { useNavigate } from 'react-router';
import { WalletCards } from 'lucide-react';
import type { DistributionAccount, DistributionRecord } from '../../api/client.js';
import { displayName, fmtAmount, instrumentLabel } from '../../lib/format.js';
import { memberNotStarted, memberStatus, memberStatusLabel, startsIn } from '../../lib/batchGroups.js';
import { cadence, formatSpan, fundedPeriods, isAuthorized, nextPayment, scheduledPeriods } from '../../lib/distributionSchedule.js';
import { useNow } from '../primitives/useNow.js';
import { Metric, StatusChip, formatWhen } from './shared.js';

export function MemberRecipientCard({
  record,
  party,
  focused,
  authorizing,
  message,
  error,
  onAuthorize,
}: {
  readonly record: DistributionRecord;
  readonly party: string | null;
  readonly focused: boolean;
  readonly authorizing: boolean;
  readonly message?: string;
  readonly error?: string;
  readonly onAuthorize: (record: DistributionRecord, account: DistributionAccount) => void;
}) {
  const navigate = useNavigate();
  const unit = instrumentLabel(record.instrumentId.id);
  const status = memberStatus(record);
  const scheduled = scheduledPeriods(record);
  const now = useNow(15_000);
  const notStarted = memberNotStarted(record, now);
  const firstPayment = notStarted ? nextPayment(record)?.at : undefined;
  const pending =
    record.status === 'AwaitingRecipients' && !record.replacedBy
      ? record.legs.filter((leg) => leg.receiver.owner === party && !isAuthorized(record, leg.receiver))
      : [];
  const ownAmount = new Decimal(record.ownAmountPerPeriod ?? 0);
  const funded = fundedPeriods(record);
  const replaced = status === 'Replaced';

  return (
    <article
      id={`batch-${record.streamId}`}
      className="card"
      style={{
        padding: 20,
        opacity: replaced ? 0.6 : 1,
        outline: focused ? '2px solid var(--accent)' : undefined,
        outlineOffset: 2,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
        <div>
          <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--fg)' }}>
            {record.name ?? `From ${displayName(record.payerAccount.owner)}`}
          </div>
          <div style={{ marginTop: 5, fontSize: 11.5, color: 'var(--fg-4)' }}>
            {record.name && `From ${displayName(record.payerAccount.owner)} · `}
            {cadence(record.periodSeconds)} · {unit}
            {scheduled !== undefined && ` · ${scheduled} payments · runs for ${formatSpan(record.periodSeconds * scheduled)}`} · starts{' '}
            {formatWhen(record.startTime)}
          </div>
        </div>
        <StatusChip
          label={memberStatusLabel(record, now)}
          tone={notStarted ? 'muted' : status === 'Active' || status === 'Finished' ? 'good' : status === 'Paused' ? 'warn' : status === 'Stopped' ? 'danger' : 'muted'}
        />
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, margin: '18px 0 6px' }}>
        <Metric label="You receive per period" value={`${fmtAmount(ownAmount.toFixed())} ${unit}`} />
        <Metric label="Paid to you" value={`${fmtAmount(record.ownSettledTotal ?? '0')} ${unit}`} />
        {scheduled !== undefined && (
          <Metric label="Total scheduled" value={`${fmtAmount(ownAmount.times(scheduled).toFixed())} ${unit}`} />
        )}
        {scheduled !== undefined && funded > 0 && (
          <Metric
            label="Reserved by the payer"
            value={funded >= scheduled ? `All ${scheduled} payments` : `${funded} of ${scheduled} payments`}
          />
        )}
      </div>
      {scheduled !== undefined && funded > 0 && funded < scheduled && (
        <p style={{ margin: '10px 0 0', fontSize: 12, color: 'var(--warn)' }}>
          Only {funded} of {scheduled} scheduled payments ({fmtAmount(ownAmount.times(funded).toFixed())} of{' '}
          {fmtAmount(ownAmount.times(scheduled).toFixed())} {unit}) are reserved. Payments stop after payment {funded}{' '}
          unless the payer reserves more.
        </p>
      )}

      {status === 'AwaitingFunding' && (
        <p style={{ margin: '10px 0 0', fontSize: 12, color: 'var(--fg-3)' }}>
          Waiting for the payer to reserve the funds. You can authorize receipt after that.
        </p>
      )}
      {status === 'AwaitingAuthorization' && (
        <p style={{ margin: '10px 0 0', fontSize: 12, color: 'var(--fg-3)' }}>
          {Date.parse(record.startTime) > now
            ? `Authorize receipt now; payments are scheduled to start ${formatWhen(record.startTime)} (${startsIn(new Date(record.startTime), now)}).`
            : 'Payments start as soon as you authorize; any already due are paid straight away.'}
        </p>
      )}
      {notStarted && (
        <p style={{ margin: '10px 0 0', fontSize: 12, color: 'var(--fg-3)' }}>
          Payments start {formatWhen(record.startTime)} ({startsIn(new Date(record.startTime), now)})
          {firstPayment ? `; your first payment arrives ${formatWhen(firstPayment)}` : ''}.
        </p>
      )}
      {status === 'Paused' && (
        <p style={{ margin: '10px 0 0', fontSize: 12, color: 'var(--fg-3)' }}>
          The payer has paused your payments. Held payments are paid in catch-up when they resume.
        </p>
      )}
      {status === 'Stopped' && (
        <p style={{ margin: '10px 0 0', fontSize: 12, color: 'var(--fg-3)' }}>
          The payer stopped these payments. You keep everything already paid to you.
        </p>
      )}
      {replaced && (
        <p style={{ margin: '10px 0 0', fontSize: 12, color: 'var(--fg-3)' }}>
          The payer changed your amount. Authorize the new amount to keep receiving payments.
        </p>
      )}

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16, flexWrap: 'wrap' }}>
        {replaced && record.replacedBy && (
          <button
            className="btn btn-secondary"
            onClick={() => navigate(`/distributions/invite/${encodeURIComponent(record.replacedBy!)}`)}
          >
            Open the new invitation
          </button>
        )}
        {pending.map((leg) => (
          <button
            key={`${leg.receiver.owner}|${leg.receiver.provider ?? ''}|${leg.receiver.id}`}
            className="btn btn-primary"
            disabled={authorizing}
            onClick={() => onAuthorize(record, leg.receiver)}
          >
            <WalletCards size={14} />
            {authorizing ? 'Waiting for wallet…' : 'Authorize receipt'}
          </button>
        ))}
      </div>
      {message && <p style={{ margin: '12px 0 0', color: 'var(--accent)', fontSize: 12 }}>{message}</p>}
      {error && pending.length > 0 && (
        <p style={{ margin: '12px 0 0', color: 'var(--danger)', fontSize: 12 }}>{error}</p>
      )}
    </article>
  );
}
