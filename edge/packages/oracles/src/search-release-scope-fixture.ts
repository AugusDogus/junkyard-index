import { releaseVins } from "./search-release-fixture.ts";
import type { ReleaseScopeProof } from "./search-release-page.ts";
import type { ReleaseObservedPage } from "./search-release-observed-page.ts";

export function syntheticScope(p: ReleaseObservedPage): ReleaseScopeProof {
  const c = p.candidate;

  if (c.status !== "measured") throw Error("Synthetic fixture requires a measured slot.");

  const rank = releaseVins.map((vin) => ({
    vin,
    make: "Audi",
    model: "Q5",
    sourceModel: null,
    aliases: [],
    color: "white",
    year: 2014,
    known: true,
    arrival: 104,
  }));

  return {
    version: 1,
    kind: "published-search-rosters",
    physicalSha256: p.physicalSha256,
    ordinal: p.ordinal,
    buyerSha256: p.buyerSha256,
    requestSha256: c.measurement.requestSha256,
    receiptSha256: c.measurement.receiptSha256,
    observed: { at: p.backendAt, vins: releaseVins, rank },
    replay: { at: c.startedAt, vins: releaseVins, rank },
  };
}
