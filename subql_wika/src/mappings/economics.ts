import type { SubstrateEvent } from "@subql/types";
import { u8aToString } from "@polkadot/util";
import {
  PagePayoutPolicy,
  PolicyActivity,
  EconomicPayment,
  PersonalReferralPayment,
  SupporterPayment,
} from "../types";
export const ECONOMIC_EVENTS = new Set([
  "EconomicsScheduled",
  "EconomicsActivated",
  "DefaultPublished",
  "PolicyConfigured",
  "PolicyLocked",
  "SupporterPaid",
  "SupporterRewardsRetired",
  "PaymentDistribution",
  "PersonalReferralPaid",
  "ClaimPolicyRequested",
  "ClaimPolicyOutcome",
]);
const page = (v: any) => u8aToString(v.toU8a(true));
const exact = (v: any) => BigInt(v.toString());
/** Only finalized event values enter earnings history. No current percentage lookups. */
export async function indexEconomicEvent(e: SubstrateEvent) {
  const method = e.event.method,
    d = e.event.data as any,
    block = e.block.block.header.number.toNumber(),
    id = `${block}/${e.idx}`;
  if (!ECONOMIC_EVENTS.has(method))
    throw new Error("Unreviewed economics event " + method);
  if (await PolicyActivity.get(id)) return;
  const phase = (e.event as any).phase,
    extrinsicIndex = phase?.isApplyExtrinsic
      ? phase.asApplyExtrinsic.toNumber()
      : (e as any).extrinsic?.idx ?? -1;
  const fields = { id, blockNum: block, eventIndex: e.idx, extrinsicIndex };
  if (method === "PersonalReferralPaid") {
    if (await PersonalReferralPayment.get(id)) return;
    await PersonalReferralPayment.create({
      ...fields,
      payer: d[0].toString(),
      target: page(d[1]),
      sharer: d[2].toString(),
      amount: exact(d[3]),
      shareDigest: d[4].toHex(),
      blockHash: e.block.block.header.hash.toHex(),
    }).save();
    return;
  }
  const target =
    /^(PolicyConfigured|PolicyLocked|SupporterPaid|ClaimPolicy)/.test(method)
      ? page(d[0])
      : method === "PaymentDistribution"
      ? page(d[1])
      : undefined;
  if (method === "PolicyConfigured") {
    const p = d[2].toJSON();
    await PagePayoutPolicy.create({
      id: target!,
      policyHash: d[1].toString(),
      revision: BigInt(p.revision),
      model: Number(p.model),
      ownerBps: Number(p.ownerBps),
      supporterBps: Number(p.supporterBps),
      referralBps: Number(p.referralBps),
      protocolBps: Number(p.protocolBps),
      treasury: String(p.treasury),
      payload: JSON.stringify(p),
      locked: false,
      updatedBlock: block,
    }).save();
  } else if (method === "PolicyLocked") {
    const p = await PagePayoutPolicy.get(target!);
    if (p) {
      if (p.policyHash !== d[1].toString())
        throw new Error("Locked policy hash mismatch");
      p.locked = true;
      p.updatedBlock = block;
      await p.save();
    } else
      throw new Error("Missing policy configuration; replay from activation.");
  } else if (method === "SupporterPaid") {
    await SupporterPayment.create({
      ...fields,
      target: target!,
      payer: d[1].toString(),
      recipient: d[2].toString(),
      amount: exact(d[3]),
    }).save();
  } else if (method === "PaymentDistribution") {
    const r = d[3].toJSON();
    if (Number(r.version) !== 2)
      throw new Error("Unsupported economic receipt version");
    const amounts: Record<string, bigint> = {};
    for (const k of [
      "gross",
      "debit",
      "retained",
      "legacyDust",
      "ownerCredit",
      "supporterBudget",
      "supporterPaid",
      "supporterFallback",
      "referralCredit",
      "protocolCredit",
    ])
      amounts[k] = BigInt(r[k]);
    if (
      amounts.gross !== amounts.debit + amounts.retained + amounts.legacyDust ||
      amounts.debit !==
        amounts.ownerCredit +
          amounts.supporterPaid +
          amounts.supporterFallback +
          amounts.referralCredit +
          amounts.protocolCredit
    )
      throw new Error("Economic receipt does not conserve funds");
    if (!e.block.timestamp)
      throw new Error("Economic receipt requires chain time");
    await EconomicPayment.create({
      ...fields,
      ...amounts,
      payer: d[0].toString(),
      target: target!,
      policyHash: r.policyHash,
      revision: BigInt(r.revision),
      model: Number(r.model),
      termsHash: d[2].toString(),
      referralRecipient: r.referralRecipient,
      referralToTarget: r.referralToTarget,
      protocolRecipient: r.protocolRecipient,
      blockHash: e.block.block.header.hash.toHex(),
      chainTime: e.block.timestamp,
    } as any).save();
  }
  const policyOutcome = method === "ClaimPolicyOutcome",
    claim = policyOutcome || method === "ClaimPolicyRequested";
  await PolicyActivity.create({
    ...fields,
    target,
    method,
    attempt: claim ? exact(d[1]) : undefined,
    account: claim ? d[2].toString() : undefined,
    applied: policyOutcome ? d[3].toString() === "true" : undefined,
    reason: policyOutcome ? d[4]?.toString() : undefined,
    payload: JSON.stringify(
      d.toJSON?.() ?? Array.from(d, (v: any) => v.toJSON?.() ?? v.toString())
    ),
  }).save();
}
