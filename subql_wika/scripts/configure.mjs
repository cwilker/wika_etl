import { readFile, writeFile } from "node:fs/promises";
import { parse, stringify } from "yaml";
import { ApiPromise, WsProvider } from "@polkadot/api";

// Run before indexing a new chain. Never guess its genesis hash.
const endpoint = process.env.WIKA_NODE_URL ?? "ws://127.0.0.1:9944";
const indexerEndpoint = process.env.WIKA_INDEXER_URL ?? endpoint;
const startBlock = Number(process.env.WIKA_START_BLOCK ?? 1);
if (!Number.isSafeInteger(startBlock) || startBlock < 1) {
  throw new Error("WIKA_START_BLOCK must be a positive integer");
}
const provider = new WsProvider(endpoint, false);
const api = new ApiPromise({ provider });
const timeout = setTimeout(() => {
  console.error(`Could not connect to ${endpoint} within 30 seconds`);
  process.exit(1);
}, 30000);
try {
  await provider.connect();
  await api.isReadyOrError;
  if (!api.events.likes?.Liked || !api.events.owners?.UrlOwnerRegistered) {
    throw new Error("Endpoint does not expose the Wika 4.x events");
  }
  const project = parse(
    await readFile(new URL("../project.yaml", import.meta.url), "utf8")
  );
  project.network.endpoint = indexerEndpoint;
  project.network.chainId = api.genesisHash.toHex();
  project.dataSources[0].startBlock = startBlock;
  await writeFile(
    new URL("../project.local.yaml", import.meta.url),
    stringify(project)
  );
  console.log(
    `project.local.yaml: ${await api.rpc.system.chain()} (${api.genesisHash.toHex()}), from block ${startBlock}`
  );
} finally {
  clearTimeout(timeout);
  await api.disconnect();
}
