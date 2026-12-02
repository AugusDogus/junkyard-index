import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { drizzle } from "drizzle-orm/libsql";
import { Effect } from "effect";
import { z } from "zod";
import { createDurableIngestionRepository } from "./durable-ingestion-repository";
import {
  createTestClient,
  TEST_SCHEMA,
} from "./durable-ingestion-test-fixtures";
import { IngestionSnapshotStore } from "./ingestion-snapshot-store";
import { currentPullapartRelay, withPullapartRelay } from "./pullapart-relay";
import {
  fetchPullapartLocations,
  fetchPullapartVehicleImage,
} from "./pullapart-client";

const savedFetch = globalThis.fetch;
const savedEnv = [
  "PULLAPART_PAIRED_DAY",
  "PULLAPART_PAIRED_WORKER_RUN_ID",
  "CRAWL_BUDGET_ORIGIN",
  "CRAWL_BUDGET_VERCEL_KEY",
].map((key) => [key, process.env[key]] as const);
afterEach(() => {
  globalThis.fetch = savedFetch;
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
const sha = (bytes: string | Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
const endpoint =
  "https://junkyard-index-rewrite-crawlbu-fixture.augusdogus.workers.dev";
const directory =
  "https://externalinterchangeservice.pullapart.com/interchange/GetLocations";
const originKey = "a".repeat(64);
const owner = { locationId: 0, makeId: 0 };
function setup() {
  const day = new Date().toISOString().slice(0, 10);
  const pair = {
    day,
    workerRunId: crypto.randomUUID(),
    ordinaryRunId: crypto.randomUUID(),
  };
  const workflowRunId = "wrun_fixture";
  const run = {
    id: pair.ordinaryRunId,
    source: "pullapart",
    stage: "sources",
    status: "running",
    activeSlot: 1,
    startedAt: new Date(),
    workflowRunId,
    scheduleKey: day,
  };
  process.env.PULLAPART_PAIRED_DAY = day;
  process.env.PULLAPART_PAIRED_WORKER_RUN_ID = pair.workerRunId;
  process.env.CRAWL_BUDGET_ORIGIN = endpoint;
  process.env.CRAWL_BUDGET_VERCEL_KEY = originKey;
  return {
    pair,
    run,
    workflowRunId,
    work: <T>(f: () => Promise<T>) =>
      withPullapartRelay(pair, owner, workflowRunId, run, f),
  };
}

const demandSchema = z.object({
  day: z.string(),
  source: z.literal("pullapart"),
  ordinaryRunId: z.string(),
  workerRunId: z.string(),
  workflowRunId: z.string(),
  requestHash: z.string(),
  checkpoint: z.object({ locationId: z.number(), makeId: z.number() }),
  locator: z.object({ kind: z.string() }),
});
function mockRelay(reply: (d: z.infer<typeof demandSchema>) => Response) {
  const seen: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(String(input));
      expect(String(input)).toBe(endpoint + "/v1/vercel/pullapart/document");
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe(
        "Bearer " + originKey,
      );
      if (typeof init?.body !== "string")
        throw Error("Missing ordinary demand");
      return reply(demandSchema.parse(JSON.parse(init.body)));
    },
    savedFetch,
  );
  return seen;
}
function receipt(
  d: z.infer<typeof demandSchema>,
  worker: string,
  url: string,
  bytes: Buffer,
  status = 200,
) {
  return new Response(new Uint8Array(bytes), {
    headers: {
      "content-type": "application/json",
      "content-length": String(bytes.length),
      "x-joint-day": d.day,
      "x-joint-source": "pullapart",
      "x-joint-ordinary-run": d.ordinaryRunId,
      "x-joint-workflow-run": d.workflowRunId,
      "x-joint-worker-run": worker,
      "x-joint-attempt": crypto.randomUUID(),
      "x-joint-native-status": String(status),
      "x-joint-observed-at": new Date().toISOString(),
      "x-joint-sha256": sha(bytes),
      "x-joint-request-sha256": d.requestHash,
      "x-joint-target-sha256": sha(url),
    },
  });
}

test("scheduled PAP enrollment survives replay at 0:0 and remains attached after a checkpoint", async () => {
  const { pair } = setup();
  const { client, cleanup } = createTestClient();
  try {
    await client.executeMultiple(TEST_SCHEMA);
    const repo = createDurableIngestionRepository(
      drizzle(client),
      client,
      IngestionSnapshotStore.memory(),
    );
    const wakeup = await repo.prepareWakeup(new Date(pair.day + "T08:00:00Z"), [
      "pullapart",
    ]);
    if (wakeup.status !== "active" || !wakeup.runs[0])
      throw Error("Missing scheduled ordinary run");
    const runId = wakeup.runs[0].runId;
    const initial = { source: "pullapart" as const, ...owner };
    const recovered = await repo.getCheckpoint({
      runId,
      requestedCursor: initial,
    });
    const bound = { ...initial, pair: { ...pair, ordinaryRunId: runId } };
    expect(recovered?.cursor).toEqual(bound);
    delete process.env.PULLAPART_PAIRED_DAY;
    delete process.env.PULLAPART_PAIRED_WORKER_RUN_ID;
    const next = { ...bound, locationId: 3, makeId: 7 };
    await repo.checkpointChunk({
      runId,
      requestedCursor: bound,
      fetched: {
        cursor: next,
        status: "paused",
        pagesProcessed: 1,
        vehiclesProcessed: 0,
        uniqueVehicles: 0,
        duplicateVehicles: 0,
        rejectedVehicles: 0,
        errors: [],
        vehicles: [],
        yards: [],
      },
    });
    expect(
      (await repo.getCheckpoint({ runId, requestedCursor: initial }))?.cursor,
    ).toEqual(next);
  } finally {
    cleanup();
  }
});

test("concurrent callers only poll the private relay and preserve optional 404 semantics", async () => {
  const { pair, work } = setup();
  let n = 0;
  const seen = mockRelay((d) => {
    expect(d.checkpoint).toEqual(owner);
    expect(d.workerRunId).toBe(pair.workerRunId);
    if (d.locator.kind === "locations") {
      expect(d.requestHash).toBe(
        sha(
          JSON.stringify([
            "pullapart/v1",
            pair.day,
            "locations",
            null,
            "GET",
            directory,
            null,
          ]),
        ),
      );
      if (++n === 1) return new Response(null, { status: 202 });
      return receipt(d, pair.workerRunId, directory, Buffer.from("[]"));
    }
    return receipt(
      d,
      pair.workerRunId,
      "https://imageservice.pullapart.com/img/retrieveimage/?locID=3&ticketID=7&lineID=9&programID=35&imageIndex=1",
      Buffer.alloc(0),
      404,
    );
  });
  const result = await work(() =>
    Promise.all([
      Effect.runPromise(fetchPullapartLocations()),
      Effect.runPromise(fetchPullapartLocations()),
      Effect.runPromise(
        fetchPullapartVehicleImage({ locationId: 3, ticketId: 7, lineId: 9 }),
      ),
    ]),
  );
  expect(result).toEqual([[], [], null]);
  expect(seen).toHaveLength(4);
});

test("a changed owner, expired day or disabled paired deployment preserves the original run", async () => {
  const { pair, run, workflowRunId, work } = setup();
  const seen = mockRelay(() => new Response(null, { status: 409 }));
  expect(
    await Effect.runPromise(Effect.isFailure(fetchPullapartLocations())),
  ).toBe(true);
  for (const changed of [
    { ...run, workflowRunId: "wrun_other" },
    { ...run, id: crypto.randomUUID() },
    { ...run, startedAt: new Date(0) },
  ]) {
    await expect(
      withPullapartRelay(pair, owner, workflowRunId, changed, () =>
        Effect.runPromise(fetchPullapartLocations()),
      ),
    ).rejects.toThrow("checkpoint");
  }
  delete process.env.PULLAPART_PAIRED_DAY;
  delete process.env.PULLAPART_PAIRED_WORKER_RUN_ID;
  await expect(
    work(() => Effect.runPromise(fetchPullapartLocations())),
  ).rejects.toThrow("checkpoint");
  expect(seen).toHaveLength(0);
});

test("fenced, misattributed, truncated, malformed and oversized private replies fail closed", async () => {
  const { pair, work } = setup();
  for (const corrupt of [
    "fenced",
    "wrong worker",
    "wrong attempt",
    "target",
    "request",
    "day",
    "time",
    "length",
    "digest",
    "malformed",
    "oversize",
    "required 404",
  ]) {
    const seen = mockRelay((d) => {
      if (corrupt === "fenced") return new Response(null, { status: 409 });
      const r = receipt(
        d,
        pair.workerRunId,
        directory,
        corrupt === "malformed" ? Buffer.from([255]) : Buffer.from("[]"),
      );
      const fields: Record<string, [string, string]> = {
        "wrong worker": ["x-joint-worker-run", crypto.randomUUID()],
        "wrong attempt": ["x-joint-attempt", "invalid"],
        target: ["x-joint-target-sha256", sha("bad")],
        request: ["x-joint-request-sha256", sha("bad")],
        day: ["x-joint-day", "2000-01-01"],
        time: ["x-joint-observed-at", "invalid"],
        length: ["content-length", "1"],
        digest: ["x-joint-sha256", sha("bad")],
        oversize: ["content-length", "8388609"],
        "required 404": ["x-joint-native-status", "404"],
      };
      const entry = fields[corrupt];
      if (entry) r.headers.set(...entry);
      return r;
    });
    expect(
      await work(() =>
        Effect.runPromise(Effect.isFailure(fetchPullapartLocations())),
      ),
    ).toBe(true);
    expect(seen).toHaveLength(1);
  }
});

test("aborting a pending joint demand stops the private poll", async () => {
  const { work } = setup();
  const seen = mockRelay(() => new Response(null, { status: 202 }));
  await expect(
    work(async () => {
      const dispatch = currentPullapartRelay();
      if (!dispatch) throw Error("missing relay");
      await dispatch(directory, { signal: AbortSignal.timeout(40) });
    }),
  ).rejects.toThrow();
  expect(seen).toHaveLength(1);
});
