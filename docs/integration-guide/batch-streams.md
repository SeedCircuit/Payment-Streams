# Batch Streams

A batch stream pays a fixed amount to a list of recipients every period, from
the payer's own wallet. It is the self-service form of a
[multi-recipient distribution](./multi-recipient-distributions.md): the payer
creates it in the dashboard, reserves the funds as a Token Standard V2
allocation, and each recipient authorizes receipt once. The operator then
settles every period as it falls due.

Each recipient is its own stream inside the batch. A recipient starts being
paid as soon as it authorizes, without waiting for the others, and the payer
can pause, stop or change one recipient without touching the rest.

Funds never leave the payer's wallet until a period is paid. The operator is
the allocation's executor; it can settle a due period or release the
reservation, and nothing else.

## Lifecycle

| Step | Who | What happens |
| ---- | --- | ------------ |
| Create | Payer | `POST /api/distributions` records one stream per recipient (`<batchId>.r1`, `<batchId>.r2`, …) in one transaction. No funds move. |
| Fund | Payer | `POST /api/batches/:batchId/prepare-funding`: the payer's wallet creates one V2 allocation for every recipient and every funded period. The amount is locked in the payer's wallet. |
| Invite | Payer | The dashboard shows an invite link per recipient: `/distributions/invite/<batchId>.rN`. |
| Authorize | Recipient | The recipient's wallet creates a receiver-side allocation for its own stream. This moves no tokens. |
| Activate | Operator | That recipient's stream becomes active. The others are not affected. |
| Settle | Operator | Each tick, one `SettlementFactory_SettleBatch` pays every active recipient whose period has fallen due, from the shared allocation. |
| Close | — | A recipient whose funded periods are all paid shows as finished; the batch completes when every recipient has. |

Payments are stepped: each recipient receives its full amount at the end of
each period. The dashboard's running "due so far" figure is an estimate.

Periods that fall due before a recipient authorizes are paid to it in catch-up
once it does, as long as that happens before the funding deadline. A batch is
funded once, for its whole schedule: `prepare-funding` answers
`400 full_funding_required` for fewer periods than scheduled, so what a
recipient is shown as scheduled is also reserved. Recipients see
`fundedPeriods` on their own view. To pay more periods, create a new batch.
A stream has at most 80 payments by default, so per-minute periods suit
testing; for streams that run for weeks or months, pay daily or weekly.

Batches created before per-recipient streams are a single record with every
recipient on it. They keep the old behaviour: they activate only when everyone
has authorized and are paid all together.

## Creating a batch stream

A signed-in payer can create a batch stream for itself. The proxy:

- requires `payerAccount.owner` to be the caller (otherwise `403 role_mismatch`);
- accepts fixed-amount legs only, each greater than zero with at most 10
  decimal places and no more than the asset allows;
- requires distinct recipients, none of them the payer, at most 25;
- assigns leg ids `r1`…`rn` and computes the gross amount per period itself;
- requires a period of at least 5 minutes (`PROXY_BATCH_MIN_PERIOD_SECONDS`, never
  below 60; build the dashboard with the same `VITE_BATCH_MIN_PERIOD_SECONDS`) and at
  most 31 days, a start no more than 5 minutes in the
  past, and an end that is a whole number of periods after the start, from 1 to
  80 (`PROXY_BATCH_MAX_PERIODS`; build the dashboard with the same
  `VITE_BATCH_MAX_PERIODS`);
- forces allocation-backed funding;
- accepts only assets with a configured distribution registry.

Send an `Idempotency-Key` header (or `idempotencyKey` in the body). The stream
id is derived from the payer and the key, so a retry returns the existing batch
(`200`, `existing: true`) instead of creating another. Reusing a key with a
different asset, schedule, recipient list (including its order), amount or name
answers `409 idempotency_key_reused`.

An optional `name` (at most 80 characters, no control characters or `<` `>`)
labels the batch for the payer and its recipients, for example
"December engineering payroll". The proxy keeps it in its state file, not on
the ledger.

### Single-recipient streams

