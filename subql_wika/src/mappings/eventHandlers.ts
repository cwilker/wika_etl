import { indexPageTags, resetPageTags } from './page-tags';
import {ECONOMIC_EVENTS,indexEconomicEvent} from "./economics";
import { indexReferralEvent } from "./referrals";
import { indexFinancialEvent } from "./financial";
import { PluginPostgres } from "../plugins/postgres";
import { PluginNeo4j } from "../plugins/neo4j";
import { PluginElasticSearch } from "../plugins/elastic_search";
import { fetchMetadata } from "../plugins/page_metadata";
import { SubstrateEvent } from "@subql/types";
import { u8aToString } from "@polkadot/util";
import { PluginEmails } from "../plugins/emails";

/**
 * Holds instances of the data access plugins
 * and the ETL logic for the events emitted by the Wika blockchain:
 * LikeEvent
 * UrlRegisteredEvent
 * @remarks
 * Logging is directed to the global logger if available, otherwise to console.
 */
export class EventHandlers {
  // Logger
  private log;

  /**
   * Constructor relies on env vars
   * for the list of env vars, see the docs of each Plugin, or the docker-compose file
   */
  constructor(
    // Data Plugins
    private postgres: PluginPostgres = new PluginPostgres(),
    private neo4j: PluginNeo4j = new PluginNeo4j(),
    private elastic: PluginElasticSearch = new PluginElasticSearch(),
    private emails: PluginEmails = new PluginEmails()
  ) {
    // If there's a global logger variable, use it,
    // otherwise, forward to console
    try {
      this.log = logger;
    } catch (e) {
      this.log = console;
    }
  }

  /** Route by metadata names, independent of runtime pallet indices. */
  async handleEvent(event: SubstrateEvent): Promise<void> {
    const { section, method } = event.event;
    if (section === 'owners' && method === 'PageTagsUpdated') {
      if (this.postgres.isSyncEnabled()) await indexPageTags(event);
      return;
    }
    if((section==='likes'||section==='owners') && ECONOMIC_EVENTS.has(method)) {
      if(this.postgres.isSyncEnabled())await indexEconomicEvent(event);
      return;
    }
    if (section === "owners" && this.postgres.isSyncEnabled()) {
      await indexFinancialEvent(event);
      if (method === 'OwnershipPeriodActivated' || method === 'OwnershipPeriodClosed') await resetPageTags(u8aToString(event.event.data[0].toU8a(true)));
      if(method === "OwnershipPeriodClosed") await indexReferralEvent(event);
    }
    if (section === "likes" && this.postgres.isSyncEnabled() && method !== "Liked") await indexReferralEvent(event);
    if (section === "likes" && method === "Liked") {
      await this.handleLikeEvent(event);
    } else if (section === "owners" && method === "UrlOwnerRegistered") {
      await this.handleUrlRegisteredEvent(event);
    }
  }

  /**
   * Handle to the Postgres plugin
   */
  getPluginPostgres() {
    return this.postgres;
  }

  /**
   * Sends an email if EmailsPlugin is enabled
   * Plus, logs the error
   * @param e - The error to report
   */
  async logError(e): Promise<void> {
    this.log.error(e);
    if (this.emails.isEnabled()) {
      try {
        await this.emails.sendError(e.toString());
      } catch (alertError) {
        this.log.error(alertError);
      }
    }
  }

  /**
   * Fetches a webpage and saves the metadata to Postgres and Elastic Search
   * (when plugins are enabled)
   * @param url - The url string
   */
  async updateMetadata(url) {
    const metadata = await fetchMetadata(url);
    if (metadata) {
      if (this.postgres.isSyncEnabled()) {
        await this.postgres.newMetadataRecord(url, metadata);
      } else {
        this.log.warn("postgres is disabled");
      }
      if (this.elastic.isSyncEnabled()) {
        await this.elastic.postUrl(url, metadata);
      } else {
        this.log.warn("elastic is disabled");
      }
    }
  }

  /**
   * Processes a LikeEvent
   * Updates the metadata in Postgres and Elastic Search
   * Records the event in Postgres
   * Creates or updates the LIKE relationship in Neo4J
   * @param event - Polkadot API Event, containing user, url and numLikes in its data field
   */
  async handleLikeEvent(event: SubstrateEvent) {
    const eventData = event.event.data;
    const blockNum = event.block.block.header.number.toNumber();
    const eventId = blockNum + "/" + event.idx;
    const user = eventData[0].toString();
    const url = u8aToString(eventData[1].toU8a(true));
    const numLikes = Number(eventData[2]);
    this.log.info(
      `handleLikeEvent : ${eventId} : ${user} : ${url}: ${numLikes}`
    );

    // Discovery's durable preview worker fetches publisher metadata outside block indexing.

    // Main record
    if (this.postgres.isSyncEnabled()) {
      const chainTime = event.block.timestamp;
      if (!chainTime || !Number.isFinite(chainTime.getTime())) {
        throw new Error(`Missing chain timestamp for paid like ${eventId}`);
      }
      await this.postgres.newLikeEvent(eventId, blockNum, url, user, numLikes, chainTime);
    } else {
      this.log.warn("postgres is disabled");
    }

    // Neo4J sync
    if (this.neo4j.isSyncEnabled()) {
      await this.neo4j.handleLikeEvent(user, url, numLikes, eventId);
    } else {
      this.log.warn("neo4j is disabled");
    }
  }

  /**
   * Processes a UrlRegisteredEvent
   * Updates the metadata in Postgres and Elastic Search
   * Records the event in Postgres
   * Creates or updates the OWNS relationship in Neo4J
   * @param event - Polkadot API Event, containing user and url in its data field
   */
  async handleUrlRegisteredEvent(event: SubstrateEvent) {
    const eventData = event.event.data;
    const user = eventData[0].toString();
    const url = u8aToString(eventData[1].toU8a(true));
    // Ownership is emitted by on_initialize, without an extrinsic.
    const blockNum = event.block.block.header.number.toNumber();
    const eventId = blockNum + "/" + event.idx;
    this.log.info(`handleUrlRegisteredEvent : ${eventId} : ${user} : ${url}`);

    // Postgres records
    if (this.postgres.isSyncEnabled()) {
      // Deactivate previous records
      await this.postgres.deactivatePreviousUrlRegisteredEvents(url);
      // Save active record
      await this.postgres.newUrlRegisteredEvent(eventId, blockNum, url, user);
    } else {
      this.log.warn("postgres is disabled");
    }

    // Publisher fetching is handled asynchronously by Discovery, never by chain replay.

    // Neo4J sync
    if (this.neo4j.isSyncEnabled()) {
      await this.neo4j.handleUrlRegisteredEvent(user, url);
    } else {
      this.log.warn("neo4j is disabled");
    }
  }
}
