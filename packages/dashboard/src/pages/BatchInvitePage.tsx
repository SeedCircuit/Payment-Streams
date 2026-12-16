import { useState } from 'react';
import Decimal from 'decimal.js';
import { useNavigate, useParams } from 'react-router';
import { ShieldCheck, WalletCards } from 'lucide-react';
import type { DistributionRecord } from '../api/client.js';
import {
  useAuthorizeDistributionReceipt,
  useDistributions,
} from '../hooks/useDistributions.js';
import { useAuth } from '../store/auth.js';
import { displayName, fmtAmount, instrumentLabel } from '../lib/format.js';
import { ErrorState, PageHeader, Skeleton } from '../components/common/index.js';
import { StatusBadge } from '../components/primitives/StatusBadge.js';
import { cadence, effectiveStatus, fundedPeriods, scheduledPeriods, statusLabel } from '../lib/distributionSchedule.js';
import { authorizedMessage, memberStatus, memberStatusLabel } from '../lib/batchGroups.js';

function formatWhen(value: string): string {
  return new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function BatchInvitePage() {
  const { streamId = '' } = useParams();
  const { party } = useAuth();
  const navigate = useNavigate();
  const distributions = useDistributions({ streamId });
  const authorize = useAuthorizeDistributionReceipt();
  const [message, setMessage] = useState<string | null>(null);
  const record: DistributionRecord | undefined =
    distributions.data?.find((candidate) => candidate.streamId === streamId) ?? distributions.data?.[0];

  if (distributions.isPending) {
    return (
      <div style={{ paddingTop: 28, maxWidth: 640 }}>
        <Skeleton.Row count={1} height={260} />
      </div>
    );
  }
  if (distributions.isError) {
    return (
      <div style={{ paddingTop: 28, maxWidth: 640 }}>
        <ErrorState error={distributions.error} title="Could not load this invitation" onRetry={() => distributions.refetch()} />
      </div>
    );
  }
  if (!record) {
    return (
      <div style={{ paddingTop: 28, maxWidth: 640 }}>
        <PageHeader title="Payment invitation" />
        <div className="card" style={{ padding: 24, fontSize: 13, lineHeight: 1.6, color: 'var(--fg-2)' }}>
          This invitation is not addressed to the wallet you signed in with. Sign in with the wallet
          the payer is paying, or ask the payer for a new link.
        </div>
      </div>
    );
  }

  const isStream = record.kind === 'stream' && Boolean(record.batchId);
  const ownPage = isStream
    ? `/reserved/${encodeURIComponent(record.batchId!)}`
    : `/distributions?stream=${encodeURIComponent(record.batchId ?? record.streamId)}`;

  if (record.viewerRole !== 'recipient') {
    return (
      <div style={{ paddingTop: 28, maxWidth: 640 }}>
        <PageHeader title="Payment invitation" />
        <div className="card" style={{ padding: 24, fontSize: 13, lineHeight: 1.6, color: 'var(--fg-2)' }}>
          {isStream
            ? 'This is the link for your own stream. Send it to the recipient; they open it with their own wallet.'
            : 'This is the invite link for your own batch stream. Send it to the recipients you added; each of them opens it with their own wallet.'}
          <div style={{ marginTop: 14 }}>
            <button className="btn btn-secondary" onClick={() => navigate(ownPage)}>
              {isStream ? 'Open the stream' : 'Open the batch stream'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const unit = instrumentLabel(record.instrumentId.id);
  const ownLegs = record.legs.filter((leg) => leg.receiver.owner === party);
  const pending = ownLegs.filter(
    (leg) =>
      !record.recipientAuthorizations.some(
        (authorization) =>
          authorization.receiver.owner === leg.receiver.owner &&
          authorization.receiver.id === leg.receiver.id,
      ),
  );
  const scheduled = scheduledPeriods(record);
  const isMember = Boolean(record.batchId);
  const replacedBy = record.replacedBy;
  const canAuthorize = record.status === 'AwaitingRecipients' && pending.length > 0 && !replacedBy;

  const submit = async () => {
    if (!party) return;
    setMessage(null);
    try {
      for (const leg of pending) {
        const result = await authorize.mutateAsync({ record, receiverParty: party, receiverAccount: leg.receiver });
        setMessage(
          result.confirmation === 'confirmed'
            ? isMember
              ? authorizedMessage(record, Date.now())
              : 'Receipt authorized. Payments start once every recipient has authorized.'
            : 'Your wallet accepted the authorization but did not confirm it yet. Do not authorize again; this page updates shortly.',
        );
      }
    } catch {
      return;
    }
  };

  return (
    <div style={{ paddingTop: 28, maxWidth: 640 }}>
      <PageHeader
        title="Payment invitation"
        subtitle={`${displayName(record.payerAccount.owner)} wants to pay you on a schedule${record.name ? `: ${record.name}` : ''}`}
      />
      <article className="card" style={{ padding: 22, display: 'grid', gap: 16 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <div>
            <div style={{ fontSize: 11.5, color: 'var(--fg-4)' }}>You receive</div>
            <div className="mono" style={{ fontSize: 24, color: 'var(--fg)', marginTop: 4 }}>
              {fmtAmount(record.ownAmountPerPeriod ?? '0')} {unit}
            </div>
            <div style={{ fontSize: 12, color: 'var(--fg-3)', marginTop: 2 }}>
              {cadence(record.periodSeconds).toLowerCase()}
              {scheduled !== undefined && ` × ${scheduled} payments`}
            </div>
            {scheduled !== undefined && (
              <div style={{ fontSize: 13, color: 'var(--fg-2)', marginTop: 6 }}>
                Total scheduled:{' '}
                <span className="mono" style={{ color: 'var(--fg)' }}>
                  {fmtAmount(new Decimal(record.ownAmountPerPeriod ?? '0').times(scheduled).toFixed())} {unit}
                </span>
              </div>
            )}
            {scheduled !== undefined && fundedPeriods(record) > 0 && (
              <div
                style={{
                  fontSize: 12,
                  marginTop: 4,
                  color: fundedPeriods(record) < scheduled ? 'var(--warn)' : 'var(--fg-3)',
                }}
              >
                {fundedPeriods(record) < scheduled
                  ? `Only ${fundedPeriods(record)} of ${scheduled} payments are reserved by the payer`
                  : `All ${scheduled} payments are reserved by the payer`}
              </div>
            )}
          </div>
          {isMember ? (
            <StatusBadge status={memberStatusLabel(record, Date.now())} />
          ) : (
            <StatusBadge status={statusLabel(effectiveStatus(record))} />
          )}
        </div>

        <dl style={{ margin: 0, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '8px 18px', fontSize: 12.5 }}>
          <dt style={{ color: 'var(--fg-4)' }}>From</dt>
          <dd style={{ margin: 0, color: 'var(--fg)', wordBreak: 'break-all' }} title={record.payerAccount.owner}>
            {displayName(record.payerAccount.owner)}
          </dd>
          <dt style={{ color: 'var(--fg-4)' }}>First payment</dt>
          <dd style={{ margin: 0, color: 'var(--fg)' }}>
            {formatWhen(new Date(new Date(record.startTime).getTime() + record.periodSeconds * 1000).toISOString())}
          </dd>
          {record.currentSettlementDeadline && (
            <>
              <dt style={{ color: 'var(--fg-4)' }}>Authorize by</dt>
              <dd style={{ margin: 0, color: 'var(--fg)' }}>{formatWhen(record.currentSettlementDeadline)}</dd>
            </>
          )}
          <dt style={{ color: 'var(--fg-4)' }}>Paid to you so far</dt>
          <dd className="mono" style={{ margin: 0, color: 'var(--fg)' }}>
            {fmtAmount(record.ownSettledTotal ?? '0')} {unit}
          </dd>
        </dl>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'auto 1fr',
            gap: 10,
            padding: 12,
            borderRadius: 10,
            background: 'var(--card-2)',
            fontSize: 12,
            lineHeight: 1.55,
            color: 'var(--fg-2)',
          }}
        >
          <ShieldCheck size={16} style={{ color: 'var(--accent)', marginTop: 2 }} />
          <div>
            Authorizing receipt does not transfer or deduct any tokens from your wallet. Network or
            wallet fees may still apply.
            {isMember ? (
              <div style={{ marginTop: 6, color: 'var(--fg-3)' }}>
                Payments start as soon as you authorize; periods already due are paid in catch-up
                while the funding lasts.{isStream ? '' : ' You do not wait for anyone else in the batch.'}
              </div>
            ) : (
              <div style={{ marginTop: 6, color: 'var(--fg-3)' }}>
                Payments start once every recipient has authorized. Periods that end before then are
                paid in catch-up afterwards, as long as that happens before the reservation ends.
                After that the payer has to fund the batch again.
              </div>
            )}
          </div>
        </div>

        {effectiveStatus(record) === 'AwaitingFunding' && (
          <p style={{ margin: 0, fontSize: 12.5, color: 'var(--fg-3)' }}>
            The payer has not reserved the funds yet. Keep this link and come back after they do.
          </p>
        )}
        {replacedBy && (
          <p style={{ margin: 0, fontSize: 12.5, color: 'var(--fg-2)' }}>
            The payer changed the amount for this invitation. Open the new invitation to authorize the
            new amount.
          </p>
        )}
        {isMember && !replacedBy && memberStatus(record) === 'Stopped' && (
          <p style={{ margin: 0, fontSize: 12.5, color: 'var(--fg-3)' }}>
            The payer stopped these payments. You keep everything already paid to you.
          </p>
        )}
        {!replacedBy && !canAuthorize && effectiveStatus(record) !== 'AwaitingFunding' && pending.length === 0 && (
          <p style={{ margin: 0, fontSize: 12.5, color: 'var(--accent)' }}>You have authorized receipt.</p>
        )}
        {message && <p style={{ margin: 0, fontSize: 12.5, color: 'var(--accent)' }}>{message}</p>}
        {authorize.isError && (
          <p style={{ margin: 0, fontSize: 12.5, color: 'var(--danger)' }}>{(authorize.error as Error).message}</p>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button className="btn btn-secondary" onClick={() => navigate(isStream ? ownPage : '/distributions')}>
            {isStream ? 'View this stream' : 'View my batch streams'}
          </button>
          {replacedBy && (
            <button
              className="btn btn-primary"
              onClick={() => navigate(`/distributions/invite/${encodeURIComponent(replacedBy)}`)}
            >
              Open the new invitation
            </button>
          )}
          {canAuthorize && (
            <button className="btn btn-primary" disabled={authorize.isPending} onClick={() => void submit()}>
              <WalletCards size={14} />
              {authorize.isPending ? 'Waiting for wallet…' : 'Authorize receipt'}
            </button>
          )}
        </div>
      </article>
    </div>
  );
}
