import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import {
  readCachedYardDocument,
  readLastGoodYardDocument,
  readYardWithFallback,
  writeCachedYardDocument,
} from "./document-cache.ts";

function memoryCache() {
  const entries = new Map<string, Response>();

  return {
    entries,
    async match(request: Request) {
      const stored = entries.get(request.url);

      return stored ? stored.clone() : undefined;
    },
    async put(request: Request, response: Response) {
      entries.set(request.url, response.clone());
    },
  };
}

describe("yardDocumentCache", () => {
  it("stores and returns cached YardDocument JSON with a 5-minute public cache TTL", async () => {
    const cache = memoryCache();
    const path = "/junkyards/texas/wrench-a-part-belton";

    const payload = JSON.stringify({
      title: "Wrench-A-Part Belton",
      description: "Inventory",
      canonical: path,
      noIndexFollow: false,
      html: "<section>ok</section>",
    });

    expect(await Effect.runPromise(readCachedYardDocument(path, cache))).toBeNull();

    await Effect.runPromise(writeCachedYardDocument(path, payload, cache));

    const hit = await Effect.runPromise(readCachedYardDocument(path, cache));
    expect(hit).toBe(payload);

    // The addresses live copies are stored at. A new one would drop every last good copy.
    expect([...cache.entries.keys()]).toEqual([
      `https://yard-document-cache.internal/v1${path}`,
      `https://yard-document-cache.internal/last-good/v1${path}`,
    ]);

    const stored = [...cache.entries.values()][0];
    expect(stored?.headers.get("cache-control")).toBe("public, max-age=300");
    expect(stored?.headers.get("content-type")).toBe("application/json; charset=utf-8");
  });

  it("fails open when cache is unavailable or throws", async () => {
    const broken = {
      async match(): Promise<Response | undefined> {
        throw new Error("cache read failed");
      },
      async put(): Promise<void> {
        throw new Error("cache write failed");
      },
    };

    expect(await Effect.runPromise(readCachedYardDocument("/junkyards/tx/a", null))).toBeNull();
    expect(await Effect.runPromise(readCachedYardDocument("/junkyards/tx/a", broken))).toBeNull();
    await Effect.runPromise(writeCachedYardDocument("/junkyards/tx/a", "{}", broken));
  });

  it("keeps a last good copy for three days after the fresh copy expires", async () => {
    const cache = memoryCache();
    const path = "/junkyards/texas/wrench-a-part-belton";
    await Effect.runPromise(writeCachedYardDocument(path, "{}", cache));

    const [freshKey] = cache.entries.keys();

    if (freshKey) cache.entries.delete(freshKey);

    expect(await Effect.runPromise(readCachedYardDocument(path, cache))).toBeNull();
    expect(await Effect.runPromise(readLastGoodYardDocument(path, cache))).toBe("{}");
    expect([...cache.entries.values()][0]?.headers.get("cache-control")).toBe(
      "public, max-age=259200",
    );
  });
});

describe("readYardWithFallback", () => {
  function reads(...statuses: number[]) {
    let calls = 0;
    const read = Effect.sync(() => ({ status: statuses[calls++] ?? 599 }));

    return { read, calls: () => calls };
  }

  it("serves the last good document when the read fails, without a second read", async () => {
    const source = reads(503, 200);

    expect(
      await Effect.runPromise(readYardWithFallback(source.read, Effect.succeed("saved"))),
    ).toEqual({ kind: "lastGood", json: "saved" });
    expect(source.calls()).toBe(1);
  });

  it("reads once more when nothing is saved", async () => {
    const source = reads(503, 200);

    expect(
      await Effect.runPromise(readYardWithFallback(source.read, Effect.succeed(null))),
    ).toEqual({ kind: "read", lookup: { status: 200 } });
    expect(source.calls()).toBe(2);
  });

  it("passes on a second failure, and never hides a missing or moved yard", async () => {
    const failing = reads(503, 503, 200);

    expect(
      await Effect.runPromise(readYardWithFallback(failing.read, Effect.succeed(null))),
    ).toEqual({ kind: "read", lookup: { status: 503 } });
    expect(failing.calls()).toBe(2);

    for (const status of [308, 404]) {
      const source = reads(status);

      expect(
        await Effect.runPromise(readYardWithFallback(source.read, Effect.succeed("saved"))),
      ).toEqual({ kind: "read", lookup: { status } });
    }
  });
});
