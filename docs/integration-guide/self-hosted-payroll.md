# Run Payroll From Your Own Node

This guide is for a team that wants to pay a group of people on a schedule,
such as monthly salaries, contractor fees, or a revenue share, from its own
Canton validator. You run every component yourself. Nobody else holds your
keys or your funds.

Follow the steps in order. Each step ends with a check, so you know it worked
before you move on.

## How It Works

| Piece | Where it runs | What it does |
| --- | --- | --- |
| Your validator | Your infrastructure | Hosts your treasury and operator parties |
| Streams DAR | Uploaded to your validator | The schedule record for each payroll |
| Streams proxy | Next to your validator, private | Prepares and records every payroll step |
| Operator runner | Next to the proxy | Settles each pay period when it is due |
| Employee wallets | Wherever each employee keeps one | Receive the money |

One payroll is one *distribution*: a gross amount per period split across
named recipients. The lifecycle is:

1. You create the distribution: who gets paid, how much, how often.
2. Your treasury funds a runway of one or more periods. It signs once. The
   funds stay in a standard token allocation that your treasury owns, not in
   a contract we control.
3. Each recipient authorizes receipt once per runway, from their own wallet.
4. At every period end, your operator settles all recipients in one atomic
   transaction.
5. When the runway is used up, you fund the next one.

Only your validator needs the Streams DAR. Recipients' wallets sign and
receive standard Canton token operations, so their validators need nothing
extra.