`kind: "stream"` creates a stream to one recipient on the same model: the payer
reserves the total in its own wallet, the recipient authorizes receipt once, and
the operator pays each period. It answers `400` unless there is exactly one leg.
The proxy keeps the kind in its state file, written before the ledger create,
and returns `kind: "stream"` on the record, so the dashboard lists it under
Streams rather than Batch streams. Repeating the create with the same
`Idempotency-Key` restores a kind missing from the state file, and answers
`409 idempotency_key_reused` if the kind differs. Back up the state file with
the proxy: it also holds names, activation times and open incidents. A
stream is managed with the same routes as a batch: fund it with
`/api/batches/:batchId/prepare-funding`, pause or resume its one recipient, and
stop it with `/api/batches/:batchId/cancel`. The dashboard's "Create a stream"
uses this by default and keeps "approve each payment" as an alternative.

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

The recipient's authorization request carries only that recipient's own leg,
and the contracts disclosed to its wallet are the asset's shared rules, so the
wallet preview shows nothing about other recipients.

The settlement itself is less private for some assets. Canton Coin is a public
asset: its settlement factory makes every sender and receiver of a batch an
observer of the whole `SettleBatch`, so each recipient's participant sees every
leg and amount of that settlement, and public Scan shows the parties, amounts
and metadata of every Canton Coin transfer. Do not use Canton Coin for payroll
that must stay confidential between recipients. Assets whose registry uses the
default settlement observers keep each recipient to its own leg on the ledger.

## Managing one recipient

The payer (or the service token) can act on one recipient's stream by its
contract id:

| Route | Effect |
| ----- | ------ |
| `POST /api/distributions/:id/pause` | Holds payments to this recipient. Periods that fall due while paused are paid in catch-up after resume, while the funding lasts. |
| `POST /api/distributions/:id/resume` | Resumes payments. |
| `POST /api/distributions/:id/cancel` | Stops this recipient. Its unpaid share returns to the payer. |
| `POST /api/distributions/:id/change-amount` | `{ "amountPerPeriod": "4" }` replaces this recipient's stream with a new one for the remaining periods. |
| `POST /api/batches/:batchId/state` | `{ "action": "pause" }` or `"resume"` for every recipient at once. |

Stopping a recipient is one ledger transaction: the recipient's authorization
is released and its stream closed together (with the payer's reservation too
when nothing else is owed from it), so a failure leaves nothing half done.
Retrying a stop is safe; if an authorization or reservation was left behind by
an earlier failure, the retry releases it. Stopping answers with `refund`:

- `now`: no other recipient holds funds, so the whole remaining reservation was
  released at once;
- `next_payment`: other recipients are still being paid from the same
  allocation, so this recipient's share is returned to the payer's wallet with
  the next payment to anyone;
- `none`: nothing of this recipient's was left.

Changing an amount releases the old authorization, closes the old stream and
creates and funds `<batchId>.rN-2` in one ledger transaction, starting at the
next unpaid period. While a payment for the batch is being made, the change
answers `409 settlement_in_progress`; retry a minute later. The recipient must authorize again (the old invite
link stops working) because its authorization names the amount. A lower amount
always fits; a higher one must fit in the reservation not already promised to
other recipients, or the proxy answers `409 insufficient_reserve`.

## Cancelling and recovering funds

`POST /api/batches/:batchId/cancel` cancels a whole batch, and
`POST /api/distributions/:id/cancel` cancels a batch created before
per-recipient streams. Both are open to the payer and to the service token. The
proxy:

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

A cancel can race the operator's settlement of a period that has fallen due.
Before releasing anything the proxy reconciles: if a settlement for the next
period has committed, it is recorded first (`recordedSettlements` in the
response) and only the rolled-over allocations are released. If an allocation
is consumed while the cancel is running, the proxy reconciles and retries. The
payment is therefore either made and counted, with the rest refunded, or not
made at all.

## Recovery and accounting

Every change to a batch goes through the proxy one at a time per batch, and
each change that releases funds is a single ledger transaction that also
consumes the allocations a payment would need. A payment and a stop or change
therefore cannot both succeed: whichever commits first wins, and the proxy
records a committed payment before retrying the other.

`POST /api/batches/:batchId/reconcile`, which the reference operator calls on
every tick, also:

- activates a recipient whose authorization was recorded but whose stream was
  not activated (for example after a crash between the two);
- pauses again a recipient that was paused when a payment to it was being
  recorded;
- releases every remaining allocation once no recipient is owed anything, even
  when every stream is already closed;
- reports `reserveShortfall` if the reservation on the ledger is below what the
  live recipients are owed. The operator flags it in its heartbeat.

