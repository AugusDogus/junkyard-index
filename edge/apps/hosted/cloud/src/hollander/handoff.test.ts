import { expect, test } from "bun:test";
import { HOLLANDER_YARDS } from "@junkyard-index/crawlers/hollander-yards";
import { decodeHollanderHandoff, type HollanderHandoff } from "./handoff.ts";
import { digestBytes } from "@junkyard-index/crawlers/hollander-archive";

const day = "2026-11-30";
const startedAt = Date.parse(day + "T16:00:00Z");
const source = "hollanderstores" as const;

const identity = {
  source,
  day,
  runId: crypto.randomUUID(),
  nativeReceipt: "a".repeat(64),
  checkpointSha256: "1".repeat(64),
};

function fixture(): HollanderHandoff {
  const phases = ["opening", "closing"] as const;

  const rosters = phases.flatMap((phase, index) =>
    HOLLANDER_YARDS.map((yard, ordinal) => {
      const offset = (index * HOLLANDER_YARDS.length + ordinal) * 3000;

      return {
        phase,
        yard: yard.code,
        attemptId: crypto.randomUUID(),
        startedAt: startedAt + offset,
        receivedAt: startedAt + offset + 1,
        finishedAt: startedAt + offset + 2,
        url: yard.websiteUrl + "VehicleDealerSearch",
        method: "POST" as const,
        form: "hdnChangeDisplay=card" as const,
        status: 200 as const,
        mime: "text/html" as const,
        sha256: "2".repeat(64),
        bytes: 1234,
      };
    }),
  );

  return {
    ...identity,
    version: 1,
    fieldsSha256: "a".repeat(64),
    rosters,
    makes: [],
    startedAt,
    closedAt: startedAt + rosters.length * 3000 + 2_000,
  };
}

function check(value: HollanderHandoff, now = value.closedAt + 100_000) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));

  return decodeHollanderHandoff(bytes, { ...identity, manifestSha256: digestBytes(bytes) }, now);
}

test("requires two independent ordered responses at every compiled yard even for identical bodies", () => {
  const value = fixture();

  expect(check(value)).toEqual(value);
  const first = value.rosters[0];
  const last = value.rosters.at(-1);

  if (!first || !last) throw new Error("Missing test rosters.");

  for (const changed of [
    { ...last, attemptId: first.attemptId },
    { ...last, phase: "opening" as const },
    { ...last, yard: first.yard },
    { ...last, url: first.url },
    { ...last, startedAt },
    { ...last, receivedAt: value.closedAt + 1 },
    { ...last, bytes: 40 * 1024 * 1024 + 1 },
  ])
    expect(() => check({ ...value, rosters: [...value.rosters.slice(0, -1), changed] })).toThrow();

  expect(() => check({ ...value, rosters: value.rosters.slice(1) })).toThrow();
  expect(() => check({ ...value, runId: crypto.randomUUID() })).toThrow();
  expect(() => check({ ...value, day: "2026-12-01" })).toThrow();
  expect(check(value, startedAt + 86_400_000)).toEqual(value);
  expect(() =>
    check({ ...value, closedAt: startedAt + 7_200_001 }, startedAt + 86_400_000),
  ).toThrow();
  expect(() => check(value, value.closedAt - 1)).toThrow();
});

test("rejects an altered closure digest or repeated make batch", () => {
  const value = fixture();

  const batch = {
    purpose: "missing" as const,
    membersSha256: "4".repeat(64),
    sha256: "5".repeat(64),
    bytes: 130,
  };

  expect(() => check({ ...value, makes: [batch, batch] })).toThrow("repeats");
  const bytes = new TextEncoder().encode(JSON.stringify(value));

  expect(() =>
    decodeHollanderHandoff(bytes, { ...identity, manifestSha256: "6".repeat(64) }, value.closedAt),
  ).toThrow("digest");
});

test("retains the accepted publication clock and rejects a reordered or future clock", () => {
  const value = fixture();

  const ordinaryClock = {
    commitStartedAt: value.closedAt + 1000,
    publishedAt: value.closedAt + 2000,
  };

  expect(check({ ...value, ordinaryClock }, ordinaryClock.publishedAt).ordinaryClock).toEqual(
    ordinaryClock,
  );
  expect(() => check({ ...value, ordinaryClock }, ordinaryClock.publishedAt - 1)).toThrow();
  expect(() =>
    check({
      ...value,
      ordinaryClock: { ...ordinaryClock, commitStartedAt: value.closedAt - 1 },
    }),
  ).toThrow();
});
