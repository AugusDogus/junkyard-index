import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { prepareHollanderMakes } from "./makes.ts";
import { receiveHollanderPost, rosterPost } from "./request.ts";
import { runHollanderSource } from "./source.ts";
import { HOLLANDER_YARDS } from "./yards.ts";

const a = "00000000200000001",
  b = "00000000400000002",
  c = "00000000600000003";

const response = (rows: readonly { VIN: string; Make: string | null; ErrorCode: string }[]) =>
  JSON.stringify({ Count: rows.length, Results: rows });

const blank = async (vins: readonly string[]) => vins.map(() => null);
const write = async () => {};
const decoded = (VIN: string, Make: string | null) => ({ VIN, Make, ErrorCode: "6,14" });

describe("Hollander make evidence", () => {
  test("decodes uncached blanks, writes only positive makes and retains known native disagreements", async () => {
    const writes = new Map<string, string>();

    const result = await prepareHollanderMakes(
      [a, b],
      [a, c],
      {
        read: async (batch) => batch.map((vin) => (vin === c ? "MAZDA" : null)),
        write: async (values) => {
          for (const [vin, make] of values) writes.set(vin, make);
        },
      },
      async (batch) => {
        expect(batch).toEqual([a, b]);

        return response([decoded(b, " UNKNOWN "), decoded(a, " Ford ")]);
      },
    );

    expect([...result]).toEqual([
      [a, "Ford"],
      [b, null],
      [c, "MAZDA"],
    ]);
    expect([...writes]).toEqual([[a, "Ford"]]);
  });
  test("rejects missing, foreign or duplicate result membership and cache failures", async () => {
    for (const raw of [
      response([decoded(a, "Ford")]),
      response([decoded(a, "Ford"), decoded(a, "Ford")]),
      response([decoded(c, "Ford"), decoded(b, "Ford")]),
      '{"Count":1,"Results":[]}',
    ]) {
      await expect(
        prepareHollanderMakes([a, b], [], { read: blank, write }, async () => raw),
      ).rejects.toThrow("VIN identities");
    }

    let requests = 0;

    const send = async () => {
      requests++;

      return response([decoded(a, "Ford")]);
    };

    await expect(
      prepareHollanderMakes([a], [], { read: async () => [], write }, send),
    ).rejects.toThrow("length");
    await expect(
      prepareHollanderMakes([a], [], { read: async () => ["N/A"], write }, send),
    ).rejects.toThrow("Invalid positive");
    await expect(
      prepareHollanderMakes(
        [a],
        [],
        {
          read: async () => {
            throw new Error("storage failed");
          },
          write,
        },
        send,
      ),
    ).rejects.toThrow("storage failed");
    expect(requests).toBe(0);
    await expect(
      prepareHollanderMakes(
        [a],
        [],
        {
          read: blank,
          write: async () => {
            throw new Error("write failed");
          },
        },
        send,
      ),
    ).rejects.toThrow("write failed");
  });
});

test("independently reads every opening and closing exactly once and replays saved openings", async () => {
  type Input = Parameters<typeof runHollanderSource>[0];

  type Saved = Awaited<ReturnType<Input["capture"]>>;

  const lookups = new Map<string, Awaited<ReturnType<Input["captureMakes"]>>>();

  const pages = new Map<string, Saved>(),
    posts = new Map<string, number>(),
    staged: string[] = [];

  const published = HOLLANDER_YARDS.reduce((least, y) => (y.minimum < least.minimum ? y : least));

  const config: Input = {
    runId: "00000000-0000-4000-8000-000000000001",
    startedAt: Date.now(),
    nowYear: 2026,
    previousAcceptedCount: null,
    previousLiveCount: async () => 0,
    stageYard: async (s) => {
      staged.push(s.code);
    },
    captureMakes: async (key, load) => {
      const old = lookups.get(key);

      if (old) return old;
      const current = await load();
      lookups.set(key, current);

      return current;
    },
    capture: async (key, load) => {
      const saved = pages.get(key);

      if (saved) return saved;
      const receipt = await load();
      pages.set(key, receipt);

      return receipt;
    },
    makeStore: { read: blank, write },
    transport: async (request) => {
      const index = HOLLANDER_YARDS.findIndex((y) => y.code === request.yard);
      const yard = HOLLANDER_YARDS[index];

      if (!yard) throw new Error("Unexpected yard or vPIC request.");
      const size = yard === published ? yard.minimum : 1;

      const cards = Array.from({ length: size }, (_, n) => {
        const serial = String(index * 1000 + n + 1).padStart(8, "0");
        const sum = [...serial].reduce((total, ch, i) => total + Number(ch) * (9 - i), 0) % 11;
        const vin = "00000000" + (sum === 10 ? "X" : String(sum)) + serial;

        return `<div class="individualPartHolder"><span>&#39;20 Ford Focus</span><li>VIN ${vin}</li><li>Stock# ${n + 1}</li><a href="/VehicleDealerShowParts/${yard.tenant}/${n + 1}">car</a></div>`;
      }).join("");

      expect(request.init.method).toBe("POST");
      expect(request.init.body?.toString()).toBe("hdnChangeDisplay=card");
      expect(request.url).toBe(yard.websiteUrl + "VehicleDealerSearch");
      posts.set(yard.code, (posts.get(yard.code) ?? 0) + 1);

      return new Response(
        `<html><a class="hpdcLogo">${yard.logo}</a><p>Showing ${size} Vehicles in Inventory</p>${cards}</html>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } },
      );
    },
  };

  const result = await Effect.runPromise(runHollanderSource(config));

  const resumed = await Effect.runPromise(
    runHollanderSource({
      ...config,
      makeStore: {
        ...config.makeStore,
        read: async () => {
          throw new Error("Cached steps unexpectedly re-read VIN catalog");
        },
      },
    }),
  );

  expect(resumed).toEqual(result);
  await expect(
    Effect.runPromise(runHollanderSource({ ...config, startedAt: Date.now() - 2 * 3600_000 - 1 })),
  ).rejects.toThrow("Two-hour");
  await expect(
    Effect.runPromise(
      runHollanderSource({
        ...config,
        capture: async (key, load) => ({
          ...(await config.capture(key, load)),
          key: "different-run",
        }),
      }),
    ),
  ).rejects.toThrow("different run");
  expect([...posts.values()]).toEqual(Array.from({ length: 63 }, () => 2));
  expect(pages.size).toBe(126);
  expect(staged).toContain(published.code);
  expect(result.count).toBeGreaterThanOrEqual(published.minimum);
  expect(result.requests).toEqual({ opening: 63, closing: 63, lookupBatches: 0, total: 126 });
});

test("rejects incomplete, blocked, oversized or malformed UTF-8 POST responses", async () => {
  const post = { ...rosterPost(HOLLANDER_YARDS[0], 1), maxBytes: 2 };
  const signal = new AbortController().signal;
  const headers = { "content-type": "text/html" };

  for (const body of [
    new Response("x", { status: 403, headers }),
    new Response("x", { headers: { ...headers, "content-range": "bytes 0-0/9" } }),
    new Response("xxx", { headers }),
    new Response("x", { headers: { ...headers, "content-length": "2" } }),
    new Response(new Uint8Array([255]), { headers }),
    new Response("x", { headers: { "content-type": "text/plain" } }),
  ])
    await expect(receiveHollanderPost(post, async () => body, signal)).rejects.toThrow();
  expect(
    await receiveHollanderPost(
      post,
      async () => new Response("é", { headers: { ...headers, "content-length": "2" } }),
      signal,
    ),
  ).toBe("é");
});
