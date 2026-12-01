import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { observeReleaseWindow } from "./search-release-observed.ts";
import { releaseVins, releaseWindowFixture, workerVersion } from "./search-release-fixture.ts";
import { compareReleasePage, ReleaseScopeProof } from "./search-release-page.ts";

import { syntheticScope } from "./search-release-scope-fixture.ts";

test("compares the complete VIN population and requires tied ranking facts from both scoped snapshots", async () => {
  const inputs = releaseWindowFixture([0], {
    observed: releaseVins,
    returned: releaseVins.toReversed(),
  });

  const found = await Effect.runPromise(observeReleaseWindow(inputs, [workerVersion]));
  const p = found.pages[0];

  if (!p) throw Error("Expected a test buyer.");
  const proof = syntheticScope(p);
  expect(compareReleasePage(p, proof)).toEqual({
    state: "pass",
    reason: "request-time-ranking-peers",
  });
  expect(compareReleasePage(p).state).toBe("unknown");
  expect(compareReleasePage(p, { ...proof, receiptSha256: "a".repeat(64) }).state).toBe("unknown");
  expect(
    compareReleasePage(p, {
      ...proof,
      replay: {
        ...proof.replay,
        rank: proof.replay.rank.map((r, i) => ({ ...r, model: i === 0 ? "SQ5" : r.model })),
      },
    }).state,
  ).toBe("unknown");
  expect(compareReleasePage(p, { ...proof, observed: { ...proof.observed, rank: [] } }).state).toBe(
    "unknown",
  );

  const missing = releaseWindowFixture([0], {
    observed: releaseVins,
    returned: [releaseVins[0], "1FTPW14596K123458"],
  });

  const lost = (await Effect.runPromise(observeReleaseWindow(missing, [workerVersion]))).pages[0];

  if (!lost) throw Error("Expected a substituted listing.");
  expect(compareReleasePage(lost)).toEqual({
    state: "fail",
    reason: "historical-membership-differs",
  });
});

test("uses request-scoped published rosters to explain a change beyond the displayed page", async () => {
  const listings = Array.from({ length: 26 }, (_, i) => "1FTPW14596K" + String(i).padStart(6, "0"));

  const shown = listings.slice(0, 24),
    earlier = listings.slice(0, 25),
    later = [...shown, ...listings.slice(25)];

  const hours = releaseWindowFixture([0], {
    observed: shown,
    returned: shown,
    observedCount: 25,
    eligible: later,
  });

  const p = (await Effect.runPromise(observeReleaseWindow(hours, [workerVersion]))).pages[0];

  if (!p) throw Error("Missing paginated test search.");
  const base = syntheticScope(p);

  const proof = {
    ...base,
    observed: { ...base.observed, rank: [], vins: earlier },
    replay: { ...base.replay, rank: [], vins: later },
  };

  expect(compareReleasePage(p)).toEqual({
    state: "unknown",
    reason: "request-time-membership-is-unverified",
  });
  expect(compareReleasePage(p, proof)).toEqual({
    state: "pass",
    reason: "source-validated-inventory-transition",
  });
  expect(
    compareReleasePage(p, { ...proof, replay: { ...proof.replay, vins: earlier } }).state,
  ).toBe("fail");
  expect(
    Schema.is(ReleaseScopeProof)({
      ...proof,
      observed: { ...proof.observed, vins: [...earlier, ...earlier] },
    }),
  ).toBe(false);
});
