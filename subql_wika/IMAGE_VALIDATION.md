# ETL container validation

The complete local **linux/arm64 image gate passed** on November 16, 2026 (UTC evidence dated November 17). All three derived images report **0 high / 0 critical** findings. Indexer and query each retain 47 medium, 13 low and 2 unknown scanner matches; PostgreSQL reports no findings. These differ from npm audit's propagated package counts. No advisory is suppressed.

The gate verified builds, both non-root service entrypoints, five dependency/HTTP tests inside each service image, package-scan coverage, PostgreSQL fresh named-volume initialization/restart, btree_gist, and actual query startup with exact 30-digit values. The workspace saves exact image IDs, source hashes, full scans/SBOMs and stage logs under `docs/release-evidence/container-arm64-*`.

The first image attempt passed execution checks but found Go-library advisories in the build-only esbuild executable brought in by tsx. A separate runtime-files stage removes those packages after build tests; the complete gate then passed. Build dependencies remain in the audited lockfile and build stage. This is removal from deployed files, not an advisory exception.

**Limits:** AMD64 derived images, the complete chain-to-indexer financial scenario inside containers, optional search images and remote CI remain unverified. Native runtime-402 financial integration already passes. No production deployment or approval is claimed.

## Run on a Docker-capable host

Use Node 22.12+, Docker Engine with Linux containers, and Trivy **0.76.2**. Verify Trivy's official release checksum or use the pinned installer in `.github/workflows/ci.yml`. From `subql_wika`:

```sh
npm run check:images -- ../compatibility/reports/images
```

The command uses Node built-ins and does not need local npm installation, `.env`, operator credentials, a chain, host bind mounts or registry publishing. A remote Docker context works too. Allow several GB for builds, layers and the scanner database. Reports are written on the machine running the command.

The gate (the local ARM64 run exercised every stage):

1. Builds both service targets with fresh base-image pulls and the audited lockfile. Builds generate entities, typecheck, build mappings, run mapping/dependency tests and enforce the npm high/critical threshold.
2. Checks non-root entrypoints, Node 22, disabled update notifications, root-owned dependencies and absence of shell/package managers and build-only tsx/esbuild. Runs dependency and real HTTP-policy tests with a read-only filesystem and dropped capabilities.
3. Builds PostgreSQL 16, checks its non-root account and absence of `gosu`, and scans all three exact image IDs. Scans cover OS and installed language packages. Required service-package coverage is checked explicitly, including deployed dependencies labelled `devDependencies`.
4. Saves full vulnerability JSON and CycloneDX inventories. Any high/critical finding fails the gate, including findings without a fix. No ignore file or vulnerability exception is applied. The script checks the threshold after saving reports and exercising startup.
5. Starts PostgreSQL on a private Docker network with a fresh named volume, installs `btree_gist`, writes an exact value, restarts and verifies persistence, and exercises the real query entrypoint against an exact 30-digit value and rejected/valid HTTP requests. This is a query startup smoke test; full chain indexing and optional search images are separate gates.
6. Removes this run's containers, private network, named volume and uniquely tagged images. It does not prune shared Docker caches or touch operator volumes. Failed stages retain logs and `result.json`.

The vulnerability database is cached in the report directory’s sibling `.trivy-cache`, outside uploaded evidence. GitHub push, pull-request and manual dispatch events are configured to run the same gate, with read-only permissions and artifacts retained on failure. The workflow has not been published/run remotely through the current read-only repository connection.

## Runtime layout validated on ARM64

The build stage uses Node 22 on Debian Bookworm. The runtime uses official distroless Node 22 / Debian 13 as UID/GID 65532, without npm, Yarn or a shell. Its absolute executable is `/nodejs/bin/node`; health checks and entrypoint overrides use that path. Build-only tsx, esbuild and the platform-specific esbuild binary are excluded after build tests. Runtime checks explicitly verify their absence; services use compiled JavaScript. Any future native modules require a compatible Node ABI and libc.

`Dockerfile.postgres` retains PostgreSQL 16 and its official entrypoint, starts directly as its existing `postgres` account, and removes the unused root-to-postgres helper. Existing data mounts must already belong to that account (UID/GID 70 for this Alpine image). It cannot repair root-owned mounts. Do not change or delete an existing volume to make tests pass. The gate passed initialization and restart on a disposable named Docker volume with that account. It did not touch operator volumes. Full Compose indexing with operator configuration remains separate.

## Earlier registry base-image comparison

Trivy 0.76.2's official archive checksum was verified. Registry scans covered **linux/amd64 base images only**. The workspace saves digests, inventories and compressed original reports in `docs/release-evidence/readiness-base-images.json`. That earlier comparison does not validate AMD64 derived service images. The later ARM64 gate above scans the actual derived images.

| Registry image | OS high / critical | Other high / critical | Disposition |
| --- | --- | --- | --- |
| `node:22-bookworm-slim` | 37 / 1 | 10 / 0, bundled npm | Build stage only; replaced as runtime. |
| `node:22-trixie-slim` | 47 / 0 | 10 / 0, bundled npm | Compared; not selected. |
| `gcr.io/distroless/nodejs22-debian13:nonroot` | 0 / 0 | None reported | Selected runtime; base retains 43 medium, 12 low, 2 unknown. |
| `postgres:16-alpine` | 0 / 0 | 25 / 1, Go library in `gosu` | Helper removal subsequently passed the derived ARM64 image scan, startup and restart. |

These matches are not confirmed exploit paths. Debian records Bookworm's CVE-2023-45853 source-package match as ignored because the affected MiniZip code is not built into its binaries. No suppression was added. The selected runtime reduces package surface. Removing unused `gosu` does not establish that every reported Go advisory was exploitable in that helper.

Primary references: [distroless images](https://github.com/GoogleContainerTools/distroless), [PostgreSQL non-root entrypoint](https://github.com/docker-library/postgres/blob/master/docker-entrypoint.sh), [Debian CVE assessment](https://security-tracker.debian.org/tracker/CVE-2023-45853), [Trivy installed Node packages](https://trivy.dev/docs/latest/coverage/language/nodejs/).

## Local test-host setup and cleanup

After disk space was freed, a disposable Colima profile ran Docker with native ARM64 hardware acceleration, four CPUs, 4 GiB RAM, no host filesystem mounts, and an unchanged default Docker context. macOS 12 required a temporary QEMU 10.0.15 build with a small legacy Hypervisor API compatibility patch. The patch and source/archive fingerprint are recorded separately in `container-host-qemu-macos12.patch` and `container-host-setup.json`; they are test-host tooling, not application-image changes. The system compiler was not changed.

The disposable profile, its build cache, temporary compiler/tool downloads and task-only Trivy database cache were removed after evidence capture. No running project services, registry publishing or deployment remain from the check. Repeat on any normal supported Linux Docker host using the command above; the Mac-specific bootstrap is unnecessary there.
