import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { TypeRegistry } from "@polkadot/types/create";
import { EventHandlers } from "../src/mappings/eventHandlers";
import { handlePurchaseEvent } from '../src/mappings/purchases';
import { handleCommentEvent } from "../src/mappings/comments";
import { PluginPostgres } from "../src/plugins/postgres";
import { PluginNeo4j } from "../src/plugins/neo4j";

const registry = new TypeRegistry();
const records = new Map<string, any>();
const saved: string[] = [];
const chainTime = new Date("2026-01-02T12:34:56.000Z");
let failWrites = false;
beforeEach(() => {
  records.clear();
  saved.length = 0;
  failWrites = false;
  process.env.DB_ENABLE = "1";
  process.env.NEO4J_ENABLE = "0";
  process.env.ES_ENABLE = "0";
  process.env.EMAIL_ALERT_ENABLE = "0";
  (globalThis as any).store = {
    async remove(entity: string, id: string) { records.delete(`${entity}/${id}`); },
    async get(entity: string, id: string) { return records.get(`${entity}/${id}`); },
    async set(entity: string, id: string, record: any) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (failWrites) throw new Error("database unavailable");
      records.set(`${entity}/${id}`, { ...record });
      saved.push(entity);
    },
    async getByFields(entity: string, filters: any[], { limit }: any) {
      return [...records.entries()]
        .filter(
          ([key, record]) =>
            key.startsWith(`${entity}/`) &&
            filters.every(([field, , value]) => record[field] === value)
        )
        .slice(0, limit)
        .map(([, value]) => ({ ...value }));
    },
  };
});

function event(section: string, method: string, idx = 7) {
  return {
    idx,
    // on_initialize events have no extrinsic; use actual SCALE codecs.
    block: { timestamp: chainTime, block: { header: { number: registry.createType("u32", 42) } } },
    event: {
      section,
      method,
      data: [
        registry.createType("Text", "alice"),
        registry.createType(
          "Vec<u8>",
          Array.from(Buffer.from("https://example.com/caf%C3%A9?q=1,234"))
        ),
        registry.createType("u32", section === "likes" ? 3 : 30),
      ],
    },
  } as any;
}

function handlers() {
  const graph: any[] = [];
  const neo4j = {
    isSyncEnabled: () => true,
    async handleLikeEvent(...args: any[]) {
      graph.push(["like", ...args]);
    },
    async handleUrlRegisteredEvent(...args: any[]) {
      graph.push(["owner", ...args]);
    },
  };
  const handler = new EventHandlers(new PluginPostgres(), neo4j as any);
  // No external network in regression tests; verify metadata writes separately.
  handler.updateMetadata = async () => {};
  return { handler, graph };
}

test("routes current named events and decodes URL bytes without human formatting", async () => {
  const { handler, graph } = handlers();
  await handler.handleEvent(event("likes", "Liked"));
  assert.deepEqual(records.get("LikeEvent/42/7"), {
    id: "42/7",
    url: "https://example.com/caf%C3%A9?q=1,234",
    user: "alice",
    numLikes: 3,
    blockNum: 42,
    chainTime,
  });
  assert.deepEqual(graph[0], [
    "like",
    "alice",
    "https://example.com/caf%C3%A9?q=1,234",
    3,
    "42/7",
  ]);
});

test("indexes likes and claims without invoking publisher metadata fetching", async () => {
  const { handler } = handlers();
  handler.updateMetadata = async () => { throw new Error('Publisher fetching must stay outside block indexing'); };
  await handler.handleEvent(event('likes', 'Liked'));
  await handler.handleEvent(event('owners', 'UrlOwnerRegistered'));
  assert(saved.includes('LikeEvent'));
  assert(saved.includes('UrlRegisteredEvent'));
  assert(!saved.includes('UrlMetadata'));
});

test("paid likes accumulate once per event with the original chain timestamp", async () => {
  const { handler } = handlers();
  await handler.handleEvent(event("likes", "Liked", 7));
  await handler.handleEvent(event("likes", "Liked", 8));
  await handler.handleEvent(event("likes", "Liked", 8));
  const id = "https://example.com/caf%C3%A9?q=1,234";
  assert.deepEqual(records.get(`DiscoveryPage/${id}`), {
    id, firstBlock: 42, firstLikedAt: chainTime, totalWikas: 6n,
  });
});

