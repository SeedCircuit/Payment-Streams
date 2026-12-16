import { useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { ArrowLeft } from 'lucide-react';
import type { DistributionAccount, DistributionRecord } from '../api/client.js';
import { useAuthorizeDistributionReceipt, useDistributions } from '../hooks/useDistributions.js';
import { useAuth } from '../store/auth.js';
import { ErrorState, PageHeader, Skeleton } from '../components/common/index.js';
import { ReservedStreamCard } from '../components/streams/ReservedStreamCard.js';
import { MemberRecipientCard } from '../components/distributions/MemberRecipientCard.js';
import { authorizedMessage } from '../lib/batchGroups.js';

export function ReservedStreamPage() {
  const { batchId = '' } = useParams();
  const { party } = useAuth();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const distributions = useDistributions();
  const authorize = useAuthorizeDistributionReceipt();
  const [autoFund, setAutoFund] = useState(false);
  const [message, setMessage] = useState<{ recordId: string; text: string } | null>(null);

  const members = (distributions.data ?? []).filter((record) => record.batchId === batchId);
  const isPayer = members.some(
    (record) => record.payerAccount.owner === party && record.viewerRole !== 'recipient',
  );

  useEffect(() => {
    if (params.get('fund') !== '1' || members.length === 0) return;
    if (isPayer) setAutoFund(true);
    const next = new URLSearchParams(params);
    next.delete('fund');
    setParams(next, { replace: true });
  }, [members.length, isPayer]);

  const authorizeReceipt = async (record: DistributionRecord, account: DistributionAccount) => {
    if (!party) return;
    setMessage(null);
    try {
      const result = await authorize.mutateAsync({
        record,
        receiverParty: party,
        receiverAccount: account,
      });
      setMessage({
        recordId: record.contractId,
        text:
          result.confirmation === 'confirmed'
            ? authorizedMessage(record, Date.now())
            : 'Your wallet accepted the authorization but has not confirmed it yet. Do not authorize again; this page updates shortly.',
      });
    } catch {
      return;
    }
  };

  return (
    <div style={{ paddingTop: 28, maxWidth: 860 }}>
      <button
        className="btn btn-ghost"
        style={{ marginBottom: 10 }}
        onClick={() => navigate('/streams')}
        type="button"
      >
        <ArrowLeft size={14} /> Streams
      </button>
      <PageHeader title="Stream" />
      {distributions.isPending && <Skeleton.Row count={1} height={280} />}
      {distributions.isError && (
        <ErrorState
          error={distributions.error}
          title="Could not load this stream"
          onRetry={() => distributions.refetch()}
        />
      )}
      {!distributions.isPending && !distributions.isError && members.length === 0 && (
        <div className="card" style={{ padding: 24, fontSize: 13, color: 'var(--fg-2)' }}>
          This stream is not visible to the wallet you signed in with.
        </div>
      )}
      {members.length > 0 && isPayer && (
        <ReservedStreamCard
          stream={{ batchId, ...(members[0]!.name ? { name: members[0]!.name } : {}), members }}
          party={party}
          autoFund={autoFund}
          onAutoFundConsumed={() => setAutoFund(false)}
        />
      )}
      {members.length > 0 && !isPayer && (
        <div style={{ display: 'grid', gap: 14 }}>
          {members.map((record) => (
            <MemberRecipientCard
              key={record.contractId}
              record={record}
              party={party}
              focused={false}
              authorizing={authorize.isPending}
              onAuthorize={(target, account) => void authorizeReceipt(target, account)}
              {...(message?.recordId === record.contractId ? { message: message.text } : {})}
              {...(authorize.isError && authorize.variables?.record.contractId === record.contractId
                ? { error: (authorize.error as Error).message }
                : {})}
            />
          ))}
        </div>
      )}
    </div>
  );
}