Every settlement carries two public labels. `cantonstreams.dev/ref` names the
stream and period. `cantonstreams.dev/app` names your app, which is what lets
your usage be counted (see [Count Your Usage](#count-your-usage)).

## Before You Start

You need:

- A Splice validator on the target network (TestNet or MainNet) that you
  administer. You need its JSON Ledger API URL and an admin token for it.
- The Splice release version your validator runs, for example `0.6.12`.
- An OIDC or JWT identity provider whose tokens carry a Canton party id
  claim. The proxy uses it to check who is calling.
- Node.js 22 or later, `corepack`, and the Daml package manager `dpm`
  (SDK `3.4.10`).
- Enough Canton Coin (CC) or USDCx in your treasury party for the runway.
- Outbound HTTPS from the proxy host to the asset's token registry. For CC
  this is the network's Scan; run the proxy where your validator's egress IP
  is allowlisted.

Pick an app id now: a short lowercase name such as `acme-payroll`. It is
stamped on every payment.

## 1. Get The Code And Build The Proxy

Build on any machine with Node.js 22; you copy two files to the proxy host
afterwards.

```bash
git clone https://github.com/SeedCircuit/Payment-Streams.git
cd Payment-Streams
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @canton-streams/sdk build
corepack pnpm dlx esbuild@0.21.5 packages/proxy/src/index.ts \
  --bundle --platform=node --format=cjs --target=node22 \
  --outfile=canton-streams-proxy.cjs
```

Copy `canton-streams-proxy.cjs` and `scripts/distribution-operator.mjs` to
the host that will run the proxy. Neither needs `node_modules`.

Check: `node canton-streams-proxy.cjs` with no environment exits with
`Refusing to start: jwt mode without PROXY_JWT_AUDIENCE…`. That error comes
from the proxy's own safety check, so the bundle loaded completely.

## 2. Build The DAR For Your Network

The DAR must be built against the exact token-standard packages your network
already uses. A DAR built any other way is rejected at upload.

Download the Splice node bundle for your validator's version from the
[Splice releases](https://github.com/digital-asset/decentralized-canton-sync/releases)
and extract it (about 760 MB):

```bash
SPLICE_VERSION=0.6.12
mkdir -p ~/splice-release && cd ~/splice-release
curl -fLO "https://github.com/digital-asset/decentralized-canton-sync/releases/download/v${SPLICE_VERSION}/${SPLICE_VERSION}_splice-node.tar.gz"
tar xzf "${SPLICE_VERSION}_splice-node.tar.gz"
mkdir -p ~/official-dars
cp splice-node/dars/splice-api-token-*.dar ~/official-dars/
cd -
```

Build:

```bash
corepack pnpm daml:build:network -- \
  --network mainnet \
  --official-dir ~/official-dars
```

Use `--network testnet` for TestNet. The build is reproducible: the same
release of this repository and the same Splice version always give the same
package id. The DAR includes the `canton-streams-interfaces` package it
depends on.

Check: the command prints the package id and writes the DAR and a `.dar.json`
manifest under `dist/network/<network>/`. Keep the package id; you need it in
step 5.

## 3. Upload And Vet The DAR

Upload the DAR to your validator's JSON Ledger API. This also vets it, and the
interfaces package inside it, on the synchronizer.

```bash
export LEDGER_URL=https://<your-validator-json-api>
export CANTON_ADMIN_TOKEN=<participant admin token>
curl -fsS -X POST "$LEDGER_URL/v2/packages" \
  -H "Authorization: Bearer $CANTON_ADMIN_TOKEN" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @dist/network/mainnet/<the built DAR>.dar
```

A `200` with body `{}` means it was accepted. A `400` names the problem in its
`code` field; the most common one, `KNOWN_PACKAGE_VERSION`, means the DAR was
not built against your network's packages.

Look up your participant id and synchronizer id; you need both below and the
synchronizer id again in step 5:

```bash
curl -fsS "$LEDGER_URL/v2/parties/participant-id" -H "Authorization: Bearer $CANTON_ADMIN_TOKEN"
curl -fsS "$LEDGER_URL/v2/state/connected-synchronizers" -H "Authorization: Bearer $CANTON_ADMIN_TOKEN"
```

Check: ask your node which Streams packages it has vetted.

```bash
curl -fsS -X POST "$LEDGER_URL/v2/package-vetting/list" \
  -H "Authorization: Bearer $CANTON_ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"packageMetadataFilter":{"packageNamePrefixes":["canton-streams"]},
       "topologyStateFilter":{"participantIds":["<participant id>"],
                              "synchronizerIds":["<synchronizer id>"]}}'
```

The response lists `canton-streams` with the package id from step 2.

## 4. Create Your Parties And Service User

You need two parties on your validator:

- **Operator**: signs the schedule records and each period's settlement.
- **Treasury**: pays. Use an existing party if you already have one.

```bash
curl -fsS -X POST "$LEDGER_URL/v2/parties" \
  -H "Authorization: Bearer $CANTON_ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"partyIdHint":"acme-payroll-operator","identityProviderId":""}'
```

Repeat with your treasury hint if you need a new one. Each call returns the
full party id (`name::1220…`).

Create the ledger user the proxy and runner act as. Its id must match the
subject (`sub`) of the ledger tokens your validator's identity provider
issues for it.

```bash
export CANTON_JSON_API_URL=$LEDGER_URL
node scripts/provision-streams-service.mjs \
  --api-url "$LEDGER_URL" \
  --user-id <service user id> \
  --primary-party <operator party> \
  --act-as <operator party> \
  --act-as <treasury party> \
  --grant-read-as-any-party
```

If some recipients are parties hosted on your own validator, add an
`--act-as` for each of them too, so the runner can sign their approval in
step 8.

Check: the script prints `user created: true` and an `actAs granted:` line
listing every party you passed.

## 5. Configure And Start The Proxy

Create a private environment file, for example `/etc/canton-streams/proxy.env`:

```env
PROXY_PORT=4000
PROXY_BIND_HOST=127.0.0.1
NODE_ENV=production

PROXY_AUTH_MODE=jwt
PROXY_OIDC_ISSUER=https://<your identity provider>
PROXY_JWT_AUDIENCE=<audience your tokens carry>
PROXY_SERVICE_TOKEN=<random 32+ byte secret>
PROXY_ESCROW_OPERATOR=<operator party>
PROXY_DISTRIBUTION_OPERATOR=<operator party>
PROXY_OPERATOR_READERS=<operator party>

CANTON_JSON_API_URL=<your JSON Ledger API URL>
CANTON_LEDGER_TOKEN=<ledger token for the service user>
CANTON_USER_ID=<service user id>
CANTON_SYNCHRONIZER_ID=<synchronizer id from step 3>
CANTON_STREAMS_PACKAGE_ID=<package id from step 2>
CANTON_STREAMS_APP_ID=acme-payroll

REGISTRY_API_URL=<the network's Scan URL>
DISTRIBUTION_REGISTRY_API_URL=<the network's Scan URL>
CC_ADMIN_PARTY=<the network's DSO party>
TRANSFER_VERSION=v2
```

Optionally set `PROXY_USER_PARTIES` to a comma-separated list of the parties
allowed to call user routes; the proxy logs a warning while it is unset.

Generate the service secret with `openssl rand -hex 32`. Keep it on the
server. It authorizes the operator steps, so never put it in a browser,
a `VITE_*` variable, or a log.

For USDCx, also set `USDCX_ADMIN_PARTY`, `USDCX_REGISTRY_API_URL`, and
`USDCX_TRANSFER_VERSION=v2`; see [Per-Asset Configuration](./per-asset-config.md).

If your identity provider has no OIDC discovery document, set
`PROXY_JWT_ISSUER` instead of `PROXY_OIDC_ISSUER`; the proxy then reads keys
from `<issuer>/.well-known/jwks.json`. If you sign the proxy's tokens
yourself, keep the public keys in a local JWKS file and set
`PROXY_JWT_JWKS_FILE` to its path; the issuer and audience are still checked.
If your tokens carry the party under a claim other than `party` or `sub`, set
`PROXY_JWT_PARTY_CLAIM`.

### Ledger tokens from your identity provider

Most validators issue ledger tokens that expire, often daily. Instead of
`CANTON_LEDGER_TOKEN`, point the proxy at a file that holds the current token:

```env
CANTON_LEDGER_TOKEN_FILE=/etc/canton-streams/ledger.token
```

The proxy re-reads the file whenever it changes, so a restart is not needed
when the token rotates, and a restart never requests a token. Keep the file
fresh with `scripts/refresh-ledger-token.sh`, run hourly from cron or a
systemd timer:

```bash
scripts/refresh-ledger-token.sh /etc/canton-streams/idp.env /etc/canton-streams/ledger.token
```

`idp.env` holds `AUTH0_TOKEN_URL`, `AUTH0_CLIENT_ID`, `AUTH0_CLIENT_SECRET`
and `AUTH0_AUDIENCE` for a client-credentials application. The script only
asks for a token when the current one has less than an hour left, and never
more than once in 20 hours, so a daily token costs one request a day.

Start it:

```bash
set -a; . /etc/canton-streams/proxy.env; set +a
node canton-streams-proxy.cjs
```

Run it under systemd or your process manager in production.

Check: `curl http://127.0.0.1:4000/api/health` returns `200`, and
`curl http://127.0.0.1:4000/api/assets` lists CC with your network's DSO
party.

## 6. Create The Payroll

Write the payroll as JSON. Fixed amounts per period suit salaries:

```json
{
  "streamId": "acme-payroll-2027-01",
  "payerAccount": { "owner": "<treasury party>", "id": "" },
  "instrumentId": { "admin": "<DSO party>", "id": "Amulet" },
  "grossAmountPerPeriod": "3000",
  "periodSeconds": 2592000,
  "startTime": "2027-01-01T00:00:00Z",
  "legs": [
    { "legId": "alice", "receiver": { "owner": "<alice party>", "id": "" },
      "rule": { "type": "fixed", "amountPerPeriod": "1800" } },
    { "legId": "bob", "receiver": { "owner": "<bob party>", "id": "" },
      "rule": { "type": "fixed", "amountPerPeriod": "1200" } }
  ]
}
```

Fixed amounts must add up to `grossAmountPerPeriod`. Percentage rules
(`{ "type": "percentage", "basisPoints": 9000 }`) must add up to `10000`. One
payroll uses one kind of rule and at most 25 recipients. The first period is
due one `periodSeconds` after `startTime`.

The runner reads these environment variables:

| Variable | Value |
| --- | --- |
| `PROXY_URL` | `http://127.0.0.1:4000` |
| `PROXY_SERVICE_TOKEN` | The secret from step 5 |
| `OPERATOR_PARTY` | Operator party id |
| `OPERATOR_TOKEN` | A token from your identity provider for the operator party |
| `LEDGER_URL` | Your JSON Ledger API URL |
| `LEDGER_TOKEN` | Ledger token for the service user |
| `LEDGER_TOKEN_FILE` | File holding the ledger token, re-read on every call; use instead of `LEDGER_TOKEN` |
| `LEDGER_USER_ID` | Service user id |

Create it:

```bash
node scripts/distribution-operator.mjs create payroll.json
```

Check: `node scripts/distribution-operator.mjs status acme-payroll-2027-01`
shows `AwaitingFunding`.

## 7. Fund The Runway

Your treasury signs one allocation that covers several periods. Set
`PARTY_TOKEN` to a token from your identity provider for the treasury party,
then:

```bash
PARTY_TOKEN=<treasury token> \
  node scripts/distribution-operator.mjs fund acme-payroll-2027-01 --periods 3
```

The runner picks unlocked treasury holdings, signs the allocation as the
treasury through your ledger, and records it. The settlement deadline defaults
to one period (at least one day) after the last funded period is due; pass
`--deadline <ISO time>` to choose it.

Check: `status` shows `AwaitingRecipients` and `funded=9000.0000000000`.

## 8. Have Each Recipient Authorize

Each recipient approves receipt once per runway. Approval is a no-funds
allocation that only lets the operator deliver this payroll to them.

**Recipients with their own wallets.** Your employee portal requests the
command for the signed-in employee and passes it to their wallet to sign:

```http
POST /api/distributions/<record contract id>/prepare-recipient-authorization
Authorization: Bearer <token for the employee's party>

{ "receiverAccount": { "owner": "<employee party>", "id": "" } }
```

The response holds `command` and `disclosedContracts`. Submit them through
the employee's wallet, for example with the Canton dApp SDK
(`prepareExecute`) or a CIP-103 wallet. The token must come from your
identity provider, so your portal is where employees log in.

**Recipients hosted on your validator.** The runner signs for them directly:

```bash
PARTY_TOKEN=<token for that recipient> \
  node scripts/distribution-operator.mjs authorize acme-payroll-2027-01 --receiver <party>
```

Recipients can approve in any order and at the same time. The runner in step 9
records every approval it sees on the ledger and activates the payroll once all
recipients have approved.

Check: once all have approved and the runner has run, `status` shows
`DistributionActive` with `recipients=2/2`.

## 9. Run The Operator

```bash
node scripts/distribution-operator.mjs run
```

The runner checks every distribution your operator owns every 15 seconds. It:

- records payer funding and recipient approvals that appear on the ledger;
- activates a payroll when every recipient has approved;
- settles each period when it is due, paying every recipient in one
  transaction, and records the result.

Keep it running as a service next to the proxy. Add `--stream <streamId>` to
watch a single payroll.

Check: after the first period is due, the log prints `period 1 settled` with
an update id, and `status` shows `periods=1`. For CC, open the update id on
the network's Scan: the transaction is `SettlementFactory_SettleBatch`, and
its metadata carries `cantonstreams.dev/ref` and `cantonstreams.dev/app`.

## Count Your Usage

The repository's usage report reads public Scan with no special access and
groups Streams settlements by app:

```bash
SCAN_URL=<the network's Scan URL> SINCE=2027-01-01T00:00:00Z \
  node scripts/scan-usage-report.mjs
```

Send your app id and treasury party id to the maintainers. They add you to
the integrator registry (see `config/integrators.example.json`). Your payer
party is the authoritative proof that the payments are yours; the app label
is only used when a party is not registered.

USDCx activity is not visible on public Scan. For USDCx payroll, share the
settlement update ids the runner logs.

## Running It Day To Day

- **Next runway.** When every funded period has settled, the payroll returns
  to `AwaitingFunding`. Fund again (step 7). Recipients approve again for the
  new runway (step 8).
- **Changing recipients.** Create a new distribution with the new list once
  the current runway has settled.
- **Ledger token expiry.** With `CANTON_LEDGER_TOKEN_FILE` for the proxy and
  `LEDGER_TOKEN_FILE` for the runner, both pick up each refreshed token on
  their own. With static `CANTON_LEDGER_TOKEN` and `LEDGER_TOKEN`, restart both
  with a fresh token before it expires.
- **Upgrades.** A new Streams release with a new DAR repeats steps 2, 3 and 5.
- **State.** Distributions live on your ledger. The proxy and runner keep no
  payroll state of their own, so restarting them is safe.

## Known Limitations

- The reference dashboard logs wallet users in without a token, which only
  works with the proxy's local development mode. Behind `PROXY_AUTH_MODE=jwt`,
  employees sign through your own portal as described in step 8.
- A new runway cannot be added until the current one has fully settled.
- USDCx settlements are not visible on public Scan.