test("indexes initialization ownership events at their containing block, deactivating prior owners", async () => {
  const { handler, graph } = handlers();
  await handler.handleEvent(event("owners", "UrlOwnerRegistered", 8));
  await handler.handleEvent(event("owners", "UrlOwnerRegistered", 9));
  assert.equal(records.get("UrlRegisteredEvent/42/8").active, false);
  assert.equal(records.get("UrlRegisteredEvent/42/9").active, true);
  assert.equal(records.get("UrlRegisteredEvent/42/9").blockNum, 42);
  assert.equal(graph.length, 2);
});

test("deactivates ownership records across all generated API pages", async () => {
  const plugin = new PluginPostgres();
  for (let i = 0; i < 205; i++) {
    records.set(`UrlRegisteredEvent/${i}`, {
      id: String(i),
      url: "https://example.com/",
      owner: "bob",
      active: true,
      blockNum: i,
    });
  }
  await plugin.deactivatePreviousUrlRegisteredEvents("https://example.com/");
  assert.equal(
    [...records.values()].filter((record) => record.active).length,
    0
  );
});

test("unrelated runtime events cannot be mistaken for likes", async () => {
  const { handler, graph } = handlers();
  await handler.handleEvent(event("owners", "UrlCheckRequested"));
  await handler.handleEvent(event("balances", "Transfer"));
  assert.equal(records.size, 1);
  assert.equal(records.get("ClaimActivity/42/7").method, "UrlCheckRequested");
  assert.equal(graph.length, 0);
});

test("propagates storage errors so SubQuery retries the block", async () => {
  const { handler } = handlers();
  failWrites = true;
  await assert.rejects(
    handler.handleEvent(event("likes", "Liked")),
    /database unavailable/
  );
});

test("awaits metadata storage before completing a handler", async () => {
  // fetchMetadata uses node-fetch; serve the metadata locally.
  const { createServer } = await import("node:http");
  const server = createServer((_req, res) =>
    res.end("<title>Local page</title>")
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address() as any;
    const handler = new EventHandlers(new PluginPostgres(), {
      isSyncEnabled: () => false,
    } as any);
    await handler.updateMetadata(`http://127.0.0.1:${address.port}/`);
    assert.deepEqual(saved, ["UrlMetadata"]);
    assert.equal([...records.values()][0].title, "Local page");
  } finally {
    server.close();
  }
});

test("graph connection is released if a projection fails", async () => {
  const graph = new PluginNeo4j();
  let closed = false;
  (graph as any).driver = {
    session: () => ({
      run: async () => {
        throw new Error("projection failed");
      },
      close: async () => {
        closed = true;
      },
    }),
  };
  await assert.rejects(graph.runQuey("RETURN 1", {}), /projection failed/);
  assert.equal(closed, true);
});

test("block progress is persisted before the block handler returns", async () => {
  const { handleBlock } = await import("../src/mappings/mappingHandlers");
  await handleBlock({
    timestamp: chainTime,
    block: {
      header: {
        hash: { toString: () => "0xblock" },
        number: { toNumber: () => 42 },
      },
    },
  } as any);
  assert.deepEqual(saved, ["BlockInfo"]);
  assert.equal(records.get("BlockInfo/0xblock").blockNum, 42);
  assert.equal(records.get("BlockInfo/0xblock").chainTime, chainTime);
});

import { indexFinancialEvent, periodKey } from "../src/mappings/financial";
const page = "https://example.com/finance?q=1,234";
function financial(method: string, values: any[], idx: number) {
  return { idx, block: { block: { header: { number: registry.createType("u32", 50) } } }, event: { section: "owners", method, data: values } } as any;
}
const bytes = (v: string) => registry.createType("Vec<u8>", Array.from(Buffer.from(v)));
const n = (v: bigint | number) => registry.createType("u128", v);
const t = (v: string) => registry.createType("Text", v);
const option = (v: number | null) => registry.createType("Option<u64>", v);

