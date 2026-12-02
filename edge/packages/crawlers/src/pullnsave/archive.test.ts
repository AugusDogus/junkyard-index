import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { replayPullNSaveArchive } from "./archive.ts";
import { readPullNSavePage } from "./native.ts";
import { PULLNSAVE_CATALOG, PULLNSAVE_SELECTOR } from "./yard.ts";

const fixture = (name: string) =>
  Bun.file(
    new URL(`../../../../../src/server/ingestion/fixtures/pullnsave-${name}`, import.meta.url),
  ).text();

const digest = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");
const encode = (raw: string) => new TextEncoder().encode(raw);

async function sampleArchive() {
  const list = await fixture("yard-list.html");
  const first = await fixture("search-page1.json");
  const mixed = await fixture("search-mixed-yards.json");

  const manifest = {
    source: "pullnsave",
    runId: "30000000-0000-4000-8000-000000000001",
    startedAt: Date.parse("2026-12-01T06:50:40.501Z"),
    responses: new Array<{
      url: string;
      method: "GET" | "POST";
      requestBody: string | null;
      status: number;
      bytes: number;
      sha256: string;
    }>(),
  };

  const bodies = new Map<string, Uint8Array>();

  const add = (raw: string, page?: number) => {
    const body = encode(raw);
    const sha256 = digest(body);
    bodies.set(sha256, body);
    manifest.responses.push({
      url: page === undefined ? PULLNSAVE_SELECTOR : PULLNSAVE_CATALOG,
      method: page === undefined ? "GET" : "POST",
      requestBody: page === undefined ? null : JSON.stringify({ pageNumber: page, pageSize: 100 }),
      status: 200,
      bytes: body.length,
      sha256,
    });
  };

  const replay = (pin?: string) => {
    const raw = encode(JSON.stringify(manifest));

    return Effect.runPromise(
      replayPullNSaveArchive(raw, pin ?? digest(raw), async (sha) => {
        const body = bodies.get(sha);

        if (!body) throw new Error("Missing fixture response.");

        return body;
      }),
    );
  };

  return { list, first, mixed, manifest, bodies, add, replay };
}

test("replays archived request samples in order and excludes unlisted store 8", async () => {
  const { list, first, mixed, add, replay } = await sampleArchive();
  add(list);
  add(first, 1);
  add(mixed, 2);
  const result = await replay();

  expect(result.yards).toHaveLength(8);
  expect(result.pages).toBe(2);
  expect(result.selectors).toBe(1);
  expect(result.documents).toBe(3);
  expect(result.excludedByStore).toEqual([[8, 2]]);
  expect(result.accounting.recordsProcessed).toBe(118);
  const firstVehicle = result.vehicles[0];

  expect(firstVehicle).toMatchObject({
    stockNumber: "STK082202-1",
    source: "pullnsave",
    locationCode: "PNS-SLC",
    availableDate: "2021-06-01T09:00:00.000Z",
    imageUrl: "https://app.pullnsaveapp.com/v1/Vehicles/Images/StockId/STK082202-1/OrderId/1",
  });
});

test("requires one selector per ten successful catalog pages", async () => {
  const { list, first, mixed, add, replay } = await sampleArchive();
  const rows = readPullNSavePage(first);
  add(list);

  for (let page = 1; page <= 10; page++)
    add(JSON.stringify(rows.map((row) => ({ ...row, stockId: `${page}-${row.stockId}` }))), page);

  add(mixed, 11);
  await expect(replay()).rejects.toThrow("receipt 12 does not match GET");
});

test("rejects an incomplete, challenged, repeated or unauthenticated archive", async () => {
  const { list, first, mixed, manifest, bodies, add, replay } = await sampleArchive();
  add(list);
  add(first, 1);
  await expect(replay()).rejects.toThrow("receipt 3 does not match POST");
  add(first, 2);
  await expect(replay()).rejects.toThrow("Response bytes repeat an earlier page");
  manifest.responses.pop();
  add(mixed, 2);
  await expect(replay("0".repeat(64))).rejects.toThrow("approved archive");
  const hash = manifest.responses[2]?.sha256 ?? "";
  bodies.set(hash, encode("[]"));
  await expect(replay()).rejects.toThrow("differ from the recorded receipt");

  const challenge = await sampleArchive();
  challenge.add(await fixture("yard-list-challenge.html"));
  challenge.add(mixed, 1);
  await expect(challenge.replay()).rejects.toThrow("SiteGround challenge");
});
