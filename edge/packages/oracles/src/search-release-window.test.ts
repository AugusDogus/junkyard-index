import { expect, test } from "bun:test";
import { Effect, type Schema } from "effect";
import { digest, requestDigest } from "./candidate-slot.ts";
import { releaseVins, releaseWindowFixture, workerVersion } from "./search-release-fixture.ts";
import { checkpoint } from "./candidate-witness-fixture.ts";
import { searchRosterHash } from "./search-release-corpus-data.ts";
import { syntheticScope } from "./search-release-scope-fixture.ts";
import { observeReleaseWindow } from "./search-release-observed.ts";
import { candidate, fixedGoldenFixture, source } from "./search-release-golden-fixture.ts";
import { HOUR_MS, WINDOW_START } from "./hourly-shadow-inputs.ts";
import { judgeSearchRelease } from "./search-release-window.ts";

const pinned = (value: Schema.Json) => {
  const bytes = JSON.stringify(value);

  return { bytes, sha256: digest(bytes) };
};

const indices = Array.from({ length: 48 }, (_, i) => i);

const corpus = (query = "audi") => {
  const id = { timestamp: "2026-11-27T00:03:00Z", signature: "a".repeat(40) };

  const responseBody = JSON.stringify({
    nbHits: 2,
    hits: releaseVins.map((objectID) => ({ vin: objectID, objectID })),
    exhaustiveNbHits: true,
  });

  const raw = {
    ...id,
    disposition: "replayable",
    pathname: "/1/indexes/vehicles/query",
    requestBody: JSON.stringify({ query, hitsPerPage: 24, page: 0 }),
    requestHitCount: "2",
    responseBody,
  };

  const row = {
    ...id,
    expected: 2,
    actual: 2,
    scanned: 2,
    firstHitMatches: true,
    orderedIdsMatch: true,
    responseCountMatches: true,
    countPrecision: "exact",
    missingEligibleVehicles: 0,
    unexpectedVehicles: 0,
  };

  return { corpus: pinned([raw]), replay: pinned({ results: [row] }) };
};

const daily = (i: number) => ({
  corpus: corpus(),
  goldens: fixedGoldenFixture(source, [
    { ...candidate, capturedAt: new Date(WINDOW_START + (i * 24 + 12) * HOUR_MS).toISOString() },
  ]),
});

const days = [daily(0), daily(1)] as const;

const judge = (input: Parameters<typeof judgeSearchRelease>[0]) =>
  Effect.runPromise(judgeSearchRelease(input));

const approvedVersions = [workerVersion];

test("credits two consecutive UTC days for tied search results with all eligible VINs", async () => {
  const hours = releaseWindowFixture(indices, {
    observed: releaseVins,
    returned: releaseVins.toReversed(),
  });

  const sourceWindow = await Effect.runPromise(observeReleaseWindow(hours, approvedVersions));
  const scopes = sourceWindow.pages.map((p) => pinned(syntheticScope(p)));
  expect(sourceWindow.pages).toHaveLength(48);
  const full = await judge({ hours, approvedVersions, days, scopes });
  expect(full).toMatchObject({ state: "pass", gatedDays: 2 });

  for (const d of full.days) {
    expect(d.pages).toHaveLength(24);
    expect(d.corpus).toMatchObject({
      historicalPassed: 1,
      unboundDailyAnswers: 0,
      failed: 0,
      unknown: 0,
    });
    expect(d.goldens).toMatchObject({ passed: 1, outsideDailyEvidence: 0 });
  }

  const unknown = await judge({ hours, approvedVersions, days, scopes: scopes.slice(1) });
  expect(unknown).toMatchObject({ state: "unknown", gatedDays: 1 });
  expect(unknown.days[0]?.pages[0]?.reason).toBe("source-rank-evidence-missing");
  const sameRun = await judge({ hours, approvedVersions, days: [days[0], days[0]], scopes });
  expect(sameRun).toMatchObject({ state: "unknown", gatedDays: 1 });

  const repeatedScope = await judge({
    hours,
    approvedVersions,
    days,
    scopes: [...scopes, ...scopes.slice(0, 1)],
  });

  expect(repeatedScope.days[0]?.pages[0]?.reason).toBe("ambiguous-scope-proof");
});

