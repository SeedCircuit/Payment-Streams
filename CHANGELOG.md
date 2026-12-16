# Changelog

All notable changes to Canton Payment Streams are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Reserved streams by default.** "Create a stream" now reserves the total in the payer's own wallet and pays each period automatically: a one-recipient stream (`kind: "stream"`) on the batch model, with no per-payment approvals and no custody. Paying from the wallet each period stays available as "approve each payment". Streams list both kinds, the stream page guides the payer through reserving, sending the recipient's link and the first payment, and the Inbox lists payments waiting for the recipient's authorization.
- Batch and stream cards show "Scheduled" with the start and first payment time until a funded, authorized schedule starts.
- Batches and streams are funded for their whole schedule (`400 full_funding_required` otherwise), and recipients see how many payments are reserved (`fundedPeriods`) next to the total scheduled. Status labels are the same everywhere: Awaiting funding, Awaiting recipient authorization, Scheduled, Active, Paused, Completed, Cancelled; authorizing a stream that starts later says when payments start.
- A stream's kind is saved before the ledger create, and repeating the create restores it if it was lost.
- The adoption report counts USDCx and other private-token streams: each payment is corroborated by its public approval record on Scan when Scan has no contents for it, results are split by asset, and `EVIDENCE_HTML` writes a reviewer page linking every payment without party ids or amounts.
- The lifecycle export verifies on the operator ledger that each settlement paid the recipient the scheduled amount of the stream's asset; the adoption report requires that for payments backed only by an approval record, checks each asset's issuer against `ASSETS_FILE`, and marks short, test, non-MainNet or under-target runs as `dry_run`, which never reports the milestone as passed. The evidence page adds asset, app and exclusion breakdowns and a JSON download, and publishes payment links only for apps marked `publicEvidence`.
- Streams and Batch streams list the newest first, with Current, Ended and All tabs and a search by name or party.
- The dashboard reads the wallet less often: wallet-routed lists share one read and refresh every minute, and a holdings read the wallet throttles is retried before a payment, reservation or deposit gives up.
- The reference operator separates a definitive settlement rejection from an unknown outcome (timeout, unavailable participant, server error, duplicate or in-flight command): it reports only the former as rejected and otherwise reconciles and retries the same command.
- The shortest batch period is configurable with `PROXY_BATCH_MIN_PERIOD_SECONDS` (default 5 minutes, at least 1 minute); the dashboard reads `VITE_BATCH_MIN_PERIOD_SECONDS`. Each period is a ledger settlement, so short periods cost network traffic; keep the operator interval below the period. The most payments in one schedule is configurable with `PROXY_BATCH_MAX_PERIODS` and `VITE_BATCH_MAX_PERIODS` (default 80, previously a fixed 52); every payment is reserved up front and is one settlement, so a higher limit means larger reservations and more traffic.
- Batch accounting is verified against the ledger: the proxy follows the payer's funding through every payment and release and reports calculated and verified refunds separately, with any discrepancy. Payments to closed recipients open a durable incident that the health check reports until it is resolved. A prepared payment's in-progress marker survives a proxy restart, the operator reports rejected submissions, and `PROXY_BATCH_AMOUNT_CHANGES=disabled` turns amount changes off. The usage report times each payment by its Scan-corroborated settlement transaction, keeping when it was recorded separately.
- Per-recipient batches recover on their own: an authorization recorded before a crash is activated on the next reconcile, stopping a recipient and changing an amount are each one ledger transaction (and can be retried safely), funds left after every recipient closed are released, a pause interrupted while recording a payment is restored, and `GET /api/batches/:batchId/accounting` reports funded, paid, reserved and refunded amounts. Batch changes are serialized per batch, and amount changes wait for an in-flight payment.
- The lifecycle export bounds its history read by a ledger-end snapshot and is complete only when it demonstrably reaches it; the usage report never passes the milestone while settlement evidence conflicts, and counts a stream as active only within its scheduled start, end and funding deadline.
- **Per-recipient batch streams.** Each recipient in a batch is its own stream funded from one shared payer allocation: a recipient is paid as soon as it authorizes, without waiting for the others, and the payer can pause, resume, stop or change the amount for one recipient (`/api/distributions/:id/{pause,resume,cancel,change-amount}`) or the whole batch (`/api/batches/:batchId/{prepare-funding,state,cancel}`). One settlement per tick pays every due recipient; the proxy verifies and records each recipient's payment from the committed transaction. The dashboard, reference operator and usage report understand per-recipient batches; existing batches keep their behaviour.
- **Batch streams.** A signed-in payer creates a distribution for itself from the dashboard (`/distributions/new`), funds it from its own wallet and sends each recipient an invite link (`/distributions/invite/<streamId>`) to authorize receipt. The proxy validates the request, computes the gross amount, derives the stream id from an idempotency key, and limits creates per payer, outstanding batches per payer and creates per day. See the batch streams guide.
- `POST /api/distributions/:id/cancel` releases every live allocation of a distribution as the executor and only then cancels the record, returning whatever has not been paid to the payer. The reference operator gains a `cancel` command.
- `POST /api/distributions/:id/reconcile` records a settlement that committed but was never recorded, and cancels a record whose allocation was released or whose deadline passed. The reference operator reconciles before every settlement, and `prepare-settlement` refuses a consumed allocation with `needs_reconcile`.
- Distribution settlements also carry the period, paid leg ids, settlement and activation times and the payer's integrator id, and the usage report counts recipient relationships.
- Batch streams take an optional name, and reusing an idempotency key with different terms answers `409 idempotency_key_reused`.
- The dashboard's funding dialog shows the wallet balance, the amount reserved and what is left; active batches show the next payment, total paid and remaining reserve; invites show the total expected.
- The reference operator writes a heartbeat (`HEARTBEAT_FILE`), and `scripts/distribution-health.mjs` alerts on a stale operator, overdue or unfunded periods, pending recipients near the deadline and low traffic, optionally through `ALERT_WEBHOOK_URL`.
- The usage report qualifies each recipient relationship against the exported ledger lifecycle and configured schedule over an explicit window, reporting "active throughout the window" and "scheduled settlements succeeded" separately; only verified Featured App relationships count toward the targets, only completed payments count as payments, and an incomplete collection can never report the milestone as passed.
- `scripts/distribution-lifecycle-export.mjs` exports each batch's lifecycle from the operator's ledger history for the usage report.
- **Wallet sign-in.** With `PROXY_WALLET_LOGIN=true` a user proves control of their party by signing a one-time proxy challenge in their wallet; the proxy checks the key against the party's namespace and issues a short-lived session token (`/api/auth/challenge`, `/api/auth/verify`, `/api/auth/session`). The dashboard signs in automatically after connecting when built with `VITE_PROXY_AUTH=wallet-session`. See the wallet sign-in guide.
- `PROXY_FEATURES` limits the route families a deployment serves; `/api/health` reports enabled features and the auth mode, and the dashboard hides switched-off pages.
- dApp SDK wallets submit through `prepareExecuteAndWait`, so wallet-signed streams, inbox and distributions work with any CIP-103 wallet, not only Loop.
- MainNet startup requires wallet sign-in, an explicit feature list without custody, flows, V2, policies or hosted submits, and explicit operator parties. A MainNet dashboard build fails on devnet, testnet or localhost settings.

