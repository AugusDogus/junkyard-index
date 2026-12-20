import { expect, test } from "bun:test";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { Effect, TestClock, TestContext } from "effect";
import { streamByotInventory } from "./byot-connector";
import {
  BYOT_CHUNK_REQUESTS,
  BYOT_MAX_RUN_MS,
  ByotCursor,
  byotRequestsSent,
} from "./byot-cursor";
import { BYOT_ARRIVALS_URL, byotSearchUrl } from "./byot-directory";
import { BYOT_YARDS } from "./byot-configuration";
import { loadByotFailedAttemptCursor } from "./byot-history";
import { ByotResult } from "./byot-result";
import {
  byotFixtureFeeds,
  byotTerminal,
  byotValue,
} from "./byot-test-fixtures";

const hour = 3_600_000;
// 08:00 UTC, one hour into the November 16 ingestion day.
const startedAt = Date.UTC(2026, 10, 16, 8);
const published = byotTerminal(0, Date.UTC(2026, 10, 15, 8));
const empty = JSON.stringify({
  search_id: null,
  data: { availableVehicles: [], compatibleVehicles: [] },
});

/** The last checkpoint of an attempt that sent one full chunk, on the wire. */
async function failedAttempt(previous = published, at = startedAt) {
  const result = await Effect.runPromise(
    streamByotInventory({
      startCursor: ByotCursor.initial(),
      previousCursor: previous,
      now: at,
      maxPages: BYOT_CHUNK_REQUESTS,
      readPage: (url, code) =>
        Effect.succeed(
          url === BYOT_ARRIVALS_URL
            ? JSON.stringify(byotFixtureFeeds[code] ?? [])
            : empty,
        ),
      onBatch: () => Effect.void,
    }),
  );
  return {
    cursor: result.cursor,
    wire: byotValue(ByotCursor.serialize(result.cursor)),
  };
}

/** Runs one chunk that records each request and lists nothing. */
function chunk(
  options: Pick<
    Parameters<typeof streamByotInventory>[0],
    "startCursor" | "previousCursor" | "failedAttemptCursor" | "now"
  >,
  requests: string[] = [],
) {
  return Effect.runPromise(
    Effect.either(
      streamByotInventory({
        ...options,
        maxPages: BYOT_CHUNK_REQUESTS,
        readPage: (url, code) =>
          Effect.sync(() => {
            requests.push(url);
            return url === BYOT_ARRIVALS_URL
              ? JSON.stringify(byotFixtureFeeds[code] ?? [])
              : empty;
          }),
        onBatch: () => Effect.void,
      }),
    ),
  );
}

test("a retry continues a failed attempt from its last checkpoint when the same day's sweep can still finish in time", async () => {
  const failed = await failedAttempt();
  if (failed.cursor.phase !== "search") throw new Error("Missing sweep");
  const retryAt = startedAt + 2 * hour;
  const requests: string[] = [];
  const retried = await chunk(
    {
      startCursor: ByotCursor.initial(),
      previousCursor: published,
      failedAttemptCursor: failed.wire,
      now: retryAt,
    },
    requests,
  );
  if (retried._tag === "Left") throw new Error(retried.left.message);
  // The first request is the failed attempt's next search, not a yard feed.
  const nextYard = BYOT_YARDS[failed.cursor.progress % BYOT_YARDS.length];
  if (!nextYard) throw new Error("Missing yard");
  expect(requests[0]).toBe(
    byotSearchUrl(
      nextYard.code,
      Math.floor(failed.cursor.progress / BYOT_YARDS.length),
    ),
  );
  expect(requests).not.toContain(BYOT_ARRIVALS_URL);
  // Evidence keeps the failed attempt's start; pace restarts at the retry.
  expect(retried.right.cursor).toMatchObject({
    phase: "search",
    startedAt,
    progress: failed.cursor.progress + BYOT_CHUNK_REQUESTS,
    paceFrom: { at: retryAt, sent: BYOT_CHUNK_REQUESTS },
  });
});

/** Runs one chunk whose requests each spend `requestMs` of active clock time. */
function timedChunk(
  options: Pick<
    Parameters<typeof streamByotInventory>[0],
    "startCursor" | "previousCursor" | "failedAttemptCursor" | "now"
  >,
  requestMs: number,
  requests: string[] = [],
) {
  return Effect.runPromise(
    Effect.either(
      streamByotInventory({
        ...options,
        maxPages: BYOT_CHUNK_REQUESTS,
        readPage: (url, code) =>
          TestClock.adjust(`${requestMs} millis`).pipe(
            Effect.map(() => {
              requests.push(url);
              return url === BYOT_ARRIVALS_URL
                ? JSON.stringify(byotFixtureFeeds[code] ?? [])
                : empty;
            }),
          ),
        onBatch: () => Effect.void,
      }).pipe(Effect.provide(TestContext.TestContext)),
    ),
  );
}

