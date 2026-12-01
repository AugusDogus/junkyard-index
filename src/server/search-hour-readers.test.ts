import { NEXT_SEARCH_WINDOW } from "~/lib/search-observation-period";
import { expect, test } from "bun:test";
import { shadowCheckpointQuery } from "./search-hour-checkpoint";
import { BUYER_WINDOW_START } from "./search-hour-log";
import { searchHourConnection } from "./search-hour-readers";

const config = {
  BLOB_READ_WRITE_TOKEN: "blob-fixture",
  UPSTASH_REDIS_REST_URL: "https://fixture.upstash.io",
  UPSTASH_REDIS_REST_TOKEN: "redis-fixture",
  NEXT_PUBLIC_ALGOLIA_APP_ID: "FIXTURE",
  ALGOLIA_WRITE_API_KEY: "logs-fixture",
  TURSO_DATABASE_URL: "libsql://fixture.turso.io",
  TURSO_AUTH_TOKEN: "cursor-fixture",
};

function fixture(
  reply: () => Response,
  overrides: Partial<typeof config> = {},
) {
  const calls: Request[] = [];
  const { readers } = searchHourConnection(
    "collector-fixture",
    { ...config, ...overrides },
    (url, options) => {
      expect(options.redirect).toBe("error");
      expect(options.cache).toBe("no-store");
      expect(options.signal).toBeInstanceOf(AbortSignal);
      calls.push(new Request(url, options));
      return Promise.resolve(reply());
    },
  );
  return { calls, readers };
}

test("the Algolia reader only fetches the three fixed log pages", async () => {
  const { readers, calls } = fixture(() => Response.json({ logs: [] }));
  for (const offset of [0, 1000, 2000])
    expect(await readers.logPage(offset)).toEqual({ logs: [] });
  await expect(readers.logPage(1)).rejects.toThrow();
  expect(calls.map((r) => new URL(r.url).href)).toEqual(
    [0, 1000, 2000].map(
      (n) =>
        "https://fixture.algolia.net/1/logs?type=query&length=1000&offset=" + n,
    ),
  );
  for (const r of calls) {
    expect(r.method).toBe("GET");
    expect(r.body).toBeNull();
    expect(r.headers.get("x-algolia-application-id")).toBe("FIXTURE");
    expect(r.headers.get("x-algolia-api-key")).toBe("logs-fixture");
    expect(r.headers.has("authorization")).toBe(false);
  }
});

test("one Redis EVAL reads only each fixed hour's records and counters", async () => {
  const { readers, calls } = fixture(() =>
    Response.json({ result: [[], ["capacity", "3"]] }),
  );
  for (const kind of ["buyer", "ssr"] as const)
    expect(await readers.bucket(kind, 47)).toEqual([[], ["capacity", "3"]]);
  expect(calls).toHaveLength(2);
  for (const [i, r] of calls.entries()) {
    expect(r.url).toBe("https://fixture.upstash.io/");
    expect(r.method).toBe("POST");
    expect(r.headers.get("authorization")).toBe("Bearer redis-fixture");
    const prefix =
      "junkyard-index:rewrite:" +
      (i === 0 ? "buyer-shadow" : "server-search") +
      ":v1:{" +
      BUYER_WINDOW_START +
      ":47}";
    const body: unknown = await r.json();
    expect(body).toEqual([
      "EVAL",
      expect.stringContaining("redis.call('LRANGE',KEYS[1],0,63)"),
      2,
      prefix + ":records",
      prefix + ":counts",
      i === 0 ? 5 : 2,
    ]);
  }
});

test("the Dec 3 reader addresses the same slot in its new Redis namespace", async () => {
  const { readers, calls } = fixture(() => Response.json({ result: [[], []] }));
  for (const kind of ["buyer", "ssr"] as const) {
    await readers.bucket(kind, 0, NEXT_SEARCH_WINDOW);
    const prefix =
      "junkyard-index:rewrite:" +
      (kind === "buyer" ? "buyer-shadow" : "server-search") +
      ":v1:{1796256000000:0}";
    expect(await calls.at(-1)?.json()).toEqual([
      "EVAL",
      expect.any(String),
      2,
      prefix + ":records",
      prefix + ":counts",
      kind === "buyer" ? 5 : 2,
    ]);
  }
});