test("fails a same-count VIN substitution even when the replacement's index and table counts agree", async () => {
  const hours = releaseWindowFixture(indices, {
    observed: releaseVins,
    returned: [releaseVins[0], "1FTPW14596K123458"],
  });

  const result = await judge({ hours, approvedVersions, days });
  expect(result).toMatchObject({ gatedDays: 0, state: "fail" });
  expect(result.days.map((d) => d.pages.filter((p) => p.state === "fail").length)).toEqual([
    24, 24,
  ]);
});

test("never credits historical comparisons, unmatched corpus requests or absent daily evidence", async () => {
  const missing = await judge({ hours: indices.map(() => null), approvedVersions, days });
  expect(missing).toMatchObject({ state: "unknown", gatedDays: 0 });
  expect(missing.days.map((d) => d.corpus.unboundDailyAnswers)).toEqual([1, 1]);
  const hours = releaseWindowFixture(indices, { observed: releaseVins });
  expect(await judge({ hours, approvedVersions, days: [{}, {}] })).toMatchObject({
    gatedDays: 0,
    state: "unknown",
  });

  const gap = await judge({
    hours: hours.map((h, i) => (i === 17 ? null : h)),
    approvedVersions,
    days,
  });

  expect(gap).toMatchObject({ gatedDays: 1, state: "unknown" });
  expect(gap.days[0]?.source.missingBuyerHours).toEqual([17]);
});

test("accepts a dedicated daily corpus replay for a query absent from live buyers", async () => {
  const hours = releaseWindowFixture(indices, { observed: releaseVins });
  const historical = corpus("ford");

  const makeDay = (i: number) => {
    const at = WINDOW_START + (i * 24 + 12) * HOUR_MS;

    const spec = { ...candidate.spec, terms: ["ford"] },
      request = { spec, hidden: [] };

    const scriptName = "junkyard-index-rewrite-api-parallel-abc";
    const url = "https://" + scriptName + ".augusdogus.workers.dev/internal/search";
    const ray = (i ? "2" : "1").repeat(16);

    const worker = {
      kind: "http",
      transcript: pinned({
        url,
        method: "POST",
        requestBody: JSON.stringify(spec),
        status: 200,
        responseBody: JSON.stringify({
          nbHits: 2,
          hits: releaseVins.map((objectID) => ({ objectID, source: "row52" })),
        }),
        cfRay: ray + "-ORD",
        startedAt: at,
        finishedAt: at + 1,
      }),
      invocation: pinned({
        timestamp: at,
        $workers: {
          outcome: "ok",
          eventType: "fetch",
          requestId: ray,
          scriptName,
          scriptVersion: { id: workerVersion },
          event: { request: { url, method: "POST" }, response: { status: 200 } },
        },
      }),
    };

    const sql = pinned({
      request,
      requestSha256: requestDigest(request),
      startedAt: at - 1,
      finishedAt: at + 2,
      before: checkpoint,
      after: checkpoint,
      indexed: releaseVins,
      independent: { n: 2, missing: 0, unexpected: 0, sha256: searchRosterHash(releaseVins) },
    });

    const corpusRun = pinned({
      version: 1,
      kind: "dedicated-search-corpus-run",
      corpusSha256: historical.corpus.sha256,
      observations: [{ request, worker, sql }],
    });

    return { ...daily(i), corpus: historical, corpusRun };
  };

  const first = makeDay(0),
    second = makeDay(1);

  expect(await judge({ hours, approvedVersions, days: [first, second] })).toMatchObject({
    gatedDays: 2,
    state: "pass",
  });

  const stale = await judge({
    hours,
    approvedVersions,
    days: [first, { ...second, corpusRun: first.corpusRun }],
  });

  expect(stale).toMatchObject({ gatedDays: 1, state: "unknown" });
  expect(stale.days[1]?.corpus.unboundDailyAnswers).toBe(1);
});
