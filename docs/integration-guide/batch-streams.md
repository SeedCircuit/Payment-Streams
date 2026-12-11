# Batch Streams

A batch stream pays a fixed amount to a list of recipients every period, from
the payer's own wallet. It is the self-service form of a
[multi-recipient distribution](./multi-recipient-distributions.md): the payer
creates it in the dashboard, reserves the funds as a Token Standard V2
allocation, and each recipient authorizes receipt once. The operator then
settles every period as it falls due.

Funds never leave the payer's wallet until a period is paid. The operator is
the allocation's executor; it can settle a due period or release the
reservation, and nothing else.

## Lifecycle

| Step | Who | What happens |
| ---- | --- | ------------ |
| Create | Payer | `POST /api/distributions` records recipients, amounts and schedule. No funds move. |
| Fund | Payer | The payer's wallet creates one V2 allocation for the periods being funded. The amount is locked in the payer's wallet. |
| Invite | Payer | The dashboard shows an invite link per recipient: `/distributions/invite/<streamId>`. |
| Authorize | Recipient | The recipient's wallet creates a receiver-side allocation. This moves no tokens. |
| Activate | Operator | Once every recipient has authorized, the batch becomes active. |
| Settle | Operator | Each due period is paid atomically to all recipients with `SettlementFactory_SettleBatch`. |
| Close | — | After the last funded period is paid the record returns to awaiting funding with every scheduled period paid; the dashboard shows it as completed. |

Payments are stepped: each recipient receives its full amount at the end of
each period. The dashboard's running "due so far" figure is an estimate.

Periods that fall due before everyone has authorized are paid in catch-up once
the batch activates, as long as that happens before the funding deadline. After
the deadline the payer must fund again.

## Creating a batch stream

A signed-in payer can create a batch stream for itself. The proxy:

- requires `payerAccount.owner` to be the caller (otherwise `403 role_mismatch`);
- accepts fixed-amount legs only, each greater than zero with at most 10
  decimal places and no more than the asset allows;
- requires distinct recipients, none of them the payer, at most 25;
- assigns leg ids `r1`…`rn` and computes the gross amount per period itself;
- requires a period of at least 5 minutes, a start no more than 5 minutes in the
  past, and an end that is a whole number of periods (1 to 52) after the start;
- forces allocation-backed funding;
- accepts only assets with a configured distribution registry.

Send an `Idempotency-Key` header (or `idempotencyKey` in the body). The stream
id is derived from the payer and the key, so a retry returns the existing batch
(`200`, `existing: true`) instead of creating another.

Limits answer `429` with a `reason`:

| Reason | Limit | Env var | Default |
| ------ | ----- | ------- | ------: |
| `batch_stream_rate_limited` | creates per payer per hour | `PROXY_DISTRIBUTION_CREATES_PER_HOUR` | 10 |
| `batch_stream_pending_limit` | unfunded or unauthorized batches per payer | `PROXY_DISTRIBUTION_MAX_PENDING_PER_PAYER` | 3 |
| `batch_stream_daily_limit` | self-service creates per deployment per day | `PROXY_DISTRIBUTION_DAILY_CREATE_LIMIT` | 50 |

Requests with the service token keep the operator path, which accepts any
distribution the ledger model allows.

## Privacy

`GET /api/distributions` and `GET /api/distributions/:id` return the full record
only to the payer and to operator readers. A recipient sees the schedule,
status and payer, its own legs, its own amount per period
(`ownAmountPerPeriod`), its own settled total (`ownSettledTotal`) and its own
authorization. Other recipients, totals and allocation ids are removed.

## Cancelling and recovering funds

`POST /api/distributions/:id/cancel` is open to the payer and to the service
token. The proxy:

1. lists every live allocation of the batch (the payer's and each recipient's);
2. cancels each one as the operator with `Allocation_Cancel`, using the
   registry's cancel choice context;
3. checks again that none is left, and answers `409 allocation_release_incomplete`
   if one is;
4. only then marks the record cancelled.

This covers each case:

| Case | Result |
| ---- | ------ |
| Not funded yet | The record is cancelled; nothing was locked. |
| Funded, recipients still pending | The whole reservation returns to the payer. |
| Part paid | The unpaid remainder returns to the payer. |
| A recipient never authorizes | Cancel, or use "Recreate without pending recipients" in the dashboard. |
| Allocation expired or withdrawn | Reconcile (below) finds it gone and cancels the record. |

After the funding deadline the payer can also withdraw the allocation from its
own wallet. If the operator is unavailable, the deployment can cancel on the
payer's behalf:

```bash
node scripts/distribution-operator.mjs cancel <streamId>
```

## Reconciling after a crash

If the operator submits a settlement and stops before recording it, the record
still points at an allocation that the settlement consumed.
`prepare-settlement` then answers `409 needs_reconcile`, so the operator never
settles twice.

`POST /api/distributions/:id/reconcile` (service token) looks up how the
current allocation was archived:

| Finding | Action | `state` |
| ------- | ------ | ------- |
| Our `SettleBatch` for this batch and the next period | Records the settlement with the update id | `recorded` |
| Cancelled, withdrawn or expired | Releases what is left and cancels the record | `released` |
| Still live, before the deadline | Nothing | `live` |
| Still live, after the deadline | Releases it and cancels the record | `released` |
| Anything else | `409 reconcile_unclassified` for a person to inspect | — |

The reference operator calls reconcile on every tick before settling. To test
recovery, run it once with `--crash-after-submit`, which exits after the
settlement is submitted and before it is recorded; the next run records it.

## Attribution

Each settlement's `ExtraArgs.meta` carries:

| Key | Value |
| --- | ----- |
| `cantonstreams.dev/stream-id` | the batch's stream id |
| `cantonstreams.dev/ref` | `<streamId>:cycle-<n>` |
| `cantonstreams.dev/period` | the period number |
| `cantonstreams.dev/legs` | the leg ids paid |
| `cantonstreams.dev/settled-at` | when the period was settled |
| `cantonstreams.dev/activated-at` | when the batch activated, if known |
| `cantonstreams.dev/app` | `CANTON_STREAMS_APP_ID` |
| `cantonstreams.dev/integrator` | the payer's app id from `PROXY_INTEGRATORS_FILE` |

The integrator comes from the deployment's registry (same format as
`config/integrators.example.json`), never from the caller. Transfer legs keep
the meta fixed when each recipient authorized, so per-recipient attribution is
the leg's `transferLegId` together with the stream id.
`scripts/scan-usage-report.mjs` reports distribution records, recipient
relationships (distinct `<streamId>/<legId>`), settlements and the activation
and settlement time ranges per app.

## Configuration

| Env var | Purpose |
| ------- | ------- |
| `PROXY_DISTRIBUTION_OPERATOR` | Operator party that hosts records and executes settlements |
| `PROXY_DISTRIBUTION_STATE_FILE` | Activation times and create counts; defaults next to the V1 state file |
| `PROXY_INTEGRATORS_FILE` | Integrator registry used for `cantonstreams.dev/integrator` |
| `PROXY_DISTRIBUTION_CREATES_PER_HOUR` | Creates per payer per hour |
| `PROXY_DISTRIBUTION_MAX_PENDING_PER_PAYER` | Unfunded or unauthorized batches per payer |
| `PROXY_DISTRIBUTION_DAILY_CREATE_LIMIT` | Self-service creates per deployment per day |