test("financial replay preserves exact escrow, first backlog, period boundaries and historical withdrawals", async () => {
  const huge = 900719925474099312345n;
  let idx = 0;
  const emit = (method: string, values: any[]) => indexFinancialEvent(financial(method, [bytes(page), ...values], idx++));
  await emit("AuthorRewardAccrued", [option(null), n(huge)]);
  await emit("OwnershipPeriodActivated", [n(1), t("alice"), n(1000), n(huge), t("0xdigest")]);
  await emit("AuthorRewardAccrued", [option(1), n(11)]);
  await emit("OwnershipPeriodClosed", [n(1), n(2000)]);
  await emit("OwnershipPeriodActivated", [n(2), t("bob"), n(2000), n(0), t("0xdigest2")]);
  await emit("AuthorRewardAccrued", [option(2), n(13)]);
  const withdrawal = financial("AuthorRewardsWithdrawn", [bytes(page), n(1), t("alice"), n(17)], idx++);
  await indexFinancialEvent(withdrawal);
  await indexFinancialEvent(withdrawal); // a replayed event cannot double debit
  const first = records.get(`OwnershipPeriod/${periodKey(page, 1n)}`);
  const second = records.get(`OwnershipPeriod/${periodKey(page, 2n)}`);
  assert.equal(first.balance, huge + 11n - 17n);
  assert.equal(first.active, false);
  assert.equal(first.endedBlock, 50);
  assert.equal(first.endedEvent, 3);
  assert.equal(second.startedEvent, 4);
  assert.equal(second.balance, 13n);
  const totals = records.get(`PageFinance/${page}`);
  assert.equal(totals.unclaimed, 0n);
  assert.equal(totals.accrued - totals.withdrawn, first.balance + second.balance);
});

test("replay fails closed if started without the original period or funded backlog", async () => {
  await assert.rejects(indexFinancialEvent(financial("AuthorRewardAccrued", [bytes(page), option(1), n(10)], 0)), /replay from block 1/);
  await assert.rejects(indexFinancialEvent(financial("OwnershipPeriodActivated", [bytes(page), n(1), t("alice"), n(1000), n(42), t("digest")], 1)), /backlog mismatch/);
});

test("tracks replacement approval, objection, settlement and verification outcomes", async () => {
  registry.register({ CheckPurpose: { _enum: { Initial: "Null", ReplacementInitial: "Null", ReplacementFinal: "H256", Refresh: "u64" } } });
  const purpose = registry.createType("CheckPurpose", { Refresh: 1 });
  const key = "0x" + "ab".repeat(32);
  const emit = (method: string, data: any[], index: number) => indexFinancialEvent(financial(method, [bytes(page), ...data], index));
  await emit("OwnershipPeriodActivated", [n(1), t("alice"), n(1000), n(0), t("digest")], 0);
  await emit("ClaimVerificationRequested", [purpose, t("alice"), n(9999), t("digest")], 1);
  assert.equal(records.get(`OwnershipPeriod/${periodKey(page, 1n)}`).verifiedAt, undefined);
  // Real nullable SQL columns can hydrate as null instead of undefined.
  records.get(`ClaimVerification/50/1`).finishedBlock = null;
  await emit("ClaimVerificationFinished", [purpose, t("Approved"), n(2000)], 2);
  assert.equal(records.get(`ClaimVerification/50/1`).outcome, "Approved");
  assert.equal(records.get(`OwnershipPeriod/${periodKey(page, 1n)}`).verifiedAt, 2000n);
  await emit("ReplacementOpened", [registry.createType("H256", key), n(1), t("bob"), n(5000), n(6000), n(100)], 3);
  await emit("ReplacementApproved", [registry.createType("H256", key), t("alice")], 4);
  await emit("ReplacementObjected", [registry.createType("H256", key), t("alice")], 5);
  assert.equal(records.get(`PageReplacement/${key}`).ownerApproved, true);
  assert.equal(records.get(`PageReplacement/${key}`).objected, true);
  assert.equal(records.get(`OwnershipPeriod/${periodKey(page, 1n)}`).verifiedAt, undefined);
  await emit("BondSettled", [t("bob"), n(100), registry.createType("bool", false)], 6);
  await emit("ReplacementClosed", [registry.createType("H256", key), registry.createType("bool", false)], 7);
  assert.equal(records.get(`PageReplacement/${key}`).active, false);
  assert.equal(records.get(`BondSettlement/50/6`).forfeited, false);
});