const checkpoint = { capturedAt: BUYER_WINDOW_START };
const cursor = [
  { baton: "private-fixture-baton" },
  { type: "step_begin", step: 0 },
  { type: "row", row: [{ type: "text", value: JSON.stringify(checkpoint) }] },
  { type: "step_end", affected_row_count: 0 },
];

function ndjson(frames: readonly unknown[]) {
  return new Response(frames.map((f) => JSON.stringify(f)).join("\n") + "\n");
}

test("the Turso reader submits one fixed statement and returns only its row", async () => {
  const { readers, calls } = fixture(() => ndjson(cursor));
  expect(await readers.checkpoint()).toEqual(checkpoint);
  expect(calls).toHaveLength(1);
  const [r] = calls;
  if (!r) throw new Error("Expected one cursor request.");
  expect(r.url).toBe("https://fixture.turso.io/v3/cursor");
  expect(r.method).toBe("POST");
  expect(r.headers.get("authorization")).toBe("Bearer cursor-fixture");
  expect(await r.json()).toEqual({
    batch: {
      steps: [{ stmt: { sql: shadowCheckpointQuery, want_rows: true } }],
    },
  });
});

test("incomplete cursors, extra rows, and duplicate Redis counters fail on the first read", async () => {
  for (const frames of [
    cursor.slice(0, -1),
    [...cursor.slice(0, 3), ...cursor.slice(2)],
  ]) {
    const { readers, calls } = fixture(() => ndjson(frames));
    await expect(readers.checkpoint()).rejects.toThrow();
    expect(calls).toHaveLength(1);
  }
  const { readers, calls } = fixture(() =>
    Response.json({ result: [[], ["batch", "0", "batch", "0"]] }),
  );
  await expect(readers.bucket("buyer", 0)).rejects.toThrow();
  expect(calls).toHaveLength(1);
});

test("invalid project origins fail before making any request", async () => {
  const { readers, calls } = fixture(() => new Response(), {
    UPSTASH_REDIS_REST_URL: "https://fixture.upstash.io.invalid",
    NEXT_PUBLIC_ALGOLIA_APP_ID: "fixture.invalid/path",
    TURSO_DATABASE_URL: "libsql://fixture.turso.io.invalid",
  });
  await expect(readers.bucket("ssr", 0)).rejects.toThrow();
  await expect(readers.logPage(0)).rejects.toThrow();
  await expect(readers.checkpoint()).rejects.toThrow();
  expect(calls).toHaveLength(0);
});

test("source response byte limits and upstream failures do not trigger another request", async () => {
  const logs = fixture(
    () => new Response(new Uint8Array(16 * 1024 * 1024 + 1)),
  );
  await expect(logs.readers.logPage(0)).rejects.toThrow("body-too-large");
  expect(logs.calls).toHaveLength(1);
  const redis = fixture(
    () => new Response(new Uint8Array(2 * 1024 * 1024 + 1)),
  );
  await expect(redis.readers.bucket("buyer", 0)).rejects.toThrow(
    "body-too-large",
  );
  expect(redis.calls).toHaveLength(1);
  const turso = fixture(() => new Response(new Uint8Array(256 * 1024 + 1)));
  await expect(turso.readers.checkpoint()).rejects.toThrow("body-too-large");
  expect(turso.calls).toHaveLength(1);
  const failed = fixture(
    () => new Response("private provider diagnostics", { status: 503 }),
  );
  await expect(failed.readers.logPage(0)).rejects.toThrow(
    /^Project evidence read failed$/,
  );
  expect(failed.calls).toHaveLength(1);
});
