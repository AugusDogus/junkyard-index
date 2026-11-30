# Measure ordinary multi-yard requests

The November 30 production inventory contains 400 source/yard pairs across 92 sources. Twenty-eight sources publish more than one yard. The 15:00 UTC traffic capture contained 4,958 reports from 90 sources and 85,274 physical dispatches. Zero dispatches carried a yard. Preserve that capture as host evidence and collect fresh ordinary traffic for daily yard budgets.

| Multi-yard coverage | Sources | Published yards | Historical dispatches in the partial window |
| --- | ---: | ---: | ---: |
| Additional request-site labels in this change | 22 | 222 | 30,223 |
| Existing BYOT and Pull-A-Part request-site labels | 2 | 40 | 20,804 |
| PYP direct curl transport, yard coverage unknown | 1 | 60 | Unknown |
| Cross-yard catalogs or browser transport | 3 | 14 | 1,835 |

The two groups with request-site labels cover 262 published yard rows across 24 sources. Historical dispatch counts include shared requests. BYOT contributed 6,695 and Pull-A-Part contributed 14,109. PYP's direct curl requests were unobserved. All 60 PYP yard rows need measured traffic before an allowance can be set. The roster's remaining 64 sources each publish one yard.

## Which requests have a yard

- Fenix, Midway, Nevada and Utah Pic-A-Part, Pickers, Pull & Save Washington, RTP, Washington U-Pull-It and Wrench-A-Part carry the store selected in the native call. Utah photo reads use the validated donor's publishing yard. Shared directories keep their host identity.
- Chesterfield inventory queries span locations. Its validated donor photo reads can carry Richmond, Fort Lee or Southside through approved storage hops. iPull-uPull and Pull-N-Save label individual location metadata. Their all-yard catalogs remain shared.
- Cars4Parts detail reads use the agreed branch from their opening cards. Pick-A-Part VA labels per-yard date/make partitions. HeavyTruckParts filters identify a supplier/store. VinPlus labels tenant controls and tenant search. Shared catalogs, mixed ownership and vehicle-group definitions stay host-only.
- AutoRecycler labels single-yard Ario queries with a known publishing code and yard-specific legacy operations. Row52 labels single-yard requests. Hollander labels store inventory, with mixed vPIC batches staying host-only. Tear-A-Part labels store searches. U Pull R Parts labels a single-store vehicle search and photos with one known stock owner. URG IIS labels single-yard tenants. Mixed seller catalogs remain shared.
- GO Pull-It and Harry's search across yards. Vander Haag's inventory is browser traffic. Its Kernel control-plane HTTP requests have no publishing yard.

## Rollout and verification

Release the collector's source-specific support for canonical yard codes before rolling out the ordinary producer. Preserve the exact source and yard together, including spaces in Fort Lee and SALT LAKE CITY and the Ario UUID prefix. Keep one physical observer for Undici. Timed Bristol requests use their dedicated path.

Close a complete UTC dispatch day with late reports, inventory publications and coverage of each native transport. Group by destination host and by the explicit source/yard pair. Count each physical attempt once, retain unanswered requests, and exclude cache hits. For shared traffic, pool the physical host's demand across participating sources. A missing label on a request known to be yard-specific requires investigation. A host-wide catalog or browser control operation supplies no individual yard allowance.

New fixed cost is $0/month. Additional yard groups can increase report row counts and payload size. Measure R2 and Worker usage alongside the first complete ordinary UTC day.