test("a chunk fails before sending when the attempt's active request pace cannot finish inside the run limit", async () => {
  // 10 s per request hits the chunk start window after 18 requests per chunk;
  // four chunks accumulate 72 requests in 720 s of active time (10.0 s each).
  let slowCursor: ByotCursor = ByotCursor.initial();
  let wall = startedAt;
  while (
    slowCursor.phase === "initial" ||
    ((slowCursor.phase === "arrivals" || slowCursor.phase === "search") &&
      byotRequestsSent(slowCursor) < BYOT_CHUNK_REQUESTS)
  ) {
    const step = await timedChunk(
      { startCursor: slowCursor, previousCursor: published, now: wall },
      10_000,
    );
    if (step._tag === "Left") throw new Error(step.left.message);
    slowCursor = step.right.cursor;
    wall += step.right.pagesProcessed * 10_000;
  }
  const sent: string[] = [];
  const slow = await timedChunk(
    { startCursor: slowCursor, now: wall },
    10_000,
    sent,
  );
  expect(slow._tag).toBe("Left");
  expect(sent).toEqual([]);
  if (slow._tag === "Left") {
    expect(slow.left.message).toContain("observed 10.0 s per request");
    expect(slow.left.message).toContain("published inventory is unchanged");
  }
  // A retry via ByotCursor.resume resets active pace so recovery is not poisoned.
  const slowWire = byotValue(ByotCursor.serialize(slowCursor));
  const resumedRequests: string[] = [];
  const resumed = await timedChunk(
    {
      startCursor: ByotCursor.initial(),
      previousCursor: published,
      failedAttemptCursor: slowWire,
      now: startedAt + hour,
    },
    2_500,
    resumedRequests,
  );
  expect(resumed._tag).toBe("Right");
  expect(resumedRequests).toHaveLength(BYOT_CHUNK_REQUESTS);
  if (resumed._tag === "Right") {
    expect(resumed.right.cursor).toMatchObject({
      phase: "search",
      startedAt,
      paceFrom: {
        at: startedAt + hour,
        sent:
          slowCursor.phase === "arrivals" || slowCursor.phase === "search"
            ? byotRequestsSent(slowCursor)
            : 0,
        workMs: BYOT_CHUNK_REQUESTS * 2_500,
      },
    });
  }
  // Fast active requests (2.7 s each) continue cleanly on the next chunk.
  const steadyStart = await timedChunk(
    {
      startCursor: ByotCursor.initial(),
      previousCursor: published,
      now: startedAt,
    },
    2_700,
  );
  if (steadyStart._tag === "Left") throw new Error(steadyStart.left.message);
  const requests: string[] = [];
  const steady = await timedChunk(
    {
      startCursor: steadyStart.right.cursor,
      now: startedAt + BYOT_CHUNK_REQUESTS * 2_700,
    },
    2_700,
    requests,
  );
  expect(steady._tag).toBe("Right");
  expect(requests).toHaveLength(BYOT_CHUNK_REQUESTS);
});

