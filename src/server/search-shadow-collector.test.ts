import { expect, mock, test } from "bun:test";
import {
  collectObservation,
  type RecordObservation,
} from "./search-shadow-collector";
import { projectPhysicalBatch, SHADOW_BYTES } from "~/lib/search-shadow-batch";
import {
  SHADOW_DURATION,
  SHADOW_RETENTION,
  shadowSchedule,
  type ShadowSchedule,
} from "~/lib/search-shadow-window";
const start = "2026-11-30T10:00:00Z",
  now = Date.parse(start) + 1000,
  origin = "https://app.example";
function request(body: string) {
  return new Request(origin + "/api/search-observations", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body,
  });
}
const input = projectPhysicalBatch(
  now,
  null,
  JSON.stringify({ requests: [{ indexName: "vehicles", query: "" }] }),
  JSON.stringify({ results: [{}] }),
);
const create = () => mock<RecordObservation>(async () => true);
test("disabled windows and foreign origins do not query storage", async () => {
  const record = create();
  for (const value of [
    undefined,
    "2026-11-30T99:00:00Z",
    "2026-11-20T10:00:00Z",
  ]) {
    const result = await collectObservation(request(JSON.stringify(input)), {
      start: value,
      now: () => now,
      origin,
      record,
    });
    expect(result.status).toBe(404);
  }
  const other = request(JSON.stringify(input));
  other.headers.set("origin", "https://other.example");
  expect(
    (await collectObservation(other, { start, now: () => now, origin, record }))
      .status,
  ).toBe(403);
  expect(record).not.toHaveBeenCalled();
});
test("validated receipts go only to the current hour with an absolute expiry and browser provenance", async () => {
  const record = create();
  const res = await collectObservation(request(JSON.stringify(input)), {
    start,
    now: () => now,
    origin,
    record,
  });
  expect(res.status).toBe(202);
  const row = record.mock.calls[0]?.[0];
  if (!row || row.entry.kind !== "batch")
    throw new Error("missing stored packet");
  expect(row.bucket).toContain("{" + Date.parse(start) + ":0}");
  expect(row.expiry).toBe(
    Date.parse(start) + SHADOW_DURATION + SHADOW_RETENTION,
  );
  expect(JSON.parse(row.entry.value)).toMatchObject({
    receivedAt: now,
    provenance: "browser-reported",
    submission: { unknownGrant: 1, pages: [] },
  });
});
test("bad shape, oversized bodies and untrustworthy clock accrue only rejection counters", async () => {
  for (const [body, kind, status] of [
    [JSON.stringify({ ...input, email: "private" }), "invalid", 422],
    ["x".repeat(SHADOW_BYTES + 1), "oversized", 413],
    [JSON.stringify({ ...input, sentAt: 0 }), "clock", 422],
  ] as const) {
    const record = create();
    const res = await collectObservation(request(body), {
      start,
      now: () => now,
      origin,
      record,
    });
    expect(res.status).toBe(status);
    expect(record.mock.calls[0]?.[0].entry).toEqual({ kind });
  }
  expect(
    (
      await collectObservation(request(JSON.stringify(input)), {
        start,
        now: () => now,
        origin,
        record: async () => false,
      })
    ).status,
  ).toBe(429);
  expect(
    (
      await collectObservation(request(JSON.stringify(input)), {
        start,
        now: () => now,
        origin,
        record: async () => {
          throw new Error("offline");
        },
      })
    ).status,
  ).toBe(503);
});

test("an explicitly registered second window writes only its own hourly bucket", async () => {
  const firstUtc = "2026-12-01T00:00:00Z",
    nextUtc = "2026-12-03T00:00:00Z";
  const first = Date.parse(firstUtc),
    next = Date.parse(nextUtc);
  const record = create();
  const send = (start: ShadowSchedule, now: number, sentAt = now) =>
    collectObservation(request(JSON.stringify({ ...input, sentAt })), {
      start,
      now: () => now,
      origin,
      record,
    });
  for (const invalid of [undefined, "2026-12-04T00:00:00Z", nextUtc + " "]) {
    expect((await send(shadowSchedule(firstUtc, invalid), next)).status).toBe(
      404,
    );
  }
  const both = shadowSchedule(firstUtc, nextUtc);
  expect((await send(both, first - 1)).status).toBe(404);
  expect((await send(both, next + SHADOW_DURATION)).status).toBe(404);
  expect(record).not.toHaveBeenCalled();
  for (const [timestamp, window, slot] of [
    [next - 1, first, 47],
    [next, next, 0],
    [next + SHADOW_DURATION - 1, next, 47],
  ] as const) {
    expect((await send(both, timestamp)).status).toBe(202);
    expect(record.mock.calls.at(-1)?.[0]).toMatchObject({
      bucket:
        "junkyard-index:rewrite:buyer-shadow:v1:{" + window + ":" + slot + "}",
      expiry: window + SHADOW_DURATION + SHADOW_RETENTION,
    });
  }
  expect((await send(both, next, next - 1)).status).toBe(422);
  expect(record.mock.calls.at(-1)?.[0].entry).toEqual({ kind: "clock" });
});
