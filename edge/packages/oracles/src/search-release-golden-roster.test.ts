import { expect, test } from "bun:test";
import { Effect } from "effect";
import { digest, requestDigest } from "./candidate-slot.ts";
import { workerVersion } from "./candidate-witness-fixture.ts";
import { candidate, fixedGoldenFixture, page, source } from "./search-release-golden-fixture.ts";
import { evaluateSearchGoldens } from "./search-release-golden.ts";

const vins = Array.from({ length: 25 }, (_, i) => "1FTPW14596K" + String(i).padStart(6, "0"));
const shown = vins.slice(0, 24);
const later = "2026-12-01T01:00:00.000Z";

const legacy = {
  ...source,
  responseBody: JSON.stringify({
    ...page,
    nbHits: 25,
    hits: shown.map((objectID) => ({ objectID })),
  }),
};

const stage = {
  ...candidate,
  capturedAt: later,
  responseBody: JSON.stringify({
    nbHits: 25,
    hits: shown.map((objectID) => ({ objectID, source: "row52" })),
  }),
};

const requestSha256 = requestDigest({ spec: candidate.spec, hidden: [] });

function roster(
  side: "legacy" | "candidate",
  ids: readonly string[],
  capturedAt: string,
  key = requestSha256,
) {
  const response = side === "legacy" ? legacy : stage;

  const bytes = JSON.stringify({
    side,
    requestSha256: key,
    responseSha256: digest(response.responseBody),
    tier: "free",
    capturedAt,
    vins: ids,
  });

  return { bytes, sha256: digest(bytes) };
}

const old = roster("legacy", vins, legacy.capturedAt);
const current = roster("candidate", vins.toReversed(), stage.capturedAt);

const judge = (input: ReturnType<typeof fixedGoldenFixture>) =>
  Effect.runPromise(evaluateSearchGoldens(input, [workerVersion]));

test("compares all 25 eligible VINs when the first 24 vehicles and both counts agree", async () => {
  expect(
    await judge(fixedGoldenFixture({ ...legacy, roster: old }, [{ ...stage, roster: current }])),
  ).toMatchObject({ passed: 1, unknown: 0 });
  const changed = roster("candidate", [...shown, "1FTPW14596K999999"], stage.capturedAt);
  expect(
    await judge(fixedGoldenFixture({ ...legacy, roster: old }, [{ ...stage, roster: changed }])),
  ).toMatchObject({ failed: 1, rows: [{ reason: "eligible-vins-differ" }] });
});

test("rejects missing, stale, repeated or incomplete scope for a partial page", async () => {
  const cases = [
    fixedGoldenFixture({ ...legacy, roster: old }, [stage]),
    fixedGoldenFixture(legacy, [{ ...stage, roster: current }]),
    fixedGoldenFixture({ ...legacy, roster: old }, [
      { ...stage, roster: roster("candidate", vins, legacy.capturedAt) },
    ]),
    fixedGoldenFixture({ ...legacy, roster: old }, [
      { ...stage, roster: roster("candidate", vins, stage.capturedAt, "a".repeat(64)) },
    ]),
    fixedGoldenFixture({ ...legacy, roster: old }, [
      { ...stage, roster: roster("candidate", shown, stage.capturedAt) },
    ]),
    fixedGoldenFixture({ ...legacy, roster: old }, [
      {
        ...stage,
        roster: roster("candidate", [...vins.slice(1), vins[1] ?? ""], stage.capturedAt),
      },
    ]),
    fixedGoldenFixture({ ...legacy, roster: old }, [
      {
        ...stage,
        roster: roster("candidate", [...vins.slice(1), "1FTPW14596K999999"], stage.capturedAt),
      },
    ]),
    fixedGoldenFixture({ ...legacy, roster: { ...old, sha256: "a".repeat(64) } }, [
      { ...stage, roster: current },
    ]),
  ];

  for (const input of cases) expect(await judge(input)).toMatchObject({ unknown: 1, passed: 0 });
});
