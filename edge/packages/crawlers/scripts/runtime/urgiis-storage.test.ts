import { expect, test } from "bun:test";
import { startUrgiisWorkload, stepUrgiisWorkload } from "./urgiis-bounded.ts";
import { urgiisRuntimeDocument } from "./urgiis-fixture.ts";
import { urgiisStorageOrigin } from "./urgiis-storage.ts";

test("a lost start response reuses the same run and rejects cross-run continuation before reading", async () => {
  const yard = "lambert",
    run = crypto.randomUUID();

  const sends: number[] = [];

  const read = async (request: Request) => {
    const path = new URL(request.url).pathname;

    if (path.startsWith("/urgiis-storage/")) return urgiisStorageOrigin(request);
    const ordinal = Number(path.split("/").at(-1));
    sends.push(ordinal);
    const row = urgiisRuntimeDocument(yard, "complete", ordinal);

    if (!row) return new Response(null, { status: 404 });

    return new Response(row.html, { headers: { "x-native-url": row.url } });
  };

  const first = await startUrgiisWorkload(yard, read, run);
  const retry = await startUrgiisWorkload(yard, read, run);
  expect(first.state).toBe(retry.state);
  expect(retry.sourceRequests).toBe(0);
  expect(sends).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);

  if (!first.state) throw new Error("Expected a first checkpoint");
  let calls = 0;
  await expect(async () =>
    stepUrgiisWorkload(
      yard,
      async () => {
        calls++;

        return new Response(null, { status: 500 });
      },
      first.state ?? "",
      crypto.randomUUID(),
    ),
  ).toThrow("different run");
  expect(calls).toBe(0);
});

test("a source run reserves capacity across both yards and only confirmed body bytes release headroom", async () => {
  const run = crypto.randomUUID();

  const url = (yard: string, kind: string, i: number) =>
    "http://fixture.invalid/urgiis-storage/" + yard + "/" + run + "/" + kind + "-" + i;

  for (let i = 0; i < 2048; i++) {
    const response = await urgiisStorageOrigin(
      new Request(url(i % 2 === 0 ? "lambert" : "norbs", "reservation", i), { method: "POST" }),
    );

    if (response.status !== 201) throw new Error("Unexpected refusal at reservation " + i);
  }

  expect(
    (
      await urgiisStorageOrigin(
        new Request(url("lambert", "reservation", 2048), { method: "POST" }),
      )
    ).status,
  ).toBe(429);
  expect(
    (
      await urgiisStorageOrigin(
        new Request(url("lambert", "receipt", 0), {
          method: "PUT",
          body: JSON.stringify({ bytes: 0 }),
        }),
      )
    ).status,
  ).toBe(201);
  expect(
    (await urgiisStorageOrigin(new Request(url("norbs", "reservation", 2048), { method: "POST" })))
      .status,
  ).toBe(201);
  expect(
    (
      await urgiisStorageOrigin(
        new Request(url("lambert", "receipt", 0), {
          method: "PUT",
          body: JSON.stringify({ bytes: 1 }),
        }),
      )
    ).status,
  ).toBe(409);
});
