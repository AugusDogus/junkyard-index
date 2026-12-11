import { expect, test } from "bun:test";
import { Effect, Result, Schema } from "effect";
import { pauseFlagsFromDatafile, SourcePauseFlagFile } from "./source-pause-upstream.ts";

const production = {
  projectId: "expected-project",
  environment: "production",
  fetchedAt: 20,
  metrics: { source: "remote", cacheStatus: "MISS" },
  definitions: {
    "ingestion-source-upullrparts": {
      variants: [false, true],
      environments: { production: 1 },
    },
    "ingestion-source-michigantruck": {
      variants: [false, true],
      environments: { production: { fallthrough: 0, targets: [{}, {}] } },
    },
    "other-flag": { variants: ["irrelevant"] },
  },
};

test("uses only static production pause outcomes and honors the paused configuration's variant", async () => {
  expect(
    await Effect.runPromise(
      Schema.decodeUnknownEffect(SourcePauseFlagFile)(production).pipe(
        Effect.flatMap((file) => pauseFlagsFromDatafile("expected-project", 20, file)),
      ),
    ),
  ).toEqual(["michigantruck"]);
});

test("requires a newly fetched production datafile with unambiguous flag values", async () => {
  for (const input of [
    { ...production, projectId: "other" },
    { ...production, environment: "preview" },
    { ...production, fetchedAt: 19 },
    { ...production, metrics: { source: "embedded", cacheStatus: "HIT" } },
    { ...production, metrics: { source: "remote", cacheStatus: "STALE" } },
    {
      ...production,
      definitions: {
        "ingestion-source-michigantruck": {
          variants: [false, true],
          environments: { production: { fallthrough: 0, rules: [{}] } },
        },
      },
    },
  ]) {
    expect(
      Result.isFailure(
        await Effect.runPromise(
          Schema.decodeUnknownEffect(SourcePauseFlagFile)(input).pipe(
            Effect.flatMap((file) => pauseFlagsFromDatafile("expected-project", 20, file)),
            Effect.result,
          ),
        ),
      ),
    ).toBe(true);
  }
});