A payment to a recipient whose stream is already closed opens a reconciliation
incident. Incidents are kept in the proxy's state file until the operator
resolves them, are listed by `GET /api/batches/incidents` (service token or
operator readers) and raise a `reconciliation_incident` alert in
`distribution-health.mjs`. Resolve one with
`POST /api/batches/:batchId/incidents/:incidentId/resolve` and a `resolution`
note (service token).

While a prepared payment may still commit, amount changes and funding of
replacement streams answer `409 settlement_in_progress`. The marker is kept in
the proxy's state file, so it survives a restart. It is cleared when the
payer's reservation is consumed (the payment is then recorded), when the
operator reports a rejected submission with
`POST /api/batches/:batchId/settlement-rejected`, or once
`PROXY_SETTLEMENT_SUBMISSION_WINDOW_SECONDS` (default 600) has passed, longer
than a submitted transaction can take to commit. The reference operator
reports a rejection only when the ledger definitively refused the command. A
timeout, an unavailable or overloaded participant, a server error, or a command
that is already in flight or already committed leaves the outcome unknown: the
marker stays, the health check reports `settlement_outcome_unknown`, and the
next tick reconciles first and then repeats the same command id, which the
ledger deduplicates. `SUBMIT_TIMEOUT_SECONDS` (default 120) bounds the wait. Set
`PROXY_BATCH_AMOUNT_CHANGES=disabled` to turn amount changes off; recipients
can still be stopped and a new batch created.

