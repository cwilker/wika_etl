import type { SubstrateEvent } from "@subql/types";
import { u8aToString } from "@polkadot/util";
import {
  PageFinance,
  OwnershipPeriod,
  ClaimActivity,
  PageReplacement,
  ClaimVerification,
  BondSettlement,
} from "../types";

const REVIEWED_EVENTS = new Set([
  "UrlOwnerRegistered",
  "ReplacementOpened",
  "ReplacementClosed",
  "ReplacementApproved",
  "ReplacementObjected",
  "BondSettled",
  "OwnershipPeriodClosed",
  "AuthorRewardAccrued",
  "OwnershipPeriodActivated",
  "ClaimVerificationRequested",
  "ClaimTransitionFailed",
  "ClaimVerificationFinished",
  "AuthorRewardsWithdrawn",
  "VerifierAdded",
  "VerifierEnabled",
  "VerifierDisabled",
  "VerificationFinished",
  "UrlCheckRequested",
  "UrlCheckCommitted",
  "UrlCheckRevealed",
]);
export const periodKey = (url: string, id: bigint) => `${url}::${id}`;
const text = (v: any): string => v.toString();
const exact = (v: any): bigint => BigInt(v.toString());
const enumName = (v: any): string => v.type ?? v.toString();
const periodArg = (v: any): bigint | undefined =>
  v.type === "Refresh" ? exact(v.value) : undefined;
async function requiredPeriod(url: string, id: bigint) {
  const record = await OwnershipPeriod.get(periodKey(url, id));
  if (!record)
    throw new Error(
      `Missing ownership period ${url}/${id}; financial indexing requires replay from block 1`
    );
  return record;
}

