import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { Effect } from "effect";
import { z } from "zod";
import { streamAlshnedInventoryWithRequestGate } from "./alshned-connector";
import { AlshnedCursor } from "./alshned-cursor";
import { ALSHNED_CATALOG, ALSHNED_CONTACT } from "./alshned-parser";
import { alshnedFixture } from "./alshned-test-fixtures";

test("binds discovery and resumed ordinals to one durable run and never falls through to the origin", async () => {
  const stored = {
    mode: process.env.BRISTOL_CRAWL_MODE,
    origin: process.env.CRAWL_BUDGET_ORIGIN,
    key: process.env.CRAWL_BUDGET_VERCEL_KEY,
  };
  const original = globalThis.fetch;
  const worker =
    "https://junkyard-index-rewrite-crawlbu-test.augusdogus.workers.dev";
  const run = { day: "2026-11-30", runId: randomUUID() };
  const demands: { ordinal: number; url: string }[] = [];
  let broken = false;
  const captures = new Map([
    [ALSHNED_CONTACT, alshnedFixture("contact")],
    [ALSHNED_CATALOG, alshnedFixture("opening-collection")],
    [ALSHNED_CATALOG + "?page=2", alshnedFixture("opening-page2")],
  ]);
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const d = z
        .object({
          day: z.literal(run.day),
          runId: z.literal(run.runId),
          ordinal: z.number().int(),
          url: z.string(),
        })
        .parse(await request.json());
      demands.push({ ordinal: d.ordinal, url: d.url });
      if (broken) return new Response(null, { status: 409 });
      const bytes = Buffer.from(captures.get(d.url) ?? "");
      return new Response(bytes, {
        headers: {
          "content-type": "text/html",
          "content-length": String(bytes.length),
          "x-bristol-run": run.runId,
          "x-bristol-day": run.day,
          "x-bristol-ordinal": String(d.ordinal),
          "x-bristol-url": d.url,
          "x-bristol-attempt": randomUUID(),
          "x-bristol-sha256": createHash("sha256").update(bytes).digest("hex"),
        },
      });
    },
  });
  const chunk = (
    cursor?: AlshnedCursor,
    durableRun: { day: string; runId: string } | undefined = run,
  ) =>
    Effect.runPromise(
      streamAlshnedInventoryWithRequestGate(
        {
          startCursor: cursor,
          durableRun,
          maxPages: 1,
          onBatch: () => Effect.die("Premature publication"),
        },
        (effect) => effect,
      ),
    );
  try {
    process.env.BRISTOL_CRAWL_MODE = "paired";
    process.env.CRAWL_BUDGET_ORIGIN = worker;
    process.env.CRAWL_BUDGET_VERCEL_KEY = "a".repeat(64);
    globalThis.fetch = Object.assign(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        expect(String(url)).toBe(worker + "/v1/vercel/bristol/document");
        return original(server.url, init);
      },
      { preconnect: original.preconnect },
    );
    const first = await chunk();
    if (first.cursor.phase !== "catalog")
      throw new Error("Missing owner checkpoint");
    const saved = AlshnedCursor.parse(JSON.parse(JSON.stringify(first.cursor)));
    expect(first.cursor.transport).toEqual({ ...run, mode: "paired" });
    const second = await chunk(saved);
    // Simulate lost checkpoint acknowledgement after the accepted second demand.
    expect((await chunk(saved)).cursor).toEqual(second.cursor);
    broken = true;
    await expect(chunk(second.cursor)).rejects.toThrow("HTTP 409");
    broken = false;
    expect((await chunk(second.cursor)).cursor.phase).toBe("details");
    await expect(chunk(saved, { ...run, runId: randomUUID() })).rejects.toThrow(
      "transport does not match",
    );
    await expect(chunk(saved, { ...run, day: "2026-12-01" })).rejects.toThrow(
      "transport does not match",
    );
    process.env.BRISTOL_CRAWL_MODE = "fallback";
    await expect(chunk(saved)).rejects.toThrow("transport does not match");
    delete process.env.BRISTOL_CRAWL_MODE;
    await expect(chunk(saved)).rejects.toThrow("transport does not match");
    expect(demands.map((d) => d.ordinal)).toEqual([0, 1, 1, 2, 2]);
    expect(demands.map((d) => d.url)).toEqual([
      ALSHNED_CONTACT,
      ALSHNED_CATALOG,
      ALSHNED_CATALOG,
      ALSHNED_CATALOG + "?page=2",
      ALSHNED_CATALOG + "?page=2",
    ]);
  } finally {
    globalThis.fetch = original;
    for (const [key, value] of Object.entries({
      BRISTOL_CRAWL_MODE: stored.mode,
      CRAWL_BUDGET_ORIGIN: stored.origin,
      CRAWL_BUDGET_VERCEL_KEY: stored.key,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await server.stop(true);
  }
});