`GET /api/batches/:batchId/accounting` (payer, operator readers or the service
token) reports the batch's books from the stream records: `funded`, `paid`,
`reserved` (on the ledger), `owedToRecipients` and `awaitingRefund` (stopped
recipients' shares returned with the next payment). `consistent` is true when
those add up and the reservation covers what recipients are owed.

`verification` checks the same books against the ledger, for Canton Coin. It
starts at the payer's funding allocation and follows it through every
transaction that consumed it: each payment, the share returned to the payer and
the amount carried into the next reservation, or the release. Every transaction
must move exactly what came in. `refunded.calculated` is derived from the
records; `refunded.verified` is what the payer actually received back.
`verification.discrepancies` lists every total or per-recipient payment where
the records and the ledger disagree. `reconciled` is true only when the books
are consistent, verified, free of discrepancies and have no open incident.

## Recording a settlement

For per-recipient batches the operator calls
`POST /api/batches/:batchId/prepare-settlement`, submits the result, and
records it with `POST /api/batches/:batchId/record-settlement`. Each transfer
leg names its recipient's stream (`cantonstreams.dev/stream-id`), and
`cantonstreams.dev/leg-periods` (for example `r1:3,r2:1`) gives each
recipient's period. Every recipient paid is checked as below and recorded in
one transaction. `POST /api/batches/:batchId/reconcile` recovers a payment that
committed but was never recorded, cancels recipients that withdrew their
authorization, and releases the batch once its allocation is gone or past its
deadline.

The proxy records a payment only from the committed ledger transaction.
`POST /api/distributions/:id/record-settlement` takes the settlement's update
id (`settlementId`); any other figures the caller sends are only cross-checked.
Before updating the record, the proxy reads the transaction and checks that:

- it is a `SettlementFactory_SettleBatch` for this batch, for the next period
  (`settlement-sequence` is the recorded count plus one);
- it used exactly the batch's current payer allocation and each recipient's
  allocation, and consumed all of them;
- every transfer leg pays the configured recipient the configured amount of the
  batch's asset from the payer, and the legs add up to one period;
- every allocation reports a settled result, and for Canton Coin each recipient
  received a new holding of exactly its amount;
- the replacement allocations it records were created by that transaction (or
  none, when the funding is used up).

The payment time recorded is the transaction's ledger time. A mismatch answers
`409 settlement_unverified` (or `settlement_mismatch` when the caller's figures
differ) and nothing is recorded. Crash recovery uses the same check.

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

## Monitoring

Run the reference operator as a service that restarts on failure. With
`HEARTBEAT_FILE` set it writes, after each pass, the time, the number of
batches watched and any problem (a failed reconcile, or a settlement refused
for a reason other than "not due yet").

`scripts/distribution-health.mjs` reads that heartbeat and the operator's
distributions and exits non-zero with one line per alert:

| Alert | Meaning |
| ----- | ------- |
| `operator_heartbeat` | No pass for `HEARTBEAT_MAX_AGE_SECONDS` (default 180) |
| `operator_problem` | The last pass reported a problem for a batch |
| `settlement_overdue` | A funded period is unpaid `OVERDUE_GRACE_SECONDS` (default 900) after it fell due |
| `funding_exhausted` | A period fell due but nothing is reserved |
| `recipients_pending` | Recipients have not authorized and the reservation ends within `DEADLINE_WARNING_SECONDS` |
| `paused` | A batch is paused |
| `traffic` | Validator traffic is below `TRAFFIC_MIN_BYTES` (read from `TRAFFIC_STATUS_URL`) |

Set `ALERT_WEBHOOK_URL` to post a JSON `{ "text": … }` message when the set of
alerts changes, again every `ALERT_REPEAT_SECONDS` (default 3600) while it
persists, and once when everything is healthy again. A notification counts as
sent only when the webhook answers with a success status; otherwise the check
exits with status 3 and sends it again on the next run. Run it from a timer
every few minutes.

An unavailable operator delays payments; it does not lose or repeat them.
Periods that fell due while it was down are settled in order when it returns,
as long as the reservation has not ended, and a settlement that committed
before a crash is recorded by reconcile rather than submitted again.

## Ledger traffic

Every recipient has its own record, so recording a period updates one record
per recipient paid (in one transaction), and pausing, stopping or changing a
recipient adds a transaction or two each. A batch costs somewhat more traffic
than one shared record, which matters on MainNet when traffic is bought.

## Single instance

Create limits are checked and counted one request at a time, and the proxy
locks its distribution state file (`<state file>.lock`) at startup. A second
proxy pointed at the same state file refuses to start. Run one proxy per
deployment; a lock left by a process that has exited is taken over.

## Usage report

`scripts/distribution-lifecycle-export.mjs` reads the operator's own ledger
history of every batch (creation, funding, authorizations, activation, each
recorded settlement, pause, resume, cancel and completion, with ledger times)
and writes it as JSON for the report:

```bash
OPERATOR_PARTY=<operator party> LEDGER_URL=<json api> OUT=lifecycle.json \
  node scripts/distribution-lifecycle-export.mjs
```

It first reads the ledger end and uses that offset as a fixed snapshot: every
history page is requested up to it (`endInclusive`), and `coverage.snapshotOffset`
and `coverage.snapshotReadAt` record the offset and when it was read. The export
is complete only when paging reaches the snapshot normally, either a page ends
at the snapshot offset or a bounded page comes back with fewer than `PAGE_SIZE`
updates (an empty filtered result is fine). An HTTP error, an offset that does
not advance, an offset past the snapshot or hitting `MAX_PAGES` (default 10000)
marks the file incomplete with `coverage.stoppedReason` and
`coverage.incompleteReasons`, and the script exits non-zero. A complete export
covers ledger time up to `snapshotReadAt`, never the time the file was written;
an incomplete one only up to the last record it read.

`scripts/scan-usage-report.mjs` reads public Scan and counts each recipient
relationship (`<streamId>/<legId>`) separately. For the adoption milestone it
needs the exported lifecycle (`LIFECYCLE_FILE`) and an observation window
(`WINDOW_START`, and `WINDOW_END`, which defaults to `QUALIFY_DAYS` = 30 days
later). The schedule comes from the lifecycle, not from the payments seen.

Each relationship is checked twice:

| Check | Passes when |
| ----- | ----------- |
| Active throughout the window | One active period (from activation or resume until a pause, cancel, completion or the funding running out) covers the whole window, with no tolerance at either end. The period never starts before the scheduled `startTime` and ends no later than the scheduled `endTime` and the settlement deadline of the funding in use; a stream without a known start, end or funding deadline does not pass |
| Scheduled settlements succeeded | Every period that fell due in the window was settled for its sequence within `SETTLE_GRACE_SECONDS` (default one day), and each settlement is corroborated publicly by the same update id (see below) |

A relationship qualifies when both pass. Only relationships whose payer is
registered under an app with `"featuredApp": true` in the `INTEGRATORS` file
count toward `TARGET_STREAMS` (50) and `TARGET_APPS` (5); all other qualifying
usage is reported as `ecosystemAdoption`.

Only completed payments count: batch settlements, completed direct transfers
and accepted transfer instructions. Allocations, recipient authorizations,
pending transfer instructions and cancellations are listed by kind but never
counted as payments. Exclusions are checked per leg: a relationship is dropped
when its payer or receiver is in `EXCLUDE_PARTIES` or it pays itself.

The report states whether its collection is complete: the Scan pages must cover
the window (plus the grace period) across synchronizer migrations without
hitting `MAX_PAGES`, and the lifecycle export must be complete to the same
point. A lifecycle file without a snapshot, or one that did not reach it, counts
as incomplete. Evidence is filtered to the window and de-duplicated by update
id; two different updates claiming the same period of a batch are listed as
conflicts. A relationship with an unresolved conflict never qualifies, and any
such conflict on a featured app relationship keeps the milestone `incomplete`
until it is reconciled (`milestone.unresolvedConflicts`).
`milestone.status` is `passed`, `not_met`, `incomplete` or `unverified`, and is
never `passed` for an incomplete collection. Without a lifecycle file the
Scan-only figures are reported separately and marked unverified.

A settlement is corroborated in one of two ways:

| Asset | Public evidence | What it shows |
| ----- | --------------- | ------------- |
| CC | The SettleBatch on Scan's update feed | The payment itself: this stream, leg and sequence, and the amount |
| Private tokens such as USDCx | The approval record from `GET /api/scan/v0/events/{updateId}` | The network accepted it, when, the lifecycle operator submitted it, and the payer, the receiver and the asset's registrar took part. The amount stays private |

The report looks up approval records only for lifecycle settlements Scan has no
contents for, and caches them in `STATE_FILE`. `milestone.qualifyingStreamsByAsset`
and `milestone.settlementCorroboration` split the result by asset and by kind of
evidence. The ledger export ties each update id to its stream and period; the
public record confirms that the update exists, was accepted on time and
involved those parties.

An approval record does not show that tokens moved, so the lifecycle export
also reads every settlement from the operator's ledger (`VERIFY_DELIVERY`, on by
default). A settlement is delivered when it is a `SettlementFactory_SettleBatch`
the operator submitted for this stream and period, and the recipient received
exactly the scheduled amount of the stream's asset from its issuer. A payment
corroborated by an approval record counts only when its delivery is verified,
and a payment whose delivery check failed never counts.