/** Only event payloads drive this projection. No latest-state RPC reads or floating point money. */
export async function indexFinancialEvent(
  event: SubstrateEvent
): Promise<void> {
  const method = event.event.method;
  if (!REVIEWED_EVENTS.has(method))
    throw new Error(
      `Unreviewed owners event ${method}; update the financial projection and node contract`
    );
  const data = event.event.data as any;
  const block = event.block.block.header.number.toNumber();
  const index = event.idx;
  const id = `${block}/${index}`;
  if (await ClaimActivity.get(id)) return;
  const names =
    (event.event as any).meta?.fields?.map((f: any) =>
      f.name.unwrapOr("").toString()
    ) ?? [];
  // UrlOwnerRegistered and old verifier events put account before URL; current financial events put URL first.
  const urlIndex = names.length
    ? names.indexOf("url")
    : method === "UrlOwnerRegistered"
    ? 1
    : /^(AuthorRewardAccrued|OwnershipPeriodActivated|OwnershipPeriodClosed|AuthorRewardsWithdrawn|Replacement|ClaimVerification|ClaimTransition|BondSettled|VerificationFinished)/.test(
        method
      )
    ? 0
    : -1;
  const url =
    urlIndex >= 0 ? u8aToString(data[urlIndex].toU8a(true)) : undefined;
  const activity = ClaimActivity.create({
    id,
    method,
    url,
    blockNum: block,
    eventIndex: index,
    payload: JSON.stringify(
      data.toJSON?.() ??
        Array.from(data, (v: any) => v.toJSON?.() ?? v.toString())
    ),
  });
  if (!url) {
    await activity.save();
    return;
  }
  const page =
    (await PageFinance.get(url)) ??
    PageFinance.create({
      id: url,
      unclaimed: 0n,
      accrued: 0n,
      withdrawn: 0n,
      verificationPending: false,
      updatedBlock: block,
      updatedEvent: index,
    });
  switch (method) {
    case "AuthorRewardAccrued": {
      const amount = exact(data[2]);
      page.accrued += amount;
      if (data[1].isNone) page.unclaimed += amount;
      else {
        const p = await requiredPeriod(url, exact(data[1].unwrap()));
        if (!p.active) throw new Error("Accrual to closed ownership period");
        p.balance += amount;
        p.accrued += amount;
        await p.save();
      }
      break;
    }
    case "OwnershipPeriodActivated": {
      const period = exact(data[1]),
        backlog = exact(data[4]);
      if (page.unclaimed !== backlog)
        throw new Error(
          "Unclaimed backlog mismatch; replay from block 1 required"
        );
      const p = OwnershipPeriod.create({
        id: periodKey(url, period),
        url,
        period,
        owner: text(data[2]),
        active: true,
        balance: backlog,
        accrued: backlog,
        withdrawn: 0n,
        startedAt: exact(data[3]),
        startedBlock: block,
        startedEvent: index,
        proofDigest: text(data[5]),
        verifiedAt: exact(data[3]),
      });
      await p.save();
      page.currentPeriod = period;
      page.unclaimed = 0n;
      break;
    }
    case "OwnershipPeriodClosed": {
      const p = await requiredPeriod(url, exact(data[1]));
      p.active = false;
      p.endedAt = exact(data[2]);
      p.endedBlock = block;
      p.endedEvent = index;
      p.verifiedAt = undefined;
      await p.save();
      break;
    }
    case "AuthorRewardsWithdrawn": {
      const p = await requiredPeriod(url, exact(data[1])),
        amount = exact(data[3]);
      if (p.owner !== text(data[2]) || amount > p.balance)
        throw new Error("Invalid indexed author withdrawal");
      p.balance -= amount;
      p.withdrawn += amount;
      page.withdrawn += amount;
      await p.save();
      break;
    }
    case "ReplacementOpened": {
      const key = text(data[1]);
      const p = await requiredPeriod(url, exact(data[2]));
      p.verifiedAt = undefined;
      await p.save();
      await PageReplacement.create({
        id: key,
        url,
        previousPeriod: exact(data[2]),
        candidate: text(data[3]),
        earliestActivation: exact(data[4]),
        deadline: exact(data[5]),
        bond: exact(data[6]),
        active: true,
        activated: false,
        ownerApproved: false,
        candidateApproved: false,
        objected: false,
        openedBlock: block,
      }).save();
      page.pendingReplacement = key;
      break;
    }
    case "ReplacementApproved":
    case "ReplacementObjected":
    case "ReplacementClosed": {
      const r = await PageReplacement.get(text(data[1]));
      if (!r) throw new Error("Missing indexed replacement");
      if (method === "ReplacementClosed") {
        r.active = false;
        r.activated = data[2].isTrue ?? text(data[2]) === "true";
        r.closedBlock = block;
        page.pendingReplacement = undefined;
      } else if (method === "ReplacementObjected") r.objected = true;
      else {
        const p = await requiredPeriod(url, r.previousPeriod);
        if (text(data[2]) === p.owner) r.ownerApproved = true;
        if (text(data[2]) === r.candidate) r.candidateApproved = true;
      }
      await r.save();
      break;
    }
    case "ClaimVerificationRequested": {
      await ClaimVerification.create({
        id,
        url,
        purpose: JSON.stringify(data[1].toJSON()),
        account: text(data[2]),
        expiresAt: exact(data[3]),
        proofDigest: text(data[4]),
        requestedBlock: block,
      }).save();
      // Constant-time pointer, avoiding scans across all requests/pages.
      page.verificationId = id;
      page.verificationPending = true;
      const refresh = periodArg(data[1]);
      if (refresh !== undefined) {
        const p = await requiredPeriod(url, refresh);
        p.verifiedAt = undefined;
        await p.save();
      }
      break;
    }
    case "ClaimVerificationFinished": {
      if (!page.verificationId)
        throw new Error("Missing indexed verification request");
      const v = await ClaimVerification.get(page.verificationId);
      if (!v || v.finishedBlock !== undefined)
        throw new Error("Verification request already finished or missing");
      v.outcome = enumName(data[2]);
      v.checkedAt = exact(data[3]);
      v.finishedBlock = block;
      await v.save();
      page.verificationPending = false;
      page.lastOutcome = v.outcome;
      const refresh = periodArg(data[1]);
      if (refresh !== undefined && v.outcome === "Approved") {
        const p = await requiredPeriod(url, refresh);
        p.verifiedAt = v.checkedAt;
        await p.save();
      }
      break;
    }
    case "BondSettled":
      await BondSettlement.create({
        id,
        url,
        account: text(data[1]),
        amount: exact(data[2]),
        forfeited: data[3].isTrue ?? text(data[3]) === "true",
        blockNum: block,
      }).save();
      break;
  }
  page.updatedBlock = block;
  page.updatedEvent = index;
  await page.save();
  // Same transaction as the projection in SubQuery: failures roll back the containing block.
  await activity.save();
}
