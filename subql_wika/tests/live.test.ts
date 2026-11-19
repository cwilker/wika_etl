import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, cp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { parse, stringify } from "yaml";
import { Client } from "pg";
import { ApiPromise, WsProvider, Keyring } from "@polkadot/api";
import { cryptoWaitReady } from "@polkadot/util-crypto";
import { u8aToHex } from "@polkadot/util";

const endpoint = process.env.WIKA_NODE_URL;

test(
  "SubQuery indexes finalized likes and verified ownership from Wika 4.x",
  {
    skip: !endpoint || !process.env.WIKA_TEST_DB_PORT,
    timeout: process.env.WIKA_PORTFOLIO_LIVE_MODULE ? 720000 : 480000,
  },
  async () => {
    const projectRoot = resolve(".");
    const directory = await mkdtemp(join(tmpdir(), "wika-etl-live-"));
    const schema = `wika_test_${Date.now()}`;
    const db = new Client({
      host: process.env.WIKA_TEST_DB_HOST ?? "127.0.0.1",
      port: Number(process.env.WIKA_TEST_DB_PORT),
      user: process.env.WIKA_TEST_DB_USER ?? "postgres",
      password: process.env.WIKA_TEST_DB_PASS ?? "postgres",
      database: process.env.WIKA_TEST_DB_NAME ?? "postgres",
    });
    const api = await ApiPromise.create({ provider: new WsProvider(endpoint) });
    let child: ReturnType<typeof spawn> | undefined;
    let query: ReturnType<typeof spawn> | undefined;
    let output = "";
    let fixture: any;
    let journey: any;
    const server = createServer((_req, res) => res.end(page));
    let page = "";
    try {
      assert.equal(
        (await api.rpc.system.chainType()).isDevelopment,
        true,
        "Live ETL tests require an isolated development chain",
      );
      await db.connect();
      await cryptoWaitReady();
      const alice = new Keyring({ type: "sr25519" }).addFromUri("//Alice");
      const url = `https://etl-claims.example/post-${Date.now()}?label=one,two&word=caf%C3%A9`;
      const fixturePath = resolve(
        process.env.WIKA_NODE_CHECKOUT ?? "../../wika_node",
        "compatibility/src/claims-fixture.mjs",
      );
      const { claimFixture } = await import(pathToFileURL(fixturePath).href);
      fixture = await claimFixture(api, directory, url);
      const bob = new Keyring({ type: "sr25519" }).addFromUri("//Bob");
      const manifest = parse(await readFile("project.yaml", "utf8"));
      manifest.network = { endpoint, chainId: api.genesisHash.toHex() };
      manifest.dataSources[0].startBlock = 1;
      for (const file of ["dist", "schema.graphql", "package.json"]) {
        await cp(join(projectRoot, file), join(directory, file), {
          recursive: true,
        });
      }
      await writeFile(join(directory, "project.yaml"), stringify(manifest));
      await writeFile(
        join(directory, ".env"),
        "DB_ENABLE=1\nNEO4J_ENABLE=0\nES_ENABLE=0\nEMAIL_ALERT_ENABLE=0\n",
      );
      child = spawn(
        process.execPath,
        [
          join(projectRoot, "node_modules/@subql/node/bin/run"),
          "-f",
          directory,
          `--db-schema=${schema}`,
          "--unsafe",
          "--batch-size=1",
          "--port=13100",
          "--store-flush-interval=1",
          "--workers=1",
        ],
        {
          env: {
            ...process.env,
            TZ: "UTC",
            DB_HOST: db.host,
            DB_PORT: String(db.port),
            DB_USER: db.user,
            DB_PASS: db.password,
            DB_DATABASE: db.database,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      child.stdout!.on("data", (data) => {
        output += data.toString();
      });
      child.stderr!.on("data", (data) => {
        output += data.toString();
      });
      async function waitFor<T>(
        fn: () => Promise<T | undefined>,
        label: string,
      ): Promise<T> {
        const deadline = Date.now() + 150000;
        while (Date.now() < deadline) {
          if (child?.exitCode != null)
            throw new Error(`Indexer exited: ${output.slice(-10000)}`);
          const result = await fn();
          if (result !== undefined) return result;
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        throw new Error(
          `Timed out waiting for ${label}: ${output.slice(-10000)}`,
        );
      }
      await waitFor(async () => {
        const result = await db.query("SELECT to_regclass($1) AS name", [
          `${schema}.like_events`,
        ]);
        return result.rows[0].name ?? undefined;
      }, "schema");
      query = spawn(
        process.execPath,
        [
          join(projectRoot, "node_modules/@subql/query/bin/run"),
          `--name=${schema}`,
          "--port=13101",
          "--indexer=http://127.0.0.1:13100",
        ],
        {
          env: {
            ...process.env,
            TZ: "UTC",
            DB_HOST: db.host,
            DB_PORT: String(db.port),
            DB_USER: db.user,
            DB_PASS: db.password,
            DB_DATABASE: db.database,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      query.stdout!.on("data", (data) => {
        output += data.toString();
      });
      query.stderr!.on("data", (data) => {
        output += data.toString();
      });
      await waitFor(async () => {
        if (query?.exitCode != null)
          throw new Error(`Query service exited: ${output.slice(-10000)}`);
        try {
          const response = await fetch("http://127.0.0.1:13101", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ query: "{ __typename }" }),
          });
          const result = (await response.json()) as any;
          if (result.errors) throw new Error(JSON.stringify(result.errors));
          return result.data;
        } catch (error: any) {
          if (error.cause?.code === "ECONNREFUSED") return undefined;
          throw error;
        }
      }, "GraphQL startup");
      async function submit(tx: any) {
        return new Promise<void>((resolve, reject) => {
          let unsub: (() => void) | undefined;
          tx.signAndSend(alice, ({ status, dispatchError }: any) => {
            if (dispatchError) {
              unsub?.();
              reject(new Error(dispatchError.toString()));
            } else if (status.isFinalized) {
              unsub?.();
              resolve();
            }
          }).then((stop: () => void) => {
            unsub = stop;
          }, reject);
        });
      }
      if (process.env.WIKA_PORTFOLIO_LIVE_MODULE) {
        const { startPortfolioJourney } = await import(
          pathToFileURL(resolve(process.env.WIKA_PORTFOLIO_LIVE_MODULE)).href
        );
        journey = await startPortfolioJourney({
          api,
          endpoint,
          queryEndpoint: "http://127.0.0.1:13101",
          url,
          alice,
          bob,
          reportDirectory: process.env.WIKA_PORTFOLIO_REPORT_DIRECTORY,
        });
      }
      await submit(api.tx.likes.like(url, "", 2));
      const like = await waitFor(async () => {
        const result = await db.query(
          `SELECT * FROM "${schema}".like_events WHERE upper_inf(_block_range) AND url=$1`,
          [url],
        );
        return result.rows[0];
      }, "like event");
      assert.equal(like.user, alice.address);
      assert.equal(like.num_likes, 2);
      const proof = await fixture.proof(bob);
      await fixture.publish(proof);
      await fixture.submit(api.tx.owners.claimPage(proof.content), bob);
      const owner = await waitFor(async () => {
        const result = await db.query(
          `SELECT * FROM "${schema}".url_registered_events WHERE upper_inf(_block_range) AND url=$1`,
          [url],
        );
        return result.rows[0];
      }, "ownership event");
      assert.equal(owner.owner, bob.address);
      assert.equal(owner.active, true);
      assert.ok(owner.block_num > like.block_num);
      const ownerHash = await api.rpc.chain.getBlockHash(owner.block_num);
      const ownerBlockEvents = await (
        await api.at(ownerHash)
      ).query.system.events();
      const ownershipEvent = ownerBlockEvents.find(
        ({ event }) =>
          event.section === "owners" && event.method === "UrlOwnerRegistered",
      );
      assert.ok(
        ownershipEvent,
        "Ownership event must exist in the indexed block",
      );
      assert.equal(
        ownershipEvent.phase.isApplyExtrinsic,
        false,
        "Ownership must be indexed without an extrinsic",
      );
      const period = await waitFor(async () => {
        const result = await db.query(
          `SELECT * FROM "${schema}".ownership_periods WHERE upper_inf(_block_range) AND url=$1 AND period=1`,
          [url],
        );
        return result.rows[0];
      }, "funded period");
      assert.equal(BigInt(period.balance), 660000000000n);
      assert.equal(period.owner, bob.address);
      await journey?.firstOwnership();
      await fixture.submit(
        api.tx.owners.withdrawRewards(url, 1, 100000000000n),
        bob,
      );
      await waitFor(async () => {
        const result = await db.query(
          `SELECT * FROM "${schema}".ownership_periods WHERE upper_inf(_block_range) AND url=$1 AND period=1`,
          [url],
        );
        return BigInt(result.rows[0]?.withdrawn ?? 0) === 100000000000n
          ? true
          : undefined;
      }, "author withdrawal");
      // Replacement, same-block period boundaries, historical owner preservation.
      const replacementProof = await fixture.proof(alice);
      await fixture.publish(replacementProof);
      await fixture.submit(
        api.tx.owners.claimPage(replacementProof.content),
        alice,
      );
      await waitFor(
        async () =>
          ((await api.query.owners.pendingReplacements(url)) as any).isSome
            ? true
            : undefined,
        "replacement pending",
      );
      const pending = (
        (await api.query.owners.pendingReplacements(url)) as any
      ).unwrap() as any;
      await journey?.pendingReplacement();
      await fixture.submit(
        api.tx.owners.approveReplacement(url, pending.id),
        bob,
      );
      await fixture.submit(
        api.tx.owners.approveReplacement(url, pending.id),
        alice,
      );
      await fixture.submit(
        api.tx.owners.finalizeReplacement(url, pending.id),
        alice,
      );
      await waitFor(
        async () =>
          ((await api.query.owners.currentPeriod(url)) as any)
            .unwrapOrDefault()
            .toString() === "2"
            ? true
            : undefined,
        "replacement activation",
      );
      await fixture.submit(api.tx.likes.like(url, "", 1), bob);
      if (journey) {
        await journey.replacementActivated();
        await journey.withdrawHistorical();
      } else {
        await fixture.submit(
          api.tx.owners.withdrawRewards(url, 1, 560000000000n),
          bob,
        );
      }
      await waitFor(async () => {
        const result = await db.query(
          `SELECT * FROM "${schema}".ownership_periods WHERE upper_inf(_block_range) AND url=$1 ORDER BY period`,
          [url],
        );
        if (
          result.rows.length !== 2 ||
          BigInt(result.rows[0].balance) !== 0n ||
          BigInt(result.rows[1].balance) !== 330000000000n
        )
          return undefined;
        assert.equal(result.rows[0].owner, bob.address);
        assert.equal(result.rows[0].active, false);
        assert.equal(result.rows[1].owner, alice.address);
        assert.equal(result.rows[0].ended_block, result.rows[1].started_block);
        assert.ok(result.rows[0].ended_event < result.rows[1].started_event);
        return true;
      }, "closed and active financial periods");
      const data = await waitFor(async () => {
        if (query?.exitCode != null)
          throw new Error(`Query service exited: ${output.slice(-10000)}`);
        try {
          const response = await fetch("http://127.0.0.1:13101", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              query: `{
            likeEvents { nodes { url numLikes } }
            ownershipPeriods { nodes { owner balance withdrawn active } }
            pageFinances { nodes { accrued withdrawn unclaimed currentPeriod } }
            bondSettlements { nodes { amount forfeited } }
            claimVerifications { nodes { outcome } }
            urlRegisteredEvents(filter: { active: { equalTo: true } }) { nodes { url owner } }
          }`,
            }),
          });
          const result = (await response.json()) as any;
          if (result.errors) throw new Error(JSON.stringify(result.errors));
          const finance = result.data?.pageFinances?.nodes?.[0];
          if (
            !finance ||
            result.data.ownershipPeriods.nodes.length !== 2 ||
            BigInt(finance.accrued) - BigInt(finance.withdrawn) !==
              330000000000n
          )
            return undefined;
          return result.data;
        } catch (error: any) {
          if (error.cause?.code === "ECONNREFUSED") return undefined;
          throw error;
        }
      }, "GraphQL query");
      assert.ok(
        data.likeEvents.nodes.some(
          (row: any) => row.url === url && row.numLikes === 2,
        ),
      );
      assert.equal(data.ownershipPeriods.nodes.length, 2);
      assert.equal(data.bondSettlements.nodes.length, 1);
      assert.equal(
        BigInt(data.pageFinances.nodes[0].accrued) -
          BigInt(data.pageFinances.nodes[0].withdrawn),
        330000000000n,
      );
      assert.equal(data.urlRegisteredEvents.nodes[0].owner, alice.address);
      await journey?.withdrawalIndexed();
    } finally {
      await journey?.stop();
      if (process.env.WIKA_PORTFOLIO_REPORT_DIRECTORY)
        await writeFile(
          join(process.env.WIKA_PORTFOLIO_REPORT_DIRECTORY, "etl-services.log"),
          output,
        );
      await fixture?.stop();
      for (const service of [query, child]) {
        if (service && service.exitCode == null) {
          service.kill("SIGTERM");
          await Promise.race([
            once(service, "exit"),
            new Promise((resolve) => setTimeout(resolve, 5000)),
          ]);
          if (service.exitCode == null) service.kill("SIGKILL");
        }
      }
      server.close();
      await api.disconnect();
      await db
        .query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
        .catch(() => {});
      await db.end();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