### Changed

- Distribution reads are scoped per viewer: recipients see only their own legs, amounts and authorization; other recipients, totals and allocation ids are visible only to the payer and operator readers.
- The dashboard's Distributions page is now Batch streams.
- Cancelling a batch records a settlement that committed during the cancel before refunding, and retries if an allocation is consumed mid-cancel.
- The usage report excludes affiliates per recipient leg instead of per settlement.
- Secondary text in the dashboard has higher contrast.
- Distribution settlements are recorded from the committed ledger transaction: the proxy verifies the batch, period, consumed allocations, legs, amounts, delivered holdings and replacement allocations before recording, for both normal recording and crash recovery. The reference operator sends only the settlement's update id.
- Self-service creates are serialized so quota checks and counting cannot race, and the proxy locks its distribution state file against a second instance.
- The health check keeps an alert pending until the webhook accepts it.

## [1.1.0] - 2026-12-10

### Added

- **Generic multi-recipient distribution streams** — operator-hosted, non-custodial schedule records with percentage or fixed-amount destinations; paired payer `SenderSide` and destination `ReceiverSide` allocations through standard wallet flows; atomic operator settlement through `SettlementFactory_SettleBatch`; multi-period runway through `nextIterationFunding`; participant-scoped dashboard views and an integration guide.
- Create-stream notice for assets without transfer pre-approval, pointing recurring payments to distributions.
- Self-hosted payroll guide (`docs/integration-guide/self-hosted-payroll.md`) and a reference operator, `scripts/distribution-operator.mjs`, that creates, funds and authorizes distributions and settles each period as it falls due.
- `CANTON_LEDGER_TOKEN_FILE` lets the proxy read an expiring ledger token from a file it re-reads on change, and `scripts/refresh-ledger-token.sh` keeps that file fresh with at most one identity-provider request a day. The reference operator accepts `LEDGER_TOKEN_FILE`. MainNet startup requires a ledger credential.
- `PROXY_JWT_JWKS_FILE` verifies proxy JWTs against a local key set.