test("idle scheduler queue wait between chunks does not inflate observed request pace or self-poison retries", async () => {
  // 3 chunks = 192 fast requests at 2.5 s each (480 s active work).
  let cursor: ByotCursor = ByotCursor.initial();
  let wall = startedAt;
  for (let i = 0; i < 3; i++) {
    const step = await timedChunk(
      { startCursor: cursor, previousCursor: published, now: wall },
      2_500,
    );
    if (step._tag === "Left") throw new Error(step.left.message);
    cursor = step.right.cursor;
    wall += step.right.pagesProcessed * 2_500;
  }
  if (cursor.phase !== "search") throw new Error("Expected search checkpoint");
  expect(byotRequestsSent(cursor)).toBe(192);
  // Six hours of idle scheduler queue wait between passes (e.g. sharing the
  // large-source lane with sibling multi-pass providers).
  // At 2.5 s/req active pace, 6,503 remaining requests take ~4.52 h and finish
  // at startedAt + ~10.65 h, well inside the 18-hour daily run window.
  const afterQueueWait = wall + 6 * hour;
  const requests: string[] = [];
  const resumed = await timedChunk(
    { startCursor: cursor, now: afterQueueWait },
    2_500,
    requests,
  );
  expect(resumed._tag).toBe("Right");
  expect(requests).toHaveLength(BYOT_CHUNK_REQUESTS);
  if (resumed._tag === "Right") {
    expect(resumed.right.cursor).toMatchObject({
      phase: "search",
      startedAt,
      paceFrom: { at: startedAt, sent: 0, workMs: 256 * 2_500 },
    });
    // Another 30-minute idle queue wait also continues without spiraling.
    const nextRequests: string[] = [];
    const next = await timedChunk(
      {
        startCursor: resumed.right.cursor,
        now: afterQueueWait + 64 * 2_500 + 30 * 60_000,
      },
      2_500,
      nextRequests,
    );
    expect(next._tag).toBe("Right");
    expect(nextRequests).toHaveLength(BYOT_CHUNK_REQUESTS);
  }
  // If idle wait is so long that even the true 2.5 s/req pace cannot finish
  // before the 18-hour limit (14h wait + 4.52h remaining > 18h), fail truthfully
  // with the active pace rather than a bogus wall-clock division.
  const tooLateSent: string[] = [];
  const tooLate = await timedChunk(
    { startCursor: cursor, now: wall + 14 * hour },
    2_500,
    tooLateSent,
  );
  expect(tooLate._tag).toBe("Left");
  expect(tooLateSent).toEqual([]);
  if (tooLate._tag === "Left") {
    expect(tooLate.left.message).toContain("observed 2.5 s per request");
    expect(tooLate.left.message).toContain("18-hour limit");
  }
});

test("legacy checkpoints without workMs skip wall-clock projection and begin active pace tracking", async () => {
  const first = await timedChunk(
    {
      startCursor: ByotCursor.initial(),
      previousCursor: published,
      now: startedAt,
    },
    2_500,
  );
  if (first._tag === "Left" || first.right.cursor.phase !== "search")
    throw new Error("Expected search checkpoint");
  const legacy = byotValue(
    ByotCursor.checkpoint({
      ...first.right.cursor,
      paceFrom: { at: startedAt, sent: 0 },
    }),
  );
  const requests: string[] = [];
  const resumed = await timedChunk(
    { startCursor: legacy, now: startedAt + 2 * hour },
    2_500,
    requests,
  );
  expect(resumed._tag).toBe("Right");
  expect(requests).toHaveLength(BYOT_CHUNK_REQUESTS);
  if (resumed._tag === "Right") {
    expect(resumed.right.cursor).toMatchObject({
      phase: "search",
      paceFrom: {
        at: startedAt + 2 * hour,
        sent: BYOT_CHUNK_REQUESTS,
        workMs: BYOT_CHUNK_REQUESTS * 2_500,
      },
    });
  }
});

