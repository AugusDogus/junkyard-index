import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
} from "./provider-chunk-clock";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { armyOrdinaryCapture, selectedArmyCatalog } from "./army-ordinary";
import { streamArmyInventoryWithRequestGate } from "./army-connector";
import { armyTestPage, armyTestRecord } from "./army-test-fixtures";

const originalFetch = globalThis.fetch;
const before = { ...process.env };
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of [
    "VERCEL_ENV",
    "ARMY_ORDINARY_DAY",
    "CRAWL_BUDGET_ORIGIN",
    "CRAWL_BUDGET_VERCEL_KEY",
  ]) {
    if (before[key] === undefined) delete process.env[key];
    else process.env[key] = before[key];
  }
});

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const html = armyTestPage();
function fixture() {
  const day = new Date().toISOString().slice(0, 10);
  const origin =
    "https://junkyard-index-rewrite-crawlbu-fixture.augusdogus.workers.dev";
  Object.assign(process.env, {
    VERCEL_ENV: "production",
    ARMY_ORDINARY_DAY: day,
    CRAWL_BUDGET_ORIGIN: origin,
    CRAWL_BUDGET_VERCEL_KEY: "a".repeat(64),
  });
  const id = crypto.randomUUID();
  const run = {
    id,
    source: "army",
    scheduleKey: day,
    workflowRunId: "workflow",
    activeSlot: 1,
    status: "running",
  };
  const step = { runId: id, stepId: "chunk", attempt: 1 };
  const h = hash("army/v1/" + day);
  const attempt = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  const headers = {
    "content-type": "text/html",
    "x-army-run": id,
    "x-army-day": day,
    "x-army-attempt": attempt,
    "x-army-sent-at": String(Date.now()),
    "x-army-received-at": String(Date.now()),
    "x-army-finished-at": String(Date.now()),
    "x-army-sha256": hash(html),
  };
  const paths: string[] = [];
  const intercept = (
    reply: (path: string) => Response,
    expectedRun: string = id,
  ) => {
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const target = new URL(String(input));
        expect(target.origin).toBe(origin);
        expect(init?.redirect).toBe("error");
        expect(init?.body).toBe(JSON.stringify({ day, runId: expectedRun }));
        paths.push(target.pathname);
        return reply(target.pathname);
      },
      { preconnect: originalFetch.preconnect },
    );
  };
  return { day, run, step, headers, paths, intercept };
}

test("the ordinary Army parser can recover the original catalog after losing the Worker reply", async () => {
  const f = fixture();
  expect(() => selectedArmyCatalog()).toThrow("scheduled Army");
  f.intercept((path) =>
    path.endsWith("/ordinary")
      ? new Response(null, { status: 409 })
      : new Response(html, { headers: f.headers }),
  );
  const c = armyOrdinaryCapture(f.day, f.run, f.step, "fixture");
  if (!c) throw Error("Selected Army run must use its Worker.");
  const vins: string[] = [];
  const result = await c.run(() =>
    Effect.runPromise(
      streamArmyInventoryWithRequestGate(
        {
          onBatch: (batch) =>
            Effect.sync(() => {
              vins.push(...batch.map((v) => v.vin));
            }),
        },
        (req) => req,
      ),
    ),
  );
  expect(vins).toEqual([armyTestRecord.vin]);
  expect(result.pagesProcessed).toBe(1);
  expect(f.paths).toEqual([
    "/v1/vercel/army/ordinary",
    "/v1/vercel/army/recover",
  ]);
});

test("Army retries only read and reject a mismatching native digest", async () => {
  const f = fixture();
  f.intercept(
    () =>
      new Response(html, {
        headers: { ...f.headers, "x-army-sha256": hash("different") },
      }),
  );
  const c = armyOrdinaryCapture(
    f.day,
    f.run,
    { ...f.step, attempt: 2 },
    "fixture",
  );
  if (!c) throw Error("Selected Army retry must recover.");
  await expect(
    c.run(() =>
      Effect.runPromise(
        streamArmyInventoryWithRequestGate(
          {
            onBatch: () => Effect.die("Invalid catalog reached the parser"),
          },
          (req) => req,
        ),
      ),
    ),
  ).rejects.toThrow();
  expect(f.paths).toEqual(["/v1/vercel/army/recover"]);
});

test("Army holds unscheduled, detached, and foreign source attempts", () => {
  const f = fixture();
  for (const run of [
    { ...f.run, scheduleKey: null },
    { ...f.run, source: "all" },
    { ...f.run, activeSlot: null },
    { ...f.run, workflowRunId: null },
  ])
    expect(() => armyOrdinaryCapture(f.day, run, f.step, "fixture")).toThrow();
  expect(() =>
    armyOrdinaryCapture(
      f.day,
      f.run,
      { ...f.step, runId: crypto.randomUUID() },
      "fixture",
    ),
  ).toThrow();
});

test("the first legacy step only recovers the native Cron's catalog under its daily ID", async () => {
  const f = fixture();
  const nativeId = f.headers["x-army-attempt"];
  f.intercept(
    () =>
      new Response(html, { headers: { ...f.headers, "x-army-run": nativeId } }),
    nativeId,
  );
  const capture = armyOrdinaryCapture(f.day, f.run, f.step, "fixture", "cron");
  if (!capture)
    throw Error("Scheduled Army must use the retained native catalog.");
  const body = await capture.run(async () => selectedArmyCatalog()?.());
  expect(body).toBe(html);
  expect(f.paths).toEqual(["/v1/vercel/army/recover"]);
});

test("a missing native schedule response holds the first legacy step", async () => {
  const f = fixture();
  f.intercept(
    () => new Response(null, { status: 409 }),
    f.headers["x-army-attempt"],
  );
  const capture = armyOrdinaryCapture(f.day, f.run, f.step, "fixture", "cron");
  if (!capture)
    throw Error("Scheduled Army must use the retained native catalog.");
  const result = await capture.run(() =>
    Effect.runPromise(
      Effect.either(
        streamArmyInventoryWithRequestGate(
          { onBatch: () => Effect.die("Missing catalog reached staging") },
          (req) => req,
        ),
      ),
    ),
  );
  expect(result._tag).toBe("Left");
  if (result._tag === "Left")
    expect(ProviderChunkClock.deferralOf(result.left)).toBeInstanceOf(
      ProviderNotReadyDeferred,
    );
  expect(f.paths).toEqual(["/v1/vercel/army/recover"]);
});
