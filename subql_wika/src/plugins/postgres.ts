import {
  BlockInfo,
  DiscoveryPage,
  LikeEvent,
  UrlRegisteredEvent,
  UrlMetadata,
} from "../types";

/**
 * Glue code to convert parameters into Subquery generated types,
 * then save to the database.
 * @remarks
 * The BlockInfo, LikeEvent, UrlRegisteredEvent, UrlMetadata rely on subquery framework
 * global service `store` so this plugin is only usable inside the subquery sandbox.
 */
export class PluginPostgres {
  private isEnabled: number;

  /**
   * Constructor relies on env var `DB_ENABLE`
   */
  constructor() {
    this.isEnabled = parseInt(process.env.DB_ENABLE ?? "1");
  }

  /**
   * Returns the state of the plugin configured by env variable `DB_ENABLE`
   * @returns true/false
   */
  isSyncEnabled(): boolean {
    return this.isEnabled == 1;
  }

  /**
   * Saves and returns a new BlockInfo instance.
   * @param blockId - Block hash as string
   * @param blockNum - Block height as number
   * @returns The BlockInfo instance
   */
  async newBlockInfo(blockId: string, blockNum: number, chainTime?: Date) {
    const record = new BlockInfo(blockId, blockNum, new Date());
    record.chainTime = chainTime;
    await record.save();
    return record;
  }

  /**
   * Saves and returns a new LikeEvent instance.
   * @param eventId - Unique event identifier
   * @param blockNum - Block height as number
   * @param url - Webpage url
   * @param user - User address
   * @param numLikes -Number of likes sent to the page
   * @returns The LikeEvent instance
   */
  async newLikeEvent(
    eventId: string, blockNum: number, url: string, user: string,
    numLikes: number, chainTime: Date
  ) {
    const existing = await LikeEvent.get(eventId);
    if (existing?.chainTime) return existing;
    const record = new LikeEvent(eventId, url, user, numLikes, blockNum);
    record.chainTime = chainTime;
    // Both writes are committed together with SubQuery's block checkpoint.
    if (numLikes > 0) {
      const page = await DiscoveryPage.get(url) ??
        DiscoveryPage.create({ id: url, firstBlock: blockNum, firstLikedAt: chainTime, totalWikas: 0n });
      page.totalWikas += BigInt(numLikes);
      await page.save();
    }
    await record.save();
    return record;
  }

  /**
   * Saves and returns a MetadataRecord instance.
   * @param url - Webpage url
   * @param metadata - metadata dictionary containing `title`, `description`, `image`, `icon` and `updatedAt` fields
   * @returns The UrlMetadata instance
   */
  async newMetadataRecord(url, metadata) {
    const record = new UrlMetadata(url, metadata.updatedAt);
    record.title = metadata.title;
    record.description = metadata.description;
    record.image = metadata.image;
    record.icon = metadata.icon;
    record.updatedAt = metadata.updatedAt;
    await record.save();
    return record;
  }

  /**
   * Saves and returns a new UrlRegisteredEvent instance.
   * @remarks
   * The new instance is created with status `active` set to `true`
   * @param eventId - Unique event identifier
   * @param blockNum - Block height as number
   * @param url - Webpage url
   * @param owner - the new registered owner for the webpage
   * @returns The UrlRegisteredEvent instance
   */
  async newUrlRegisteredEvent(eventId, blockNum, url, owner) {
    const record = new UrlRegisteredEvent(eventId, url, owner, true, blockNum);
    await record.save();
    return record;
  }

  /**
   * This iterates over previous owner records for a given `url`
   * and sets the active state to `false`.
   * Must be called before registering a new ownership to ensure only the last one is flagged as active.
   * @param url - Webpage url
   */
  async deactivatePreviousUrlRegisteredEvents(url) {
    // The generated API is paginated. Always fetch the first page of active
    // records: saving each page removes it from this query, so offsets skip rows.
    const limit = 100;
    while (true) {
      const previousRecords = await UrlRegisteredEvent.getByFields(
        [
          ["url", "=", url],
          ["active", "=", true],
        ],
        { limit }
      );
      for (const record of previousRecords) {
        record.active = false;
        await record.save();
      }
      if (previousRecords.length < limit) break;
    }
  }
}