test("a failing request that pauses a chunk does not inflate active request work time", async () => {
  let calls = 0;
  const result = await Effect.runPromise(
    streamByotInventory({
      startCursor: ByotCursor.initial(),
      previousCursor: published,
      now: startedAt,
      maxPages: BYOT_CHUNK_REQUESTS,
      readPage: (_url, code) =>
        Effect.suspend(() => {
          calls += 1;
          return calls === 5
            ? TestClock.adjust("40 seconds").pipe(
                Effect.flatMap(() =>
                  Effect.fail(
                    ByotResult.error("fixture", "HTTP429 Retry-After: 60"),
                  ),
                ),
              )
            : TestClock.adjust("2500 millis").pipe(
                Effect.as(JSON.stringify(byotFixtureFeeds[code] ?? [])),
              );
        }),
      onBatch: () => Effect.void,
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(result.status).toBe("paused");
  expect(result.pagesProcessed).toBe(4);
  expect(result.cursor).toMatchObject({
    phase: "arrivals",
    paceFrom: { at: startedAt, sent: 0, workMs: 4 * 2_500 },
  });
  // A checkpoint claiming active work without any completed requests is invalid.
  const begin = byotValue(ByotCursor.begin(published, startedAt));
  if (begin.phase !== "arrivals") throw new Error("Expected arrivals cursor");
  expect(
    ByotCursor.checkpoint({
      ...begin,
      paceFrom: { at: startedAt, sent: 0, workMs: 1_000 },
    }).ok,
  ).toBe(false);
});

test("a retry starts a fresh sweep when the failed attempt cannot be resumed", async () => {
  const failed = await failedAttempt();
  const fresh = (wire: string, previous: ByotCursor | null, now: number) => {
    const resumption = ByotCursor.resume(wire, previous, now);
    expect(resumption.kind).toBe("fresh");
    return resumption.kind === "fresh" ? resumption.reason : "";
  };
  // Its remaining requests would end after the 18-hour limit.
  expect(fresh(failed.wire, published, startedAt + 14 * hour)).toContain(
    "18-hour limit",
  );
  // A later ingestion day sweeps again.
  const lateNight = await failedAttempt(published, Date.UTC(2026, 10, 17, 5));
  expect(
    fresh(lateNight.wire, published, Date.UTC(2026, 10, 17, 7, 30)),
  ).toContain("ingestion day");
  // It began from a different publication than the latest one.
  expect(
    fresh(
      failed.wire,
      byotTerminal(500, Date.UTC(2026, 10, 15, 8)),
      startedAt + hour,
    ),
  ).toContain("latest publication");
  expect(fresh(failed.wire, null, startedAt + hour)).toContain(
    "latest publication",
  );
  // A terminal or unreadable checkpoint holds no sweep to continue.
  expect(
    fresh(byotValue(ByotCursor.serialize(published)), published, startedAt),
  ).toContain("complete");
  expect(fresh("{", published, startedAt + hour)).toContain("checkpoint");
  // A failure after every search re-crawls, since a fresh crawl can change
  // data that failed snapshot validation.
  const begin = byotValue(ByotCursor.begin(published, startedAt));
  if (begin.phase !== "arrivals") throw new Error("Missing daily cursor");
  const swept = byotTerminal(0, startedAt, begin.cache);
  if (swept.phase !== "complete") throw new Error("Missing swept cursor");
  const ready = byotValue(
    ByotCursor.checkpoint({
      ...begin,
      phase: "ready",
      cache: swept.cache,
      feeds: BYOT_YARDS.map((yard) => byotFixtureFeeds[yard.code] ?? []),
    }),
  );
  expect(
    fresh(byotValue(ByotCursor.serialize(ready)), published, startedAt + hour),
  ).toContain("ready");
});

test("the newest failed BYOT run's checkpoint is offered for resumption, skipping failed runs that saved none, until a run succeeded", async () => {
  const client = createClient({ url: ":memory:" });
  const database = drizzle(client);
  const at = 10 * hour;
  try {
    await client.execute(
      "create table ingestion_source_run (id text primary key, run_id text, source text, status text, started_at integer, start_cursor text, next_cursor text)",
    );
    // The durable framework inserts each run with its start cursor as next.
    const initial = byotValue(ByotCursor.serialize(ByotCursor.initial()));
    expect(await loadByotFailedAttemptCursor(database, at)).toBeNull();
    const insert = (
      runId: string,
      source: string,
      status: string,
      startedAt: number,
      cursor: string | null,
    ) =>
      client.execute({
        sql: "insert into ingestion_source_run values (?, ?, ?, ?, ?, ?, ?)",
        args: [
          `${runId}-${source}`,
          runId,
          source,
          status,
          startedAt,
          initial,
          cursor,
        ],
      });
    await insert("published", "byot", "success", 5 * hour, "published");
    await insert("failed", "byot", "error", 6 * hour, "failed");
    await insert("current", "byot", "running", 9 * hour, "current");
    await insert("other", "pyp", "error", 9 * hour, "other");
    expect(await loadByotFailedAttemptCursor(database, at)).toBe("failed");
    await client.execute(
      "update ingestion_source_run set status = 'partial' where run_id = 'failed'",
    );
    expect(await loadByotFailedAttemptCursor(database, at)).toBe("failed");
    // A retry that failed before its first checkpoint saved only the initial
    // cursor, or none, so the checkpoint before it is still the latest.
    await insert("unstarted", "byot", "error", 7 * hour, initial);
    await insert("unsaved", "byot", "error", 8 * hour, null);
    expect(await loadByotFailedAttemptCursor(database, at)).toBe("failed");
    // A checkpoint from a run that began before the run limit cannot finish.
    expect(
      await loadByotFailedAttemptCursor(
        database,
        6 * hour + BYOT_MAX_RUN_MS + 1,
      ),
    ).toBeNull();
    await insert("rejected", "byot", "success", 6.5 * hour, "rejected");
    expect(await loadByotFailedAttemptCursor(database, at)).toBeNull();
  } finally {
    client.close();
  }
});
