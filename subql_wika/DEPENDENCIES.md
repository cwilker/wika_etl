# ETL dependency remediation

November 16, 2026. The previous audit reported 5 critical and 29 high package findings. The updated lockfile reports **0 critical, 0 high, 15 moderate, 15 low**. `npm audit` includes the runner, query service and development tools; the release threshold remains `high`. No advisory is suppressed or allowlisted. Package findings include inherited severity from transitive dependencies, not 34 separate exploitable bugs.

## Changes

SubQuery's top-level versions remain CLI 6.6.3, node 6.5.0 and query 2.25.0. This is a locally maintained compatibility configuration, not an upstream-supported security release. Exact npm overrides and the committed lockfile make that configuration reproducible.

| Dependency group | Remediation |
| --- | --- |
| `vm2` | 3.9.19 → 3.12.2, the maintained patched sandbox. |
| Git tooling | `simple-git` 4.1.0 resolves the corrected argv parser. |
| MCP and validation | MCP SDK 1.32.2 and Zod 4.6.7. |
| GraphQL helpers | `@graphql-tools/utils` 12.1.0 fixes the vulnerable merge helper. |
| HTTP and parsing | Patched Express 4, body-parser 1, Multer 2.5.0, Axios 0.35.0, WebSocket 8, JS-YAML 4, protobufjs 8 and parse-duration 2. |
| Build/test tools | Mocha 12.0.3, Glob 14.0.6, patched minimatch branches, nanoid 3.3.20, serialize-javascript 7.1.4 and tmp 0.2.7. YAML is pinned to 2.9.1. |
| Follow-up compatibility updates | UUID 11.1.1 retains CommonJS v1/v4 consumers; minimatch 11.0.9 covers both Mocha and Oclif. |
| Supply chain | Keep `@subql/common` at 5.8.2; see the [upstream compromised-release report](https://github.com/subquery/subql/issues/3047). |

Some overrides cross upstream major-version ranges. Wika's generation, build, mapping and live financial pipeline must pass before accepting this configuration. General SubQuery publishing, MCP commands and optional external search services have not received complete live validation.

## Explicit compatibility patches

`scripts/prepare-subquery.mjs` applies three small patches only to the exact inspected upstream package versions and SHA-256 fingerprints. It accepts already-patched files and fails on unexpected contents or versions. Remove/review each patch when upgrading its upstream package. `npm ci --ignore-scripts` disables dependency install hooks; the project's `precodegen`, `prebuild` and `pretest:integration` hooks apply these patches explicitly. Direct runner/query users must run `npm run prepare:dependencies` once after installation.

1. **CLI/Zod 4:** the CLI's flag adapter reads Zod 3 internals. Defaults are values in Zod 4 and arrays expose `element`; update those two accesses. Actual defaults, optional arguments and repeated flags are tested.
2. **Runner/DNS:** vm2 now blocks process-wide DNS access. The optional Neo4j driver imports `dns` even when disabled. In the runner's existing unsafe mode, expose only `lookup`, and only for the hostname in the operator's `NEO4J_HOST` when `NEO4J_ENABLE=1`. No DNS mutation, resolver enumeration, arbitrary hostname resolution or safe-mode grant is added. Tests exercise the actual runner sandbox: allowed localhost resolution, denied other hosts, disabled projection, and safe mode. This is a driver compatibility capability, not an SSRF boundary for all mapping HTTP traffic; deployment egress controls remain necessary.

The sandbox update does not establish a general security boundary for arbitrary untrusted mapping code. This project's mappings are trusted and use SubQuery's explicit unsafe mode for external projections.

3. **Query/HTTP:** enable Apollo 3's built-in CSRF prevention and reject GET requests carrying a Content-Type other than application/json. Inspect raw headers to cover duplicates. This follows the broader protection in Apollo 5.5; it is a local mitigation, not a patched Apollo 3 release. Actual SubQuery server-factory tests exercise rejection before resolver execution and successful JSON POST/preflighted GET. A separate real query-entrypoint/PostgreSQL test checks exact numeric data and the policy.

## Service images and validation

The Dockerfile installs this lockfile with scripts disabled, applies the compatibility patches, builds mappings, runs regression tests, and enforces the high/critical audit threshold. Both Compose services use this image source as an unprivileged user. Mount only the configured manifest and `.env`, retaining the image's schema, mappings and modules.

The ETL workflow builds and scans all three mandatory images, runs non-root dependency/HTTP checks and query/PostgreSQL startup, and retains reports/inventories on failure. Distroless Node 22 replaces the slim runtime; PostgreSQL 16 starts as its existing postgres account without the unused gosu helper. Dependencies remain root-owned and update notifications are disabled.

The **complete local linux/arm64 gate passed**: all three builds, both runtime entrypoints and dependency/HTTP suites, PostgreSQL named-volume initialization/restart, btree_gist, exact-value query startup, vulnerability scans, and SBOM generation. Indexer/query each report zero high/critical, 47 medium, 13 low and 2 unknown scanner matches. PostgreSQL reports no findings. These scanner counts differ from npm audit's propagated package findings.

The first image attempt identified Go-library matches in the native esbuild executable installed through build-only tsx. The build stage still installs/audits the lockfile and runs all tests; a separate runtime-files stage excludes tsx/esbuild and their binary/launchers after testing. Actual runtime tests and installed-package scan-coverage assertions pass after exclusion. No advisory suppression or threshold change was used.

This check used a disposable Colima/QEMU test host after disk space was freed; its legacy macOS compatibility patch is recorded separately from application changes. The profile/data, scanner cache and temporary toolchain were removed after saving evidence. **AMD64 derived images, full chain indexing inside containers, optional projections and remote CI remain unverified.** The native full financial pipeline remains covered by its saved passing result. See [image validation evidence, counts and repeat instructions](IMAGE_VALIDATION.md). No production approval is claimed.

Saved audit and functional results are linked from the workspace release report. The complete node consumer gate covers exact escrow, first backlog, withdrawal, cooperative replacement, event boundaries, new-owner earnings and historical withdrawal. The five dependency tests cover CLI/Zod compatibility, oversized collection rejection, sandbox async callbacks, the restricted DNS grant, and actual query HTTP policy. The dedicated PostgreSQL query-entrypoint test passes locally as well.

## Remaining findings and exposure review

The audit reports **15 moderate and 15 low package findings**, down from 20 moderate / 15 low before UUID/minimatch remediation. Propagated package severities are not distinct bugs. All deployed modules remain in scan scope; nothing is suppressed or accepted as a production exception.

| Direct advisory | Inspected path / current exposure | Follow-up |
| --- | --- | --- |
| [Nest common / MIME validation](https://github.com/advisories/GHSA-cj7v-w2c7-cp7c) | Query service uses Nest 9. Its app module has no controllers; the GraphQL integration does not configure file-upload validation pipes. The advisory concerns trusting MIME metadata in file validators. | Migrate the maintained query service to patched Nest; revisit if upload routes are introduced. Current inspection is not an upstream package fix. |
| [Nest core / SSE injection](https://github.com/advisories/GHSA-36xv-jgw5-4q75) | Query service's Nest 9 is affected. This service declares no SSE controllers or user-controlled event type/id bridge. | Upgrade to a maintained patched Nest version; review any future SSE routes. |
| [Apollo 3 / XS-Search](https://github.com/advisories/GHSA-9q82-xgwf-vj6h) | Public query service has no cookie/Basic-auth layer here. Local patch enables CSRF prevention and the GET content-type restriction; real HTTP and query startup tests pass. | Apollo 3 has no patched release. Plan a maintained query migration to Apollo 5.5+; review cookie-auth gateways separately. |
| [Got / Unix-socket redirect](https://github.com/advisories/GHSA-pfrx-2q88-qq97) | Got 9 is pulled by package-json 6 / update-notifier 5 through both common and CLI. Runtime images set NO_UPDATE_NOTIFIER=1, which the notifier checks before update work. Build tools still include it. | Upgrade the notifier/package-json together: forcing Got 11 breaks the old json:true request API. Restrict deployment egress separately. |
| [Elliptic / cryptographic implementation](https://github.com/advisories/GHSA-848j-6mx2-7j84) | Ethers 5 through CLI/network-clients; not a replacement for Wika's wallet signing implementation. CLI tooling is still present in images and counted. | Upgrade upstream publishing/network tooling or separate build-only packages with a dedicated runtime lockfile and complete validation. Do not assume a devDependency label removes exposure. |

The query service requires a maintained NestJS/Apollo migration; no major framework override is forced here. The image gate remains independent from npm audit. Weight/load tests, hostile-network verification, independent verifier operations and external review are separate release requirements.