### Changed

- **USDCx routes the CIP-56 V2 token standard.** Its registry advertises V2 on TestNet and MainNet; the registry entry enables `allocationsV2` (keeping `allocationsV1`, which the registry still serves) and deployments set `USDCX_TRANSFER_VERSION=v2`. A stream keeps the version it was created with.
- **Distributions resolve their registry per instrument.** Each record's asset uses its own registry base; Canton Coin falls back to `DISTRIBUTION_REGISTRY_API_URL`, whose token is never sent to another registry. `POST /api/distributions` rejects an unconfigured instrument (`distribution_asset_unsupported`).
- **A stream keeps at most one transfer offer outstanding.** Before offering another cycle the proxy reconciles outstanding offers from the ledger, crediting accepted ones and closing returned ones, and otherwise answers `pending_acceptance`. A cycle re-offered after a reclaim uses a fresh command id.

### Fixed

- Participants on Canton 3.7 (Splice 0.10): active-contract queries use `eventFormat`, update history reads `POST /v2/updates`, and settlements submit through `submit-and-wait-for-transaction`, replacing request shapes and endpoints that Canton 3.7 removed.
- Startup readiness checks read the `packageIds` list from `/v2/packages` and check vetting with `POST /v2/package-vetting/list` for this participant (and `CANTON_SYNCHRONIZER_ID` when set), so an uploaded and vetted package is no longer reported as missing or unvetted.
- Distribution recipients can authorize in any order: each receiver account's authorization id comes from its position in the distribution, so two recipients approving before either is recorded no longer receive the same id.
- Distribution settlements carry the usage-attribution keys (`cantonstreams.dev/ref` as `<streamId>:cycle-<n>`, and `cantonstreams.dev/app` when `CANTON_STREAMS_APP_ID` is set), and `scripts/scan-usage-report.mjs` counts each `SettlementFactory_SettleBatch` as one settlement with all of its recipients. Direct streams also fall back to `CANTON_STREAMS_APP_ID` when a stream has no `appId`.
- Holding reads larger than the participant's HTTP list limit stream over the WebSocket active-contracts endpoint instead of failing (adds the `ws` dependency).
- Holdings under a template shared by several tokens are matched to the stream's instrument before they are spent.
- V2 transfer offers, whose parties are accounts, are no longer dropped from the recipient inbox or from wallet transfer proofs.
- Accepting a non-CC offer from the inbox uses that asset's registry instead of Canton Coin's Scan; `prepare-accept` takes an optional `instrumentId`.
- Accepts and reclaims of non-CC offers are confirmed on the proxy's participant, which can see them, rather than on Scan, which cannot; an accept can no longer be recorded as a reclaim.
- Dashboard distribution funding passes the asset's holding template, so wallets that only accept template filters can fund non-CC distributions.
- Distributions funded for more than one period settle every period from the recipients' single authorization: each rolled recipient allocation is given its own receiver legs for the next period, and the registry context is requested with them.
- A wallet-hosted recipient's inbox lists incoming USDCx offers alongside Canton Coin ones and accepts them through USDCx's registry (`USDCX_OFFER_TEMPLATE_ID`, defaulting to the DA Utility `TransferOffer`).