test("unreviewed owners events stop indexing rather than silently corrupting finances", async () => {
  await assert.rejects(indexFinancialEvent(financial("NewFinancialMutation", [bytes(page), n(100)], 0)), /Unreviewed owners event/);
});

test('indexes host generation lifecycle and exact referral receipts idempotently', async()=>{
  const { indexReferralEvent } = await import('../src/mappings/referrals');
  const source='https://host.example/give',target='https://target.example/';
  const b=(v:string)=>registry.createType('Vec<u8>',Array.from(Buffer.from(v)));
  const n=(v:string|number)=>registry.createType('u64',v);
  const h=(value:string)=>registry.createType('H256','0x'+value.repeat(64));
  const make=(method:string,data:any[],idx:number)=>({idx,extrinsic:{idx:2},block:{timestamp:chainTime,block:{header:{number:n(42),hash:h('1')}}},event:{section:'likes',method,data}} as any);
  const auth=make('HostAuthorized',[b(source),n(1),registry.createType('Text','owner'),h('2'),n(17)],1);
  await indexReferralEvent(auth);await indexReferralEvent(auth);
  assert.equal(records.get('HostAuthorization/17').active,true);
  const paid=make('ReferralPaid',[n(1),registry.createType('Text','payer'),b(target),b(source),n(1),n(17),h('3'),registry.createType('Text','recipient'),registry.createType('u128','340282366920938463463374607431768211'),n(1),n(1),h('4')],2);
  await indexReferralEvent(paid);await indexReferralEvent(paid);
  assert.equal(records.get('ReferralPayment/42/2').amount,340282366920938463463374607431768211n);
  assert.equal(records.get('ReferralPayment/42/2').extrinsicIndex,2);
  assert.equal(saved.filter(s=>s==='ReferralPayment').length,1);
  await indexReferralEvent(make('HostAuthorized',[b(source),n(1),registry.createType('Text','owner'),h('2'),n(18)],3));
  assert.equal(records.get('HostAuthorization/17').active,false);
  assert.equal(records.get('HostAuthorization/18').active,true);
  await indexReferralEvent(make('OwnershipPeriodClosed',[b(source),n(1)],4));
  assert.equal(records.get('HostAuthorization/18').active,false);
});

test('policy and actual economic receipts replay idempotently with exact money and distinct claim outcomes',async()=>{
 const {indexEconomicEvent}=await import('../src/mappings/economics');
 registry.register({TestPolicy:{ruleset:'u32',revision:'u64',model:'u8',ownerBps:'u16',supporterBps:'u16',referralBps:'u16',protocolBps:'u16',rounds:'u8',treasury:'Text',configurator:'Option<Text>',ownerPeriod:'Option<u64>'},TestDistribution:{version:'u16',policyHash:'H256',revision:'u64',model:'u8',gross:'u128',debit:'u128',retained:'u128',legacyDust:'u128',ownerCredit:'u128',supporterBudget:'u128',supporterPaid:'u128',supporterFallback:'u128',referralRecipient:'Text',referralCredit:'u128',referralToTarget:'bool',protocolRecipient:'Text',protocolCredit:'u128'}});
 const hash=registry.createType('H256','0x'+'ab'.repeat(32)),big=100000000000000000000n;
 const make=(method:string,data:any[],idx:number)=>({idx,extrinsic:{idx:3},block:{timestamp:chainTime,block:{header:{number:n(51),hash}}},event:{section:'likes',method,data}} as any);
 const p=registry.createType('TestPolicy',{ruleset:1,revision:2,model:1,ownerBps:2500,supporterBps:6000,referralBps:1400,protocolBps:100,rounds:4,treasury:'treasury',configurator:'owner',ownerPeriod:1});
 await indexEconomicEvent(make('PolicyConfigured',[bytes(page),hash,p],1));
 await indexEconomicEvent(make('PolicyLocked',[bytes(page),hash,n(2)],2));
 assert.equal(records.get(`PagePayoutPolicy/${page}`).locked,true);
 const receipt={version:2,policyHash:hash.toHex(),revision:2,model:1,gross:big.toString(),debit:big.toString(),retained:0,legacyDust:0,ownerCredit:(big*25n/100n).toString(),supporterBudget:(big*60n/100n).toString(),supporterPaid:(big*60n/100n).toString(),supporterFallback:0,referralRecipient:'host',referralCredit:(big*14n/100n).toString(),referralToTarget:false,protocolRecipient:'treasury',protocolCredit:(big/100n).toString()};
 const e=make('PaymentDistribution',[t('payer'),bytes(page),hash,registry.createType('TestDistribution',receipt)],3);
 await indexEconomicEvent(e);await indexEconomicEvent(e);
 assert.equal(records.get('EconomicPayment/51/3').gross,big);assert.equal(saved.filter(s=>s==='EconomicPayment').length,1);assert.equal(records.get('EconomicPayment/51/3').extrinsicIndex,3);
 await indexEconomicEvent(make('ClaimPolicyOutcome',[bytes(page),n(17),t('owner'),registry.createType('bool',false)],4));
 assert.equal(records.get('PolicyActivity/51/4').applied,false);assert.equal(records.get('PolicyActivity/51/4').attempt,17n);
 const invalid=make('PaymentDistribution',[t('payer'),bytes(page),hash,registry.createType('TestDistribution',{...receipt,protocolCredit:0})],5);
 await assert.rejects(indexEconomicEvent(invalid),/conserve funds/);
});

