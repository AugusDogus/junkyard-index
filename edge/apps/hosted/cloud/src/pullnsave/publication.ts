import { replayPullNSaveArchive } from "@junkyard-index/crawlers/pullnsave-archive";
import { Effect } from "effect";
import type { CensusPlan } from "../publication/contracts.ts";
import { publishVerifiedCensus } from "../publication/verified.ts";

// Bind inventory, search and the publisher's retry identity to the same approved
// native receipts. Opening a plan does not expose any staged rows to buyers.
export const publishPullNSaveArchive = Effect.fnUntraced(function* (
  ...input: Parameters<typeof replayPullNSaveArchive>
) {
  return yield* publishPullNSaveCensus(yield* replayPullNSaveArchive(...input));
});

export const publishPullNSaveCensus = Effect.fnUntraced(function* (
  archive: Effect.Success<ReturnType<typeof replayPullNSaveArchive>>,
  ordinaryClock?: CensusPlan["ordinaryClock"],
) {
  const receipt = yield* publishVerifiedCensus(archive, ordinaryClock, []);

  return {
    receipt,
    pages: archive.pages,
    selectors: archive.selectors,
    bytes: archive.bytes,
    excludedByStore: archive.excludedByStore,
    ...archive.accounting,
  };
});