## [1.0.0] - 2026-07-23

First stable release. Consolidates the CIP-56 V2 Token Standard settlement path with an operator-custodied streaming option, and lands a security-hardening pass over the settlement and custody code.

### Added

- **Operator-custodied escrow/settlement lane** (`packages/proxy/src/escrow.ts`, backed by the `OperatorEscrow` Daml template): the "deposit once, operator streams" path for wallets that cannot vet the `canton-streams` DAR. This is a disclosed operator-custodial model — the escrow party's keys are the validator node's keys. Hardened with holding-only delivery verification (deposits require a delivered holding; reason `deposit_undelivered`), an aggregate custody cap (`ESCROW_MAX_TOTAL_CC`; reason `escrow_cap_exceeded`), a pre-release solvency interlock and continuous pool-vs-owed drift monitor (`ESCROW_SOLVENCY_MONITOR_SECONDS`; reason `escrow_pool_insolvent`, log tag `escrow_solvency_drift`), and a co-hosting custody-disclosure gate (`ESCROW_DISCLOSED_CUSTODY`; reasons `undisclosed_custody` / `undisclosed_custody_probe_failed`).
- **Cross-process single-writer store lock** (`packages/proxy/src/store-lock.ts`): serializes every read-modify-write of the proxy's JSON stores across processes on one host, preventing last-writer-wins clobbering during redeploy or replica overlap (reason `store_lock_timeout`).
- **Received / Inbox view** — a ledger-backed `GET /api/v1/received` and a dashboard Inbox so a recipient sees pending incoming CC offers and delivered transfers; a recipient without a transfer pre-approval receives a pending offer to accept.
- **Asset picker** — the create-stream and flow instrument fields resolve from `GET /api/assets` (CC, USDCx, or custom), driven by `config/asset-registry.json`.
- **Published security register** — `docs/SECURITY-FINDINGS.md` and `docs/AUDIT-SCOPE.md`, a redacted account of the internal review and the control addressing each finding, surfaced on the hosted documentation site.
- **Daml CI** — the `interfaces/main/test/scripts` build and the acceptance suite (linear, cliff, stepped, renewable, invariants, cancel-time soundness) run automatically on Daml-affecting changes.

### Changed

- **Settlement is structurally bound to the stream.** Every recording path decodes the committed on-ledger update and credits the on-chain amount; an accept, claim, or withdraw must consume the exact offer contract (not merely reference it); a single update backs at most one recorded cycle; and a payer may not stream to itself (reason `self_stream`).
- New proxy env vars: `ESCROW_DISCLOSED_CUSTODY`, `ESCROW_MAX_TOTAL_CC`, `ESCROW_SOLVENCY_MONITOR_SECONDS`, `PROXY_ALLOW_INSECURE_WALLET_URL`.
- New settlement-lane reason codes: `settlement_mismatch`, `deposit_undelivered`, `self_stream`, `undisclosed_custody`, `undisclosed_custody_probe_failed`, `escrow_cap_exceeded`, `escrow_pool_insolvent`, `store_lock_timeout`.