test("indexes each finalized personal referral payment once, including repeated share links", async () => {
  const { handler } = handlers();
  const digest = "0x" + "11".repeat(32);
  const blockHash = "0x" + "22".repeat(32);
  for (const [idx, payer] of [[21, "reader one"], [22, "reader two"]] as const) {
    const paid = event("likes", "PersonalReferralPaid", idx);
    paid.block.block.header.hash = registry.createType("H256", blockHash);
    paid.event.data = [
      registry.createType("Text", payer),
      registry.createType("Bytes", "0x" + Buffer.from("https://example.org/recommendation").toString("hex")),
      registry.createType("Text", "sharer"),
      registry.createType("u128", "90000000000"),
      registry.createType("H256", digest),
    ];
    await handler.handleEvent(paid);
    await handler.handleEvent(paid);
    assert.deepEqual(records.get(`PersonalReferralPayment/42/${idx}`), {
      id: `42/${idx}`, payer, target: "https://example.org/recommendation",
      sharer: "sharer", amount: 90000000000n, shareDigest: digest,
      blockNum: 42, eventIndex: idx, extrinsicIndex: -1, blockHash,
    });
  }
  assert.equal(saved.filter(entity => entity === "PersonalReferralPayment").length, 2);
});

test("indexes comment revisions and tombstones without losing deep replies or exact IDs", async () => {
  const root = 9_007_199_254_740_993n;
  const reply = root + 1n;
  const bodyHash = "0x" + "12".repeat(32);
  const editedHash = "0x" + "34".repeat(32);
  const page = "https://example.com/caf%C3%A9";
  const hash = (value: string) => registry.createType("H256", value);
  const id = (value: bigint) => registry.createType("u64", value.toString());
  const publish = (sequence: bigint, parent: bigint | null, idx: number) => {
    const log = event("comments", "Published", idx);
    log.event.data = [
      id(sequence),
      registry.createType("AccountId32", "0x" + "ab".repeat(32)),
      registry.createType("Vec<u8>", Array.from(Buffer.from(page))),
      registry.createType("Option<u64>", parent === null ? null : id(parent)),
      hash(bodyHash),
    ];
    return log;
  };
  const original = publish(root, null, 0);
  const child = publish(reply, root, 1);
  const edit = event("comments", "Edited", 2);
  edit.event.data = [id(root), registry.createType("u32", 2), hash(editedHash)];
  const deletion = event("comments", "Deleted", 3);
  deletion.event.data = [id(root)];

  for (const log of [original, child, edit, deletion]) await handleCommentEvent(log);
  const writes = saved.length;
  for (const log of [original, child, edit, deletion]) await handleCommentEvent(log);
  assert.equal(saved.length, writes);
  assert.equal(records.get(`NativeComment/${root}`).sequence, root);
  assert.equal(records.get(`NativeComment/${root}`).page, page);
  assert.equal(records.get(`NativeComment/${root}`).publishedAt, chainTime);
  assert.equal(records.get(`NativeComment/${root}`).deleted, true);
  assert.equal(records.get(`NativeComment/${root}`).revision, 2n);
  assert.equal(records.get(`NativeCommentRevision/${root}/1`).bodyHash, bodyHash);
  assert.equal(records.get(`NativeCommentRevision/${root}/2`).bodyHash, editedHash);
  assert.equal(records.get(`NativeComment/${reply}`).parentId, root.toString());
  assert.equal(records.get(`NativeComment/${reply}`).deleted, false);
  await assert.rejects(handleCommentEvent(publish(root + 2n, root, 4)), /invalid/);
  await handleCommentEvent(publish(root + 2n, reply, 5));
  assert.equal(records.get(`NativeComment/${root + 2n}`).parentId, reply.toString());
});

