import { SubstrateEvent, SubstrateBlock } from "@subql/types";
import { EventHandlers } from "./eventHandlers";

const eventHandlers = new EventHandlers();

// Await all writes and let errors reach SubQuery: failed blocks must be retried,
// rather than marked complete with missing records.
export async function handleBlock(block: SubstrateBlock): Promise<void> {
  try {
    const postgres = eventHandlers.getPluginPostgres();
    if (postgres.isSyncEnabled()) {
      await postgres.newBlockInfo(
        block.block.header.hash.toString(),
        block.block.header.number.toNumber(),
        block.timestamp
      );
    }
  } catch (error) {
    await eventHandlers.logError(error);
    throw error;
  }
}

export async function handleEvent(event: SubstrateEvent): Promise<void> {
  try {
    await eventHandlers.handleEvent(event);
  } catch (error) {
    await eventHandlers.logError(error);
    throw error;
  }
}
