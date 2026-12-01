import { expect, test } from "bun:test";
import { Effect } from "effect";
import { listCaptureManifest } from "./crawl-capture-manifest.ts";

const prefix = "v1/vercel/",
  from = Date.parse("2026-12-01T00:00:00Z"),
  until = from + 86_400_000 + 800_000;

function item(id: number, size = 3, at = from) {
  return {
    key: prefix + "fixture/" + id,
    lastModified: new Date(at).toISOString(),
    size,
    eTag: "fixture",
  };
}

function pass(pages: readonly Bun.S3ListObjectsResponse[]) {
  const calls: Bun.S3ListObjectsOptions[] = [];

  const bucket = {
    list: async (options: Bun.S3ListObjectsOptions = {}) => {
      calls.push(options);
      const page = pages[calls.length - 1];

      if (!page) throw new Error("unexpected listing page");

      return page;
    },
  };

  return { calls, manifest: listCaptureManifest(bucket, prefix, from, until, true) };
}

function page(rows: ReturnType<typeof item>[], next?: string): Bun.S3ListObjectsResponse {
  const response: Bun.S3ListObjectsResponse = {
    keyCount: rows.length,
    contents: rows,
    isTruncated: Boolean(next),
  };

  if (next) response.nextContinuationToken = next;

  return response;
}

test("the ordinary listing carries the exact cursor and selects its half-open upload window across pages", async () => {
  const sample = pass([
    page([item(1, 1, from - 1), item(2)], "second"),
    page([item(3, 5, until - 1), item(4, 2, until)], "third"),
    page([]),
  ]);

  const result = await Effect.runPromise(sample.manifest);
  expect(result).toEqual({ entries: [item(2), item(3, 5, until - 1)], bytes: 8, pages: 3 });
  expect(sample.calls).toEqual([
    { prefix, maxKeys: 1000 },
    { prefix, maxKeys: 1000, continuationToken: "second" },
    { prefix, maxKeys: 1000, continuationToken: "third" },
  ]);
});

test("the 128-page cap stops before issuing a 129th R2 LIST even when every object is outside the day", async () => {
  const pages = Array.from({ length: 129 }, (_, i) => page([item(i, 1, from - 1)], String(i + 1)));
  const sample = pass(pages);
  expect(await Effect.runPromise(Effect.isFailure(sample.manifest))).toBe(true);
  expect(sample.calls).toHaveLength(128);
  const complete = pass([...pages.slice(0, 127), page([item(129, 3)])]);
  expect((await Effect.runPromise(complete.manifest)).pages).toBe(128);
});

test("a repeating, missing or unexpected continuation never triggers another LIST", async () => {
  for (const [pages, expected] of [
    [[{ ...page([]), isTruncated: true }], 1],
    [[{ ...page([], "cursor"), isTruncated: false }], 1],
    [[page([], "a"), page([], "b"), page([], "a"), page([])], 3],
    [[{ ...page([item(1)]), keyCount: 0 }], 1],
    [[page([item(1)], "a"), page([item(1)])], 2],
    [[page([{ ...item(1), key: "v1/cloudflare/fixture/1" }])], 1],
    [[page([{ ...item(1), lastModified: "unknown" }])], 1],
  ] as const) {
    const sample = pass(pages);
    expect(await Effect.runPromise(Effect.isFailure(sample.manifest))).toBe(true);
    expect(sample.calls).toHaveLength(expected);
  }
});

test("rejects the first byte or object beyond the daily budget before reading another page", async () => {
  const exactBytes = 96 * 1024 * 1024;

  const byteCases = pass([
    page([item(0, exactBytes)], "next"),
    page([item(1, 1)], "unused"),
    page([]),
  ]);

  expect(await Effect.runPromise(Effect.isFailure(byteCases.manifest))).toBe(true);
  expect(byteCases.calls).toHaveLength(2);

  const pages = Array.from({ length: 40 }, (_, i) =>
    page(
      Array.from({ length: 1000 }, (_, j) => item(i * 1000 + j, 1)),
      String(i + 1),
    ),
  );

  const valid = pass([...pages, page([])]);
  expect((await Effect.runPromise(valid.manifest)).entries).toHaveLength(40000);
  const extra = pass([...pages, page([item(40000, 1)], "unused"), page([])]);
  expect(await Effect.runPromise(Effect.isFailure(extra.manifest))).toBe(true);
  expect(extra.calls).toHaveLength(41);
});

test("rejects an oversized R2 response even when every returned key is outside the dispatch window", async () => {
  const contents = Array.from({ length: 1001 }, (_, i) => item(i, 1, from - 1));
  const sample = pass([page(contents, "unused"), page([])]);
  expect(await Effect.runPromise(Effect.isFailure(sample.manifest))).toBe(true);
  expect(sample.calls).toHaveLength(1);
});
