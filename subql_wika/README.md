
Page tags (runtime 409) use the PageTag, PageTopic and PageTagUpdate projections.
The owners event router handles PageTagsUpdated separately from financial
activity. Only finalized event values enter these projections. Topic rows are
bounded to the six pilot IDs; replacement removes prior associations. Ownership
activation/closure resets declarations, and feed reads also require matching
active ownership periods at the snapshot height. Topic arrays use SubQuery's
JSONB storage representation. Deploy schema and mapping changes together.

### Dedicated purchase receipts

`handlePurchaseEvent` indexes runtime-410 `purchases.Purchased` into
`PurchaseReceipt`, keyed by block/event index, with order reference, payer,
merchant, principal, terms commitment, expiry and block identity/time. Purchases
create neither a LikeEvent nor a DiscoveryPage. The merchant service also has its
own finalized-chain reconciliation so access does not depend on this indexer's
latency. See [commerce integration](../../wika_commerce/README.md).