test("records supporter retirement as policy activity so replay can continue", async () => {
  const { handler } = handlers();
  const retired = event("likes", "SupporterRewardsRetired", 11);
  retired.event.data = [registry.createType("u32", 42)];
  await handler.handleEvent(retired);
  await handler.handleEvent(retired);
  const record = records.get("PolicyActivity/42/11");
  assert.equal(record.method, "SupporterRewardsRetired");
  assert.deepEqual(JSON.parse(record.payload), [42]);
  assert.deepEqual(saved, ["PolicyActivity"]);
});

test('indexes page tags by period, rejects noncanonical events and clears transferred declarations', async () => {
  const { indexPageTags, resetPageTags } = await import('../src/mappings/page-tags');
  const { handler } = handlers();
  const page = 'https://example.com/tags';
  records.set(`OwnershipPeriod/${page}::1`, { id: `${page}::1`, owner: 'alice', active: true, period: 1n });
  const e = event('owners', 'PageTagsUpdated', 8);
  e.event.data = [registry.createType('Bytes', page), registry.createType('Text', 'alice'), registry.createType('u64', 1), registry.createType('u64', 1), registry.createType('Vec<u8>', [1,3]), registry.createType('u8', 2)];
  await handler.handleEvent(e);
  assert.deepEqual(records.get(`PageTag/${page}`).topics, [1,3]);
  assert.equal(records.get(`PageTopic/${page}::1`).period, 1n);
  await indexPageTags(e); // replay does not increment or duplicate revision
  assert.equal(records.get(`PageTag/${page}`).revision, 1n);
  e.idx = 9;
  e.event.data[3] = registry.createType('u64', 2);
  e.event.data[4] = registry.createType('Vec<u8>', [3,1]);
  await assert.rejects(indexPageTags(e), /Invalid page tag event/);
  await resetPageTags(page);
  assert.equal(records.get(`PageTag/${page}`), undefined);
  assert.equal(records.get(`PageTopic/${page}::1`), undefined);
  assert(records.has('PageTagUpdate/42/8'));
});

test('dedicated purchase receipts index once without creating a like or page',async()=>{
 const e=event('purchases','Purchased');
 e.block.block.header.hash=registry.createType('H256','0x'+'05'.repeat(32));
 e.event.data=[registry.createType('u8',1),registry.createType('AccountId','0x'+'02'.repeat(32)),registry.createType('AccountId','0x'+'03'.repeat(32)),registry.createType('H256','0x'+'04'.repeat(32)),registry.createType('u128','1000000000000'),registry.createType('H256','0x'+'06'.repeat(32)),registry.createType('u32',100)];
 await handlePurchaseEvent(e);await handlePurchaseEvent(e);
 assert.equal(saved.filter(x=>x==='PurchaseReceipt').length,1);
 assert.equal(records.get('PurchaseReceipt/42/7').amount,1000000000000n);
 assert(!saved.includes('DiscoveryPage'));assert(!saved.includes('LikeEvent'));
});

test('runtime 411 billing events cannot stall the one-off purchase indexer',async()=>{
 for(const method of ['MandateAuthorized','MandateCancelled','SubscriptionPaid'])await handlePurchaseEvent(event('purchases',method));
 assert.equal(saved.length,0);
 await assert.rejects(handlePurchaseEvent(event('purchases','UnexpectedFutureEvent')),/Unsupported purchase event/);
});
