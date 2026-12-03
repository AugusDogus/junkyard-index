import { expect, test } from "bun:test";
import { Effect, Result, Schema } from "effect";
import { tritownArchiveFixture } from "@junkyard-index/crawlers/tritown-test-support";
import { CensusPart, CensusPlan } from "../publication/contracts.ts";
import { censusPartDigest } from "../publication/digest.ts";
import { sourceQuality } from "../publication/source-policy.ts";
import { prepareTritownPublication } from "./publication.ts";

test("plans one Mount Joy publication using ordinary timestamps and only explicit presence heartbeats", async () => {
  const input = tritownArchiveFixture();

  const { manifest, parts, previousPublishedAt } = await Effect.runPromise(
    prepareTritownPublication(160, ...input.inputs()),
  );

  const verified = Schema.decodeUnknownSync(CensusPlan)(manifest, { onExcessProperty: "error" });
  expect(sourceQuality(verified, null)).toBeNull();
  expect(verified.ordinaryClock).toEqual(input.manifest.ordinaryClock);
  expect(verified.yards).toEqual([{ code: "mount-joy", disposition: "accepted" }]);
  expect(verified.expected).toEqual({
    raw: 160,
    processed: 160,
    rejected: 1,
    unique: 159,
    reportedDuplicates: 0,
  });
  expect(verified.explicitlyObservedVins).toEqual(["2CNALBEW8A0000001"]);
  expect(previousPublishedAt).toEqual(input.manifest.previous.publishedAt);
  expect(parts.flatMap((p) => p.observed)).toHaveLength(160);
  expect([...verified.parts]).toEqual(
    parts.map((p) => censusPartDigest(Schema.decodeUnknownSync(CensusPart)(p))),
  );
  expect(
    sourceQuality({ ...verified, yards: [{ code: "wrong-yard", disposition: "accepted" }] }, null),
  ).toContain("Mount Joy");

  const mismatch = await Effect.runPromise(
    Effect.result(prepareTritownPublication(470, ...input.inputs())),
  );

  expect(Result.isFailure(mismatch)).toBe(true);
});
