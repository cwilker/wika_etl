import type { SubstrateEvent } from "@subql/types";
import { PurchaseReceipt } from "../types";
export async function handlePurchaseEvent(
  event: SubstrateEvent
): Promise<void> {
  // This legacy receipt model covers one-off purchases. Recurring receipts are
  // independently reconciled by merchant billing; never stop the feed indexer.
  if (["MandateAuthorized", "MandateCancelled", "SubscriptionPaid"].includes(event.event.method)) return;
  if (event.event.method !== "Purchased")
    throw Error("Unsupported purchase event");
  const d = event.event.data,
    blockNum = event.block.block.header.number.toNumber(),
    id = `${blockNum}/${event.idx}`;
  if (d[0].toString() !== "1" || !event.block.timestamp)
    throw Error("Invalid purchase version or timestamp");
  if (await PurchaseReceipt.get(id)) return;
  await PurchaseReceipt.create({
    id,
    orderRef: d[3].toString(),
    payer: d[1].toString(),
    merchant: d[2].toString(),
    amount: BigInt(d[4].toString()),
    termsHash: d[5].toString(),
    expiresAt: Number(d[6].toString()),
    blockNum,
    blockHash: event.block.block.header.hash.toHex(),
    eventIndex: event.idx,
    chainTime: event.block.timestamp,
  }).save();
}
