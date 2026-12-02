import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { readPullNSavePage } from "./native.ts";
import { replayPullNSaveOrdinary } from "./ordinary.ts";
import { PULLNSAVE_CATALOG, PULLNSAVE_SELECTOR, pullNSaveYards } from "./yard.ts";

const hash = (raw: Uint8Array | string) => createHash("sha256").update(raw).digest("hex");

const fixture = (name: string) =>
  Bun.file(
    new URL(`../../../../../src/server/ingestion/fixtures/pullnsave-${name}`, import.meta.url),
  ).text();

async function archivedRun() {
  const [selector, first, last] = await Promise.all([
    fixture("yard-list.html"),
    fixture("search-page1.json"),
    fixture("search-mixed-yards.json"),
  ]);

  const day = "2026-12-01";
  const startedAt = Date.parse(day + "T12:00:00Z");
  const ordinaryClock = { commitStartedAt: startedAt + 2000, publishedAt: startedAt + 3000 };
  const membership = new Map<string, string>();
  const rows = [...readPullNSavePage(first), ...readPullNSavePage(last)];

  for (const record of rows) {
    const yard = pullNSaveYards.find(({ store }) => store === record.astStoreNumber)?.yard;
    const vin = record.vin?.trim().toUpperCase();

    if (yard && vin && !membership.has(vin)) membership.set(vin, yard.code);
  }

  const run = {
    version: 1,
    source: "pullnsave",
    runId: "30000000-0000-4000-8000-000000000001",
    startedAt,
    ordinaryClock,
    accepted: {
      pages: 2,
      vehicles: membership.size,
      processed: 116,
      rejected: 0,
      rosterSha256: hash(JSON.stringify([...membership.entries()].sort())),
    },
    chunks: [
      {
        page: 1,
        status: "complete",
        responses: [selector, first, last].map((raw, i) => {
          const bytes = Buffer.from(raw);
          const sentAt = startedAt + i * 10;

          return {
            url: i === 0 ? PULLNSAVE_SELECTOR : PULLNSAVE_CATALOG,
            method: i === 0 ? "GET" : "POST",
            requestBody: i === 0 ? null : JSON.stringify({ pageNumber: i, pageSize: 100 }),
            status: 200,
            sentAt,
            receivedAt: sentAt + 1,
            finishedAt: sentAt + 2,
            sha256: hash(bytes),
            bytes: bytes.length,
            body: bytes.toString("base64"),
          };
        }),
      },
    ],
  };

  const replay = (inputClock = ordinaryClock) => {
    const raw = Buffer.from(JSON.stringify(run));

    return Effect.runPromise(
      replayPullNSaveOrdinary(
        {
          day,
          runId: run.runId,
          closureSha256: hash(raw),
          ordinaryClock: inputClock,
        },
        raw,
      ),
    );
  };

  return { run, replay };
}

test("replays the winning Pull-N-Save run against its accepted membership and independent clock", async () => {
  const { run, replay } = await archivedRun();
  const candidate = await replay();

  expect(candidate.ordinaryClock).toEqual(run.ordinaryClock);
  expect(candidate.documents).toBe(3);
  expect(candidate.yards).toHaveLength(8);
  expect(candidate.vehicles).toHaveLength(run.accepted.vehicles);
  expect(candidate.accounting.recordsExcluded).toBe(2);
});

test("rejects mismatched publication clocks, attempted sends after commit and altered accepted membership", async () => {
  const { run, replay } = await archivedRun();
  await expect(replay({ ...run.ordinaryClock, publishedAt: 0 })).rejects.toThrow(
    "selected accepted ordinary run",
  );
  const first = run.chunks[0]?.responses[0];

  if (!first) throw Error("Fixture has no first physical response.");
  const original = first.finishedAt;
  first.finishedAt = run.ordinaryClock.commitStartedAt + 1;
  await expect(replay()).rejects.toThrow("physical response is out of order");
  first.finishedAt = original;
  run.accepted.rosterSha256 = "c".repeat(64);
  await expect(replay()).rejects.toThrow("differs from the accepted ordinary cursor");
});