`ASSETS_FILE` lists the supported assets with their issuer party (see
`config/assets.example.json`). A stream counts only when its instrument id and
issuer match an entry; matching the name alone is not enough.

A report is a dry run, with `milestone.status` `dry_run` and never `passed`,
when the window is shorter than 30 days, the targets are below 5 apps and 50
streams, any integrator is marked `"test": true`, `ASSETS_FILE` is missing, or
the Scan URL is not MainNet (`NETWORK` overrides the check).
`milestone.evaluatedStatus` still shows what the run would have found.

`EVIDENCE_HTML=evidence.html` writes a page for reviewers with the overall
numbers, a breakdown by asset and by featured app, each qualifying stream with
its asset, activation, schedule and payments, how each kind of evidence is
verified, and the excluded streams by reason (internal or affiliate, not a
featured app, unsupported asset, not active for the whole window, missed or
late payments, incomplete evidence). `EVIDENCE_JSON=evidence.json` writes the
same data as JSON, which the page also offers as a download. Both leave out
party ids and amounts. Payment links (`EXPLORER_URL`, default
`https://ccview.io/updates/`) appear only for apps marked
`"publicEvidence": true` in the integrator registry, because an explorer shows
the parties of a transaction; for the others the references are withheld and
stay in the full report. The full report on stdout and the lifecycle export
contain party ids and amounts: share them with reviewers privately.
`node scripts/m4-evidence-page.mjs report.json integrators.json` rebuilds the
page from a saved report.

App activity records on Scan show that a payment went through Canton Payment
Streams. They do not say which featured app uses it; that comes from the
verified integrator registry.

For a batch that should count, use a weekly period with five or six payments
(35 to 42 days), fund the whole runway up front, and start the window once it
is funded and every recipient has authorized.

## Configuration

| Env var | Purpose |
| ------- | ------- |
| `PROXY_DISTRIBUTION_OPERATOR` | Operator party that hosts records and executes settlements |
| `PROXY_DISTRIBUTION_STATE_FILE` | Activation times and create counts; defaults next to the V1 state file |
| `PROXY_INTEGRATORS_FILE` | Integrator registry used for `cantonstreams.dev/integrator` |
| `PROXY_DISTRIBUTION_CREATES_PER_HOUR` | Creates per payer per hour |
| `PROXY_DISTRIBUTION_MAX_PENDING_PER_PAYER` | Unfunded or unauthorized batches per payer |
| `PROXY_DISTRIBUTION_DAILY_CREATE_LIMIT` | Self-service creates per deployment per day |
