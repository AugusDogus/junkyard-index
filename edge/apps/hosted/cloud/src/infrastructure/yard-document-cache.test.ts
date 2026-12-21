import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { readCachedYardDocument, writeCachedYardDocument } from "./yard-document-cache.ts";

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
});
