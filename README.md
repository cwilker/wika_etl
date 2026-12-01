# Wika Network ETL

Indexes **Wika Node 4.x** (Polkadot SDK) into Postgres, with optional Neo4j and Elasticsearch projections. SubQuery reads finalized blocks and routes `likes.Liked` and `owners.UrlOwnerRegistered` by metadata names, independently of pallet indices. URL strings are decoded directly from the event's UTF-8 bytes and preserved exactly as recorded on chain.

- **Postgres / GraphQL:** block progress, likes, ownership history, current ownership flags, and legacy page metadata. Publisher fetches now run in Discovery’s separate durable preview worker, so likes and claims never wait for a webpage during indexing.
- **Neo4j:** users, URLs, `LIKES` counts, and current `OWNS` relationships.
- **Elasticsearch:** page titles, descriptions, images, and icons fetched from liked/claimed URLs.

The wallet connects directly to the chain; this service supplies indexed history and discovery data. It does not yet index individual owner/referrer/liker payouts.

## Local setup

Requirements: Node.js 22.12+, npm, Docker Compose, and a Wika 4.x **archive node** reachable by both the host and containers. The old 2021 chain database is not compatible with the new chain; use a fresh database/volume for this indexer. No old data is deleted automatically.

Start a local node from the sibling checkout:

```sh
cd ../wika_node
./target/release/wika-node --dev --state-pruning archive --blocks-pruning archive --rpc-external --rpc-cors=all
```

Then, from `wika_etl/subql_wika`:

```sh
npm ci --ignore-scripts
cp .env.example .env
npm run codegen
npm run build
WIKA_NODE_URL=ws://127.0.0.1:9944 \
WIKA_INDEXER_URL=ws://host.docker.internal:9944 \
npm run configure
docker compose up -d --build
```

`configure` connects to the node, checks that the Wika events exist, and writes ignored `project.local.yaml` with its actual genesis hash. `WIKA_NODE_URL` is used by the setup command; `WIKA_INDEXER_URL` is the address the indexer will use. `WIKA_START_BLOCK` defaults to 1. For a remote archive node, use its URL for both endpoints. Re-run configuration after resetting the chain, and use a new indexer database for the new chain state.

The checked-in `project.yaml` is a codegen/build template for the local dev chain. The running Compose service uses `project.local.yaml`. Keep the generated file beside `schema.graphql` and `dist/`.

Postgres is exposed on `127.0.0.1:5433`; GraphQL is at `http://localhost:3000`. A basic query:

```graphql
{
  likeEvents(first: 10, orderBy: BLOCK_NUM_DESC) {
    nodes { id url user numLikes blockNum }
  }
  urlRegisteredEvents(first: 10, filter: { active: { equalTo: true } }) {
    nodes { url owner blockNum }
  }
}
```

Logs: `docker compose logs -f subquery-node`. Stop with `docker compose down` (data volumes are retained).

## Configuration and optional search services

SubQuery 6 reads mapping settings from **the project's `.env` file**, rather than inheriting arbitrary host environment variables. Compose reads the same file for database connection settings. Start from `.env.example`; Postgres indexing defaults to enabled, and Neo4j, Elasticsearch, and email alerts default to disabled.

To enable the search projections:

1. Set `NEO4J_ENABLE=1` and `ES_ENABLE=1` in `.env`, along with the corresponding connection credentials.
2. Start the optional services: `docker compose --profile search up -d neo4j es kibana`.
3. Initialize Neo4j constraints before starting indexing:

   ```sh
   docker compose exec -T neo4j cypher-shell -u neo4j -p YOUR_PASSWORD < neo4j_init.cql
   ```

4. Start/restart indexing: `docker compose up -d --force-recreate subquery-node graphql-engine`.

Neo4j Browser: `http://localhost:7474`; Kibana: `http://localhost:5601`. If you enable projections after indexing has begun, historical records are not automatically backfilled; replay into fresh projection databases and a fresh indexer schema.

Mappings fetch pages and use external databases, so the runner uses SubQuery's supported `--unsafe` flag. The old private sandbox override and disabled TLS certificate verification have been removed. The [SubQuery runner reference](https://subquery.network/doc/indexer/run_publish/references.html) explains this mode.

## Running without Docker

Provision Postgres (16+ recommended) and run `scripts/init-db.sql` as a database administrator to enable `btree_gist`, which SubQuery historical storage requires. Set the database host, port, and credentials in `.env` to match your local database. Then:

```sh
npm run configure
set -a
. ./.env
set +a
TZ=UTC npx subql-node -f project.local.yaml --db-schema=app --unsafe --batch-size=1
```

In a second shell with the same exported database settings, start GraphQL on a separate port:

```sh
TZ=UTC npx subql-query --name=app --port=3001 --playground --indexer=http://localhost:3000
```

The Compose stack initializes the extension, sets UTC, and builds locked indexer/query images plus the PostgreSQL derivative. The local ARM64 build/scan/startup gate passes; AMD64 and full containerized indexing remain pending. See [image gate and runtime changes](subql_wika/IMAGE_VALIDATION.md).

## Validation

```sh
npm run codegen
npm run typecheck
npm run build
npm test
```

The lockfile and root GraphQL 15 pin keep the query service compatible while the CLI uses its own GraphQL 16 dependency. The explicit `apollo-server-core@3.13.0` dependency supplies an undeclared direct import in `@subql/query@2.25.0`; relying on npm to hoist it from `apollo-server-express` breaks after a dependency refresh.

### Dependency release status

The high/critical dependency gate now passes: **0 critical, 0 high**, with **15 moderate and 15 low** package findings still requiring review. This does not grant production approval. See [dependency remediation and compatibility limits](subql_wika/DEPENDENCIES.md) for the exact pins, local patches and remaining advisories.

```sh
# From wika_node/compatibility:
npm run check:dependencies -- --workspace ../.. --consumer etl
```

Install with `npm ci --ignore-scripts`. The `codegen` and `build` commands explicitly apply fingerprint-checked compatibility patches; no dependency install scripts are executed. If starting the runner directly after installing, run `npm run prepare:dependencies` first. Keep the `@subql/common@5.8.2` override and lockfile: an [upstream security report](https://github.com/subquery/subql/issues/3047) identifies malicious 5.8.3.

Compose now builds the indexer and query images from this project's audited lockfile, rather than using upstream images with their own dependencies. Rebuild with `docker compose build` after changing dependencies. Only the generated manifest and `.env` are mounted into the indexer; the image contains its compiled mappings, schema and dependencies. Do not mount the whole host project over `/opt/wika-etl`, which would replace the tested image files.

The regression suite runs without external services. It covers named-event dispatch, SCALE URL decoding, ownership events without extrinsics, paginated owner deactivation, legacy explicit metadata persistence, publisher-fetch independence for likes/claims, and propagation of storage failures.

A full live test requires a disposable Wika `--dev` chain with the external development claim verifier dependencies installed (`npm ci --ignore-scripts` in `wika_node/verifier`) and a local Postgres database with `btree_gist` installed:

```sh
WIKA_NODE_URL=ws://127.0.0.1:9944 \
WIKA_TEST_DB_PORT=5433 \
npm run test:integration
```

Optional test variables: `WIKA_TEST_DB_HOST`, `WIKA_TEST_DB_NAME`, `WIKA_TEST_DB_USER`, `WIKA_TEST_DB_PASS` (defaults: `127.0.0.1`, `postgres`, `postgres`, `postgres`). `WIKA_NODE_CHECKOUT` selects the node checkout. The test starts the external verifier with development-only signed-head fixtures, submits likes, claims, cooperative replacement and historical withdrawal, launches SubQuery and GraphQL, and compares exact financial records and ownership boundaries. It creates/removes its own database schema. Live tests skip without their node/database variables; the compatibility suite requires them and never skips. Use a separate disposable chain for each consumer; sharing funded test accounts or reviewer keys across parallel suites causes nonce conflicts.

## Financial indexing (runtime 402)

Replay finalized blocks **from block 1 into a fresh schema**. Starting midway cannot reconstruct old escrow or ownership periods; missing periods/backlogs fail indexing. No historical migration is included.

- `PageFinance`: exact unclaimed, lifetime accrued and withdrawn planck; current period; pending replacement and verification pointers; last indexed block/event.
- `OwnershipPeriod`: owner and URL indexes, exact accrued/balance/withdrawn values, active flag, proof digest and verification timestamp, start/end block **and event index**. The first period receives backlog once; later periods begin with zero backlog. Historical earnings stay with their original wallet.
- `PageReplacement`: candidate index, deadline, earliest activation, bond, approvals, objection and final outcome.
- `ClaimVerification`: requester, purpose, proof digest, expiry and check result.
- `BondSettlement`: exact returned/forfeited bond outcomes. `ClaimActivity` preserves every reviewed owners event, including quorum/transition failures, as raw codec JSON with deterministic block/event IDs.

All money uses `BigInt`, never JS `Number`. SubQuery block transactions make retries atomic; event IDs prevent duplicate financial application. Read-model writes use events, not latest RPC storage, so replay is deterministic. Metadata fetches remain a separate best-effort projection.

Example GraphQL portfolio query (substitute the wallet address):

```graphql
{
  ownershipPeriods(filter: { owner: { equalTo: "WALLET_ADDRESS" } }, first: 25) {
    nodes { url period active balance accrued withdrawn startedBlock endedBlock verifiedAt }
    pageInfo { hasNextPage endCursor }
  }
}
```

These are historical balances, **not withdrawal authorizations**. Show indexer freshness and re-read the node before signing; pending challenges and expired proof freshness can block withdrawals. This projection is not a complete wallet/network-fee ledger: fees are not inferred from mutable price settings, and a recorded bond settlement is not a claim that a bond is still held. Use node reads for current bond/retry eligibility. SubQuery's raw SQL tables contain historical versions; filter `upper_inf(_block_range)` for current rows, or use GraphQL's current view.

The ETL compatibility contract requires the complete owners event set. An added, removed or changed event triggers consumer review; the mapper also refuses unreviewed owners events. Update reviewed handling and regression scenarios before accepting a new baseline.

The original external-service tests remain under `src/tests` and can be run with `npm run test:legacy`; some assert historical public webpage metadata. They are not the compatibility regression suite.

## Processing guarantees and limits

All chain and projection writes are awaited. A database/projection failure fails the handler so SubQuery does not silently advance. Metadata fetch failures are tolerated; requests have time and response-size limits.

Postgres uses SubQuery's block transactions. Elasticsearch overwrites documents by URL. Neo4j applies each like once using its event ID, with atomic count updates; ownership replaces previous `OWNS` edges. Keep Neo4j constraints initialized, process blocks in order, and index finalized blocks only. External databases do not participate in Postgres transactions and are not automatically rewound by SubQuery: for a manual rewind, chain reset, or change to indexed history, rebuild those projections alongside a fresh indexer schema. Event IDs are block-height/event-index pairs and are scoped to one chain's database.

The older Linux installation, troubleshooting, and template change-log documents describe the 2022 stack. Use this README for the current setup.

## Node compatibility checks

This repository declares its node requirements in `compatibility/node-contract.json` (at the repository root). The accompanying `suite.json` defines its build, regression, and live behavior checks. Node changes are tested against these requirements in the node CI consumer matrix; this repository's `Node compatibility` workflow also tests consumer changes against its configured node revision.

From the package directory, with an isolated development node running:

```sh
WIKA_NODE_URL=ws://127.0.0.1:9944 npm run test:compatibility
```

Also set `WIKA_TEST_DB_PORT` for a dedicated test Postgres; user/password/database default to `postgres`. The suite creates test schemas and the `btree_gist` extension.

Install dependencies in the sibling `wika_node/compatibility` directory first. Set `WIKA_NODE_CHECKOUT` if the node checkout is elsewhere. This command fails when required configuration is missing; live checks cannot silently skip. Reports go to `compatibility/reports` at the repository root. The node's [compatibility guide](https://github.com/randombishop/wika_node/blob/polkadot-sdk-upgrade/compatibility/README.md) documents the full local runner, supported contracts, and the initial cross-repository CI rollout. The workflow files must be committed and pushed to the configured refs before remote checks become active.

The sibling React workspace's `npm run test:portfolio-live` also runs this financial scenario with the real owners dashboard attached. It owns the development node and, optionally, a disposable embedded PostgreSQL, so a separate node terminal is unnecessary. Its explicit `WIKA_PORTFOLIO_LIVE_MODULE` hook in `tests/live.test.ts` adds browser assertions at ownership/replacement boundaries and submits the historical withdrawal through the dashboard instead of the test's direct node call. Ordinary ETL integration runs retain their existing direct transaction path. See the [owners integration instructions](../wika_plugins_react/examples/owners/README.md) for prerequisites and evidence scope.


### Signed host referrals (runtime 403)

The finalized projection now includes `HostAuthorization`, bounded per-source `HostKeyState`, and `ReferralPayment`. It indexes key generations, revocations, ownership-period invalidation and exact emitted payment amounts and policy commitments. Receipts carry chain time, block hash, event index and extrinsic index. Replays do not double credit a receipt. `Liked` still drives the existing Discovery feed.

Run codegen and build, then replay from block 1 into a new schema for the complete host history. Preserve operator schemas. Generated GraphQL provides indexed source, payer, recipient, authorization and request filters; always use a bounded `first` and pagination. The `active` key flag describes lifecycle state; current verification freshness and eligibility are resolved by the runtime.

## Versioned payout policies

Runtime 404 adds `PagePayoutPolicy`, `PolicyActivity`, `EconomicPayment` and `SupporterPayment` projections. Actual distribution events supply exact historical amounts, retained allocations and legacy dust; replay rejects broken conservation. Configure/lock history and custom-claim outcomes stay distinct from ownership activation. Generate/build the schema, replay from block 1 into a new database schema and validate before switching readers. Never replace an operator database automatically. See the [implementation report](../docs/page-economics-implementation.html).
