import { expect, test } from "bun:test";
import { INGESTION_SOURCES } from "../../src/lib/ingestion-source";
import { createIngestionContainerHandler } from "./server";

test("health endpoint advertises all 94 production ingestion sources", async () => {
  const handler = createIngestionContainerHandler({ secret: "test-secret" });
  const res = await handler(new Request("http://container/health"));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ready: true, sources: 94 });
  expect(INGESTION_SOURCES.length).toBe(94);
});

test("chunk endpoint enforces bearer auth and dispatches cleanly with terminal verification", async () => {
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: (async (cursor: Record<string, unknown>) => ({
      cursor: { ...cursor, done: true },
      status: "complete",
      pagesProcessed: 1,
      vehiclesProcessed: 2,
      uniqueVehicles: 2,
      duplicateVehicles: 0,
      rejectedVehicles: 0,
      errors: [],
      vehicles: [],
      yards: [],
      observedVins: [],
    })) as never,
  });

  const unauth = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      body: JSON.stringify({ source: "aero", day: "2026-12-11", runId: "r1" }),
    }),
  );
  expect(unauth.status).toBe(401);

  const ok = await handler(
    new Request("http://container/crawl/chunk", {
      method: "POST",
      headers: {
        authorization: "Bearer test-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({ source: "row52", day: "2026-12-11", runId: "r1" }),
    }),
  );
  expect(ok.status).toBe(200);
  const body = (await ok.json()) as { source: string; status: string; terminal: boolean };
  expect(body.source).toBe("row52");
  expect(body.status).toBe("complete");
  expect(body.terminal).toBe(true);
});

test("the shared container dispatches army and partsgalore through the universal handoff", async () => {
  let calls = 0;
  const handler = createIngestionContainerHandler({
    secret: "test-secret",
    fetcher: async () => {
      calls++;
      throw new Error("Unexpected dispatch");
    },
  });
  for (const source of ["army", "partsgalore"]) {
    const response = await handler(
      new Request("http://container/crawl/chunk", {
        method: "POST",
        headers: { authorization: "Bearer test-secret" },
        body: JSON.stringify({ source, day: "2026-12-12", runId: "universal" }),
      }),
    );
    expect(response.status).toBe(500);
  }
  expect(calls).toBe(2);
});
