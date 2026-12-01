//Exports all handler functions
export * from "./mappings/mappingHandlers";
import "@polkadot/api-augment";
export { handleCommentEvent } from "./mappings/comments";
export { handlePurchaseEvent } from './mappings/purchases';