### Security

- **Cancel settles at ledger time.** `Cancel_Stream` and `MutualCancel_Stream` price accrual at `getTime`, never at a caller-supplied `cancelTime` (kept as an audit record and rejected if in the future), so a backdated cancel cannot claw back value the recipient has already vested. Regression tests: `Test/Stream/CancelTimeSoundness.daml`.
- **The non-custodial mandate enforces the schedule on-ledger.** `StreamMandate` gates each pull on `getTime`: per-cycle rate, cadence between cycles, an optional cap, and the stream's start/end bounds.
- **HTTPS wallet-gateway enforcement**: the proxy and the SDK signing transport reject a non-`https` wallet gateway URL unless the host is loopback; the proxy honors `PROXY_ALLOW_INSECURE_WALLET_URL=true` as a trusted-private-network escape hatch.
- Per-cycle releases use a deterministic command id (crash-idempotent); the recipient auto-accept signer fails closed unless the wallet gateway echoes the exact action and offer it prepared.

### Fixed

- The `canton-streams-scripts` Daml package referenced a stale `canton-streams-1.1.0` dependency and could not build; it now tracks the current `1.3.0` package, so the full Daml build loop completes.

## [1.0.0-rc.1] - 2026-06-11

### Added

- **Transitional CIP-56 V1 settlement lane** (`splice-api-token-allocation-v1`) so MainNet-live assets (CC/Amulet, USDCx) settle streams before CIP-0112 ratifies: self-contained SDK builders (`commands/allocation-v1.ts`), `dispatchSettlementV1` + lane-aware capability gating (`resolveSettlementVersion`; iterated/batch stay V2-only), registry `allocationsV1` flag, disclosed-contract support in both transports, registry choice-context fetcher (`settlement/choice-context.ts`), separate `canton-streams-v1-shim` DAR, and `scripts/devnet-v1-cc-stream-probe.mjs`. Field-validated with real CC on TestNet and MainNet (2026-06-10). The V1 lane is transitional and deprecated from birth; once CC/USDCx advertise V2, the registry flags flip to route V2 with no code change.
- **Attribution metadata stamping** on every settlement's public asset leg: `cantonstreams.dev/{ref,v,app,agreement}` (app via `CANTON_STREAMS_APP_ID`, agreement via `CANTON_STREAMS_AGREEMENT_ID` or params). Usage collector `scripts/scan-usage-report.mjs`: incremental cursor (`STATE_FILE`), synchronizer-migration-aware paging, per-app + per-agreement rollups, and imputed traffic columns. Integrator guide: `docs/integration-guide/streams-integration.md`.
- **Recipient pre-flight** (`checkRecipientDeliverability`): registry probe telling operators whether a recipient delivers hands-free (`direct`, has TransferPreapproval) or needs onboarding (`offer`) — no on-ledger submission.
- **Interest-stream scheduler** (`scripts/interest-stream-scheduler.mjs`): reference daemon for fixed-rate recurring payouts (e.g. CIP-0105 token-lock interest) — hourly/daily cadence, Stepped accrual with per-agreement arrears policy (`catch-up` settles accumulated windows after an outage; `skip-missed` caps at one period), MainNet-validated transfer-instruction settlement with full attribution stamping, optional `Sync_Iteration` recording, durable state, `DRY_RUN`/`ONCE` modes.

## [0.2.8] - 2026-05-23

### Changed

