import type { SubstrateEvent } from "@subql/types";
import { u8aToString } from "@polkadot/util";
import { NativeComment, NativeCommentRevision } from "../types";

type ParentCodec = { isSome: boolean; unwrap(): { toString(): string } };
type PageCodec = { toU8a(bare: boolean): Uint8Array };

export async function handleCommentEvent(event: SubstrateEvent): Promise<void> {
  const { method, data } = event.event;
  const blockNum = event.block.block.header.number.toNumber();
  const eventIndex = event.idx;
  const id = data[0]?.toString();
  if (!id || !/^[1-9]\d*$/.test(id)) throw new Error("Invalid comment event ID.");

  const current = await NativeComment.get(id);
  if (current && (current.updatedBlock > blockNum ||
      (current.updatedBlock === blockNum && current.updatedEvent >= eventIndex))) {
    return;
  }

  if (method === "Published") {
    const publishedAt = event.block.timestamp;
    if (current || !publishedAt) throw new Error("Invalid comment publication.");
    const page = u8aToString((data[2] as unknown as PageCodec).toU8a(true));
    const parent = data[3] as unknown as ParentCodec;
    const parentId = parent.isSome ? parent.unwrap().toString() : undefined;
    if (parentId) {
      const indexedParent = await NativeComment.get(parentId);
      if (!indexedParent || indexedParent.deleted || indexedParent.page !== page ||
          indexedParent.sequence >= BigInt(id)) {
        throw new Error("Comment parent is missing or invalid.");
      }
    }

    await saveRevision(id, 1n, data[4].toString(), blockNum, eventIndex);
    await NativeComment.create({
      id,
      sequence: BigInt(id),
      page,
      author: data[1].toString(),
      parentId,
      revision: 1n,
      deleted: false,
      publishedBlock: blockNum,
      publishedAt,
      updatedBlock: blockNum,
      updatedEvent: eventIndex,
    }).save();
    return;
  }

  if (!current || current.deleted) throw new Error("Expected an active indexed comment.");
  if (method === "Edited") {
    const revision = BigInt(data[1].toString());
    if (revision !== current.revision + 1n) throw new Error("Comment revision is out of order.");
    await saveRevision(id, revision, data[2].toString(), blockNum, eventIndex);
    current.revision = revision;
  } else if (method === "Deleted") {
    current.deleted = true;
  } else {
    throw new Error(`Unreviewed comment event ${method}.`);
  }
  current.updatedBlock = blockNum;
  current.updatedEvent = eventIndex;
  await current.save();
}

async function saveRevision(
  commentId: string,
  revision: bigint,
  bodyHash: string,
  blockNum: number,
  eventIndex: number,
): Promise<void> {
  if (!/^0x[0-9a-f]{64}$/.test(bodyHash)) throw new Error("Invalid comment body commitment.");
  await NativeCommentRevision.create({
    id: `${commentId}/${revision}`,
    commentId,
    revision,
    bodyHash,
    blockNum,
    eventIndex,
  }).save();
}
