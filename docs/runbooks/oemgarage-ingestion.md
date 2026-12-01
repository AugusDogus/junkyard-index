# oeM Garage

See the current [source flags and census floors](provider-coverage-go-live.md).

The `oemgarage` source covers oeM Garage / DOV Auto Sales, 5818/20 Dawson Street, Hollywood FL 33023. It is independent of the Ohio `oem` provider. Native ownership and the complete Vehicles Dismantled catalog were captured on November 15, 2026 UTC.

All 258 native donor destinations have opening and closing details, with matching catalog and operator bookends. The complete census yields 239 accepted donors, 19 required-field rejects (7.3643%), zero duplicates and zero VIN conflicts. All 258 valid observed identities remain presence evidence, including rejected rows. Individual native donor collections are search and alert destinations.

Vehicle, yard and accounting callbacks wait for complete source quality and closing proof. Shared validation enforces a 79-donor floor and the existing rejection, duplicate and previous-count safeguards. Optional metadata stays nullable; changed optional values are cleared during closing reconciliation.

Durable chunks allow eight serial GETs. Each physical request has a combined 20-second request/body deadline, a 4 MiB body limit, manual redirects and zero retries. One shared gate holds through complete body cleanup and a 2.5-second completed gap, including failures. Chunks have a three-minute deadline. Validated checkpoints have a 4 MiB wire limit. Failures preserve prior inventory and the last validated checkpoint.

The yard point, 26.001033748906, -80.203596588844, is an independent exact-address Census street-range interpolation for 5818 Dawson St (5800 through 5898), not a rooftop or parcel point.

On December 1, 2026 the native footer changed from 5808 Dawson Street to 5818/20 Dawson Street, with the same email, phone and Dov Auto Sales Inc operator. FLHSMV lists both premises for Dov Auto Sales Inc: independent dealer license VI 1055918-1 at 5808 Dawson St Unit A and salvage dealer license SD 1132731-1 at 5818-20-22-24 Dawson St. The owner guard accepts either licensed premises; any other address still fails closed.

Evidence is in `.scratchpad/provider-coverage/nov14-provider-goal/research/ga_fl_al/refill04/`. Root verification replays all 520 dated responses through shared durable cursor codecs and source validation, with no live fallback. The result is `oemgarage-root-verification.json` in the goal directory.

The read-only soak counts and discards inventory:

```sh
bun run soak:sources -- --sources=oemgarage --cycles=1
```