- **V2-only pivot.** Removed all V1/V0 Daml stubs (`StreamEscrow`, `UtilityHoldingEscrow`, `LocalAssetEscrow`, `CreateUtilityHoldingStream`, etc.) and their SDK wrappers. The single supported settlement path is now CIP-56 V2 Token Standard via the CIP-0112 `AllocationRequest` pattern. The `SettlementMode` enum retains the legacy names for backwards compatibility with persisted requests, but only `TokenStandardCustody` is exercised by the live code path.
- **AllocationRequest V2 migration.** Stream-admin templates (`StreamAdmin`, `StreamFlow` + `StreamFlowAdmin`, `MilestoneAdmin`) now expose the V2 `AllocationRequest` shape. The shared view-builder helpers live in `Settlement.AllocationBridge`.
- **Dashboard auth: CIP-103 wallet flow.** The dashboard now uses `@canton-network/dapp-sdk` for end-user authentication; JWT-paste remains as a dev fallback only. The proxy reads identity from the JWT `party`/`sub` claim and no longer requires the `X-Canton-Party` header from browser clients.
- **Auto-withdraw rewritten** as an event-driven `TransferEventsV2` subscriber (`packages/proxy/src/transfer-events-subscriber.ts`), replacing the poll-based path. Falls back to interactive submission when a participant cannot stream the event directly.
- **Per-asset registry** (`config/asset-registry.json`) drives V2 capability gating. The SDK call `getAssetCapabilities(instrumentRef)` reads the registry; library rejects assets without required V2 allocation support, with no per-asset branching in application code.
- **CC and USDCx run through the same code path.** Both validated end-to-end on TestNet via the same SDK shape; only the registry entry differs.

### Added

- **Wallet-backed E2E harness docs** (`docs/E2E-HARNESS.md`) — local CIP-103 wallet wiring and live V2 flow validation guidance.
- **`scripts/check-tunnel.sh`** — watchdog that detects when a local Canton sandbox is shadowing an SSH-tunnel port and would route gRPC to the wrong ledger.
- **`VITE_SKIP_WALLET_PICKER`** dashboard env flag — auto-selects the configured remote wallet without showing the picker UI (for single-wallet dev environments).
- **Opt-in `FeaturedAppActivityMarker` emission helper** for networks that still support the CIP-0047 marker path. Treat the helper as transitional and don't bake CIP-0047 reward amounts into adopter economics.
- **CIP-103 OpenRPC conformance harness** (`packages/sdk/src/cip103/*.test.ts`) — exercises the dapp/wallet JSON-RPC contract without requiring a browser.
- **Multi-Scan adoption-metrics aggregator** (`scripts/query-adoption-metrics.mjs`) — aggregates across per-asset Scan endpoints.
- **OSS-readiness pass**: cleaned organization-specific names from defaults, removed scratch debug scripts, added per-package `repository`/`homepage`/`bugs` URLs, added `packages/dashboard/.env.example`.

### Removed

- All V1/V0 settlement Daml stubs and their SDK adapters.
- Approx. 24 one-off operator scratch scripts from `packages/sdk/*.ts` root.
- Hardcoded organization-specific registrar prefixes and instrument-id defaults from the SDK source.

### Migration notes

Users on `0.2.7` or earlier that consumed `NumericLegacy` / `UtilityHoldingCustody` / `LocalAssetCustody` settlement modes must migrate to `TokenStandardCustody` before upgrading. The on-ledger upgrade is non-trivial — open an issue if your deployment needs migration assistance.

## [0.2.7] - 2026-04-01

### Added
- Native `CC` / `Amulet` settlement orchestration through the shared token-standard adapter path.
- Open-source governance docs: `SECURITY.md`, `CODE_OF_CONDUCT.md`, and `RELEASING.md`.
- A tag-driven GitHub Actions release workflow for the npm packages (`sdk-vX.Y.Z` and `cli-vX.Y.Z`).

### Changed
- Aligned the workspace release line to `0.2.7` across the TypeScript packages and root manifest.
- Updated the Daml test/script packages to reference the current DAR filenames instead of stale `0.1.0` artifacts.
- Expanded the README integration guide so third-party Canton apps can provision identities, vet DARs, and wire settlement flows without missing hidden steps.

