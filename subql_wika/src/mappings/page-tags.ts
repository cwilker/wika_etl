import type { SubstrateEvent } from '@subql/types';
import { u8aToString } from '@polkadot/util';
import { PageTag, PageTopic, PageTagUpdate, OwnershipPeriod } from '../types';
import { periodKey } from './financial';

export async function resetPageTags(page: string) {
  await PageTag.remove(page);
  for (let topic = 1; topic <= 6; topic++) await PageTopic.remove(`${page}::${topic}`);
}

export async function indexPageTags(event: SubstrateEvent) {
  const d = event.event.data;
  const page = u8aToString(d[0].toU8a(true));
  const owner = d[1].toString();
  const period = BigInt(d[2].toString());
  const revision = BigInt(d[3].toString());
  const topics = Array.from(d[4].toU8a(true));
  const contentLabel = Number(d[5].toString());
  const blockNum = event.block.block.header.number.toNumber();
  const id = `${blockNum}/${event.idx}`;
  if (await PageTagUpdate.get(id)) return;
  const active = await OwnershipPeriod.get(periodKey(page, period));
  const previous = await PageTag.get(page);
  if (!active?.active || active.owner !== owner || revision !== (previous?.period === period ? previous.revision : 0n) + 1n ||
      topics.length > 3 || topics.some((id, i) => !Number.isInteger(id) || id < 1 || id > 6 || (i > 0 && topics[i - 1] >= id)) ||
      !Number.isInteger(contentLabel) || contentLabel < 0 || contentLabel > 2) throw new Error('Invalid page tag event; replay from block 1 required.');
  await resetPageTags(page);
  await PageTag.create({ id: page, owner, period, revision, topics, contentLabel, updatedBlock: blockNum }).save();
  for (const topic of topics) await PageTopic.create({ id: `${page}::${topic}`, page, period, topic }).save();
  await PageTagUpdate.create({ id, page, owner, period, revision, topics, contentLabel, blockNum }).save();
}