### Fixed
- Removed the stray `packages/sdk/package-lock.json` so the workspace no longer mixes pnpm and npm lockfiles.
- Tightened package metadata for publishable packages with explicit Node engine support, public publish config, and discoverability keywords.

## [0.2.5] - 2026-03-19

### Fixed
- **Critical: Daml LF rounding parity** — `accrual/calculator.ts` and proxy withdraw auto-compute
  now use `ROUND_HALF_EVEN` (banker's rounding) with 10 decimal places to match Daml LF's Java
  BigDecimal behavior. Previous `ROUND_DOWN` caused `Withdraw_TokenStandard` and
  `MutualCancel_TokenStandard` assertion failures whenever the accrual fraction was ≥ 0.5.
- **Arithmetic order in proxy** — withdraw auto-compute now evaluates `totalDeposited * elapsed / duration`
  (multiplication before division) matching Daml's left-to-right expression evaluation.
- **`cancelTime` propagation** — added `cancelTime?: Date` to `TokenStandardCancelParams`; SDK `cancel`
  and `mutualCancel` commands now use the caller-supplied timestamp instead of `Date.now()`, ensuring
  the Daml accrual assertion uses the exact moment the caller computed settlement amounts.
- **API.md corrections** — fixed withdraw response fields (`amountWithdrawn`/`newTotalWithdrawn`/
  `newStatus`), mutual-cancel `recipientToken` field, error response `reason` field, and stream filter
  query parameters.

## [0.2.4] - 2026-03-18

### Added
- Release documentation: README, QUICKSTART, DEPLOYMENT, ARCHITECTURE, API reference, CONTRIBUTING guide
- Production JWT auth mode with OIDC/JWKS verification (`PROXY_AUTH_MODE=jwt`)
- JSON API browser transport (`JsonApiTransport`) for direct browser-to-ledger access
- Generic local-asset custody via Daml Finance `Fungible.I`/`Transferable.I` interfaces
- Template registry (`templates.ts`) with environment-configurable package IDs
- Settlement mode dispatch in SDK commands (NumericLegacy, UtilityHoldingCustody, LocalAssetCustody)
- `SettlementMode` enum and `EscrowOperatorRef` type
- Choice name constants for all settlement modes
- `ESCROW_TEMPLATES` and `CREATE_REQUEST_TEMPLATES` template groups
- Ledger-sourced event history via UpdateService (replaces synthetic placeholders)
- SessionStorage auth persistence across page refreshes
- Staggered query invalidation for read-after-write consistency
- TokenStandardCustody withdraw orchestration: proxy auto-executes transfer + on-ledger settlement
- Mutual cancel orchestration: proxy auto-executes both transfer legs for TokenStandardCustody

### Fixed
- History feed now returns real ledger events with `source: "ledger"` instead of synthetic estimates
- `decodeHistoryValue()` handles top-level gRPC record format from UpdateService
- Auth state preserved on deep links and hard refresh
- Read-after-write staleness resolved with staggered cache invalidation

## [0.2.0] - 2026-02

### Added
- Settlement type scaffolding: `SettlementMode`, `HoldingFunding`, `InstrumentRef`
- Utility holding custody Daml templates (escrow, workflow, adapter)
- `HoldingAdapter.daml` for generic Daml Finance `Fungible.I`/`Transferable.I` operations
- Batch stream creation (`BatchCreateRequest`)
- Stream renewal support (`Renew_Stream` choice)
- Delegated policy templates
- Dashboard pending requests panel

## [0.1.0] - 2026-01

### Added
- Initial numeric bookkeeping escrow implementation
- `StreamEscrow` and `CreateStreamRequest` Daml templates
- TypeScript SDK with gRPC transport
- Express REST proxy with dev auth mode
- React dashboard with stream list, create form, detail view
- Linear, cliff, and stepped vesting modes
- Stream cancellation and mutual cancellation
- Accrual calculator and real-time balance ticker
- Docker Compose setup (Canton sandbox + dashboard)
