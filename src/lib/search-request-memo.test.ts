import { describe, expect, mock, test } from "bun:test";
import type { EndRequest } from "@algolia/client-common";
// The browser build, as client bundles resolve `algoliasearch/lite`.
import { liteClient } from "algoliasearch/dist/lite/builds/browser";
import { z } from "zod";
import { HiddenSources } from "~/lib/hidden-source";
import { SearchApiKey } from "~/server/search-api-key";
import {
  type SearchAnswerStorage,
  SearchRequestMemo,
} from "./search-request-memo";

const sentBody = z.object({
  requests: z.array(
    z
      .object({ indexName: z.string(), page: z.number().optional() })
      .passthrough(),
  ),
});

/** Answers like Algolia, one result per request, and records each call. */
function fakeAlgolia(status = 200) {
  return mock(async (request: EndRequest) => {
    const { requests } = sentBody.parse(JSON.parse(request.data ?? "{}"));
    return {
      status,
      isTimedOut: false,
      content:
        status === 200
          ? JSON.stringify({
              results: requests.map((inner) => ({
                index: inner.indexName,
                hits: [{ objectID: `${inner.indexName}-${inner.page ?? 0}` }],
                nbHits: 1,
                page: inner.page ?? 0,
              })),
            })
          : JSON.stringify({ message: "Bad request", status }),
    };
  });
}

const hits = { indexName: "vehicles_newest", query: "volvo", hitsPerPage: 24 };
const count = { indexName: "vehicles_newest", query: "volvo", hitsPerPage: 0 };

const NOW = Date.UTC(2026, 10, 28, 22);
const PARENT = "parent-search-key";

/** A secured key as the server mints it, minted at `nowMs`. */
function mintKey(
  tier: "free" | "full",
  nowMs: number,
  hidden: readonly string[] = ["meeks"],
): string {
  return SearchApiKey.mint({
    parentApiKey: PARENT,
    tier,
    visitor: "203.0.113.7",
    nowMs,
    hidden: HiddenSources.of(hidden),
  }).apiKey;
}

/** Browser storage shared by every page load in a test. */
function memoryStorage() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (name: string) => items.get(name) ?? null,
    setItem: (name: string, value: string) => {
      items.set(name, value);
    },
  };
}

/** One page load: a fresh memo and client over the shared storage. */
function load(options: {
  storage: SearchAnswerStorage | undefined;
  apiKey: string;
  now: () => number;
  send?: ReturnType<typeof fakeAlgolia>;
}) {
  const send = options.send ?? fakeAlgolia();
  const client = liteClient("APP", options.apiKey, {
    requester: SearchRequestMemo.create(
      { send },
      { now: options.now, storage: () => options.storage },
    ),
  });
  return { send, client };
}

function setup(options: { now?: () => number; status?: number } = {}) {
  const send = fakeAlgolia(options.status);
  const client = liteClient("APP", "key-a", {
    requester: SearchRequestMemo.create({ send }, { now: options.now }),
  });
  return { send, client };
}

describe("SearchRequestMemo", () => {
  test("answers a search this tab already ran, even when it comes without its counts", async () => {
    const { send, client } = setup();
    const first = await client.search({ requests: [hits, count] });
    const again = await client.search({ requests: [hits] });
    expect(send).toHaveBeenCalledTimes(1);
    expect(again.results).toEqual(first.results.slice(0, 1));
  });

  test("shares one call between identical searches in flight", async () => {
    const { send, client } = setup();
    const [withCount, alone] = await Promise.all([
      client.search({ requests: [hits, count] }),
      client.search({ requests: [hits] }),
    ]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(alone.results).toEqual(withCount.results.slice(0, 1));
  });

  test("sends only the searches it has not answered", async () => {
    const { send, client } = setup();
    await client.search({ requests: [hits] });
    const next = await client.search({
      requests: [hits, { ...hits, page: 1 }],
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(
      sentBody.parse(JSON.parse(send.mock.calls[1]?.[0].data ?? "{}")).requests,
    ).toEqual([{ ...hits, page: 1 }]);
    expect(next.results).toHaveLength(2);
  });

  test("searches again with another key, since a key carries plan limits", async () => {
    const { send, client } = setup();
    await client.search({ requests: [hits] });
    client.setClientApiKey({ apiKey: "key-b" });
    await client.search({ requests: [hits] });
    expect(send).toHaveBeenCalledTimes(2);
  });

  test("searches again once an answer is five minutes old", async () => {
    let nowMs = 0;
    const { send, client } = setup({ now: () => nowMs });
    // A different body, so the client's own cache cannot answer the second.
    await client.search({ requests: [hits, count] });
    nowMs = 5 * 60_000 + 1;
    await client.search({ requests: [hits] });
    expect(send).toHaveBeenCalledTimes(2);
  });

  test("does not remember a refused search", async () => {
    const { send, client } = setup({ status: 400 });
    await expect(client.search({ requests: [hits] })).rejects.toThrow();
    await expect(client.search({ requests: [hits] })).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(2);
  });

  test("a search whose shared call was refused sends its own body", async () => {
    const answer = fakeAlgolia();
    let calls = 0;
    const send = mock(async (request: EndRequest) => {
      calls += 1;
      if (calls === 1)
        return {
          status: 400,
          isTimedOut: false,
          content: JSON.stringify({ message: "Bad request", status: 400 }),
        };
      return answer(request);
    });
    const client = liteClient("APP", "key-a", {
      requester: SearchRequestMemo.create({ send }),
    });
    const [withCount, alone] = await Promise.allSettled([
      client.search({ requests: [hits, count] }),
      client.search({ requests: [hits] }),
    ]);
    expect(withCount.status).toBe("rejected");
    expect(alone.status).toBe("fulfilled");
    expect(send).toHaveBeenCalledTimes(2);
    expect(
      sentBody.parse(JSON.parse(send.mock.calls[1]?.[0].data ?? "{}")).requests,
    ).toEqual([hits]);
  });

  test("remembers searches by a secured key's restrictions, not by the key", async () => {
    const send = fakeAlgolia();
    const client = liteClient("APP", mintKey("full", NOW), {
      requester: SearchRequestMemo.create({ send }),
    });
    await client.search({ requests: [hits, count] });
    // Renewed keys carry a new expiry and signature but the same limits.
    client.setClientApiKey({ apiKey: mintKey("full", NOW + 10 * 60_000) });
    await client.search({ requests: [hits] });
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("a partial call that fails is retried by the client, still without the answered search", async () => {
    const answer = fakeAlgolia();
    let calls = 0;
    const send = mock(async (request: EndRequest) => {
      calls += 1;
      if (calls === 2) return { status: 500, isTimedOut: false, content: "{}" };
      return answer(request);
    });
    const client = liteClient("APP", "key-a", {
      requester: SearchRequestMemo.create({ send }),
    });
    await client.search({ requests: [hits] });
    const next = await client.search({
      requests: [hits, { ...hits, page: 1 }],
    });
    expect(next.results).toHaveLength(2);
    expect(send).toHaveBeenCalledTimes(3);
    for (const call of send.mock.calls.slice(1))
      expect(sentBody.parse(JSON.parse(call[0].data ?? "{}")).requests).toEqual(
        [{ ...hits, page: 1 }],
      );
  });
});

describe("SearchRequestMemo across page loads", () => {
  test("answers a search repeated after a reload within five minutes without a call", async () => {
    const storage = memoryStorage();
    let nowMs = NOW;
    const now = () => nowMs;
    const first = load({ storage, apiKey: mintKey("full", NOW), now });
    const answer = await first.client.search({ requests: [hits, count] });
    nowMs += 4 * 60_000;
    // The reload's render mints a new key with the same restrictions.
    const reload = load({ storage, apiKey: mintKey("full", nowMs), now });
    const again = await reload.client.search({ requests: [hits, count] });
    expect(reload.send).toHaveBeenCalledTimes(0);
    expect(again.results).toEqual(answer.results);
  });

  test("never writes the key itself to storage", async () => {
    const storage = memoryStorage();
    const apiKey = mintKey("full", NOW);
    const { client } = load({ storage, apiKey, now: () => NOW });
    await client.search({ requests: [hits] });
    const stored = [...storage.items.values()].join("");
    expect(stored.length).toBeGreaterThan(0);
    expect(stored).not.toContain(apiKey);
  });

  test("searches again after a reload once the answer is five minutes old", async () => {
    const storage = memoryStorage();
    let nowMs = NOW;
    const now = () => nowMs;
    await load({ storage, apiKey: mintKey("full", NOW), now }).client.search({
      requests: [hits],
    });
    nowMs += 5 * 60_000 + 1;
    const reload = load({ storage, apiKey: mintKey("full", nowMs), now });
    await reload.client.search({ requests: [hits] });
    expect(reload.send).toHaveBeenCalledTimes(1);
  });

  test("a free key's answer is never served to a paid key, or the reverse", async () => {
    const storage = memoryStorage();
    const now = () => NOW;
    await load({ storage, apiKey: mintKey("free", NOW), now }).client.search({
      requests: [hits],
    });
    const paid = load({ storage, apiKey: mintKey("full", NOW), now });
    await paid.client.search({ requests: [hits] });
    expect(paid.send).toHaveBeenCalledTimes(1);
    const free = load({ storage, apiKey: mintKey("free", NOW), now });
    await free.client.search({ requests: [hits] });
    expect(free.send).toHaveBeenCalledTimes(0);
  });

  test("a key hiding other sources searches again", async () => {
    const storage = memoryStorage();
    const now = () => NOW;
    await load({
      storage,
      apiKey: mintKey("full", NOW, ["meeks"]),
      now,
    }).client.search({ requests: [hits] });
    const other = load({
      storage,
      apiKey: mintKey("full", NOW, ["meeks", "row52"]),
      now,
    });
    await other.client.search({ requests: [hits] });
    expect(other.send).toHaveBeenCalledTimes(1);
  });

  test("searches again once a clock that ran fast is set back", async () => {
    const storage = memoryStorage();
    let nowMs = NOW + 24 * 60 * 60_000;
    const now = () => nowMs;
    const tab = load({ storage, apiKey: mintKey("full", NOW), now });
    await tab.client.search({ requests: [hits, count] });
    nowMs = NOW;
    // The same tab, past the client's own cache of the whole body.
    await tab.client.search({ requests: [hits] });
    expect(tab.send).toHaveBeenCalledTimes(2);
    const reload = load({ storage, apiKey: mintKey("full", NOW), now });
    await reload.client.search({ requests: [hits, count] });
    expect(reload.send).toHaveBeenCalledTimes(1);
  });

  test("writes storage once per call, however many searches it answers", async () => {
    const storage = memoryStorage();
    const setItem = mock(storage.setItem);
    const { client } = load({
      storage: { getItem: storage.getItem, setItem },
      apiKey: mintKey("full", NOW),
      now: () => NOW,
    });
    await client.search({ requests: [hits, count, { ...hits, page: 1 }] });
    expect(setItem).toHaveBeenCalledTimes(1);
    const reload = load({
      storage,
      apiKey: mintKey("full", NOW),
      now: () => NOW,
    });
    await reload.client.search({
      requests: [hits, count, { ...hits, page: 1 }],
    });
    expect(reload.send).toHaveBeenCalledTimes(0);
  });

  test("keeps answers for a key that is not secured in memory only", async () => {
    const storage = memoryStorage();
    const { client } = load({ storage, apiKey: "key-a", now: () => NOW });
    await client.search({ requests: [hits] });
    expect(storage.items.size).toBe(0);
  });

  test("searches normally when storage throws", async () => {
    const throwing = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    const now = () => NOW;
    const first = load({
      storage: throwing,
      apiKey: mintKey("full", NOW),
      now,
    });
    await first.client.search({ requests: [hits] });
    const reload = load({
      storage: throwing,
      apiKey: mintKey("full", NOW),
      now,
    });
    const answer = await reload.client.search({ requests: [hits] });
    expect(first.send).toHaveBeenCalledTimes(1);
    expect(reload.send).toHaveBeenCalledTimes(1);
    expect(answer.results).toHaveLength(1);
  });

  test("searches normally when reaching storage throws", async () => {
    const send = fakeAlgolia();
    const client = liteClient("APP", mintKey("full", NOW), {
      requester: SearchRequestMemo.create(
        { send },
        {
          now: () => NOW,
          storage: () => {
            throw new Error("SecurityError");
          },
        },
      ),
    });
    const answer = await client.search({ requests: [hits] });
    expect(send).toHaveBeenCalledTimes(1);
    expect(answer.results).toHaveLength(1);
  });

  test("ignores stored entries it cannot read", async () => {
    const storage = memoryStorage();
    storage.setItem(SearchRequestMemo.STORAGE_KEY, "{not json");
    const reload = load({
      storage,
      apiKey: mintKey("full", NOW),
      now: () => NOW,
    });
    await reload.client.search({ requests: [hits] });
    expect(reload.send).toHaveBeenCalledTimes(1);
  });

  test("does not store a refused search", async () => {
    const storage = memoryStorage();
    await expect(
      load({
        storage,
        apiKey: mintKey("full", NOW),
        now: () => NOW,
        send: fakeAlgolia(400),
      }).client.search({ requests: [hits] }),
    ).rejects.toThrow();
    expect(storage.items.size).toBe(0);
  });

  test("stores at most the newest entries, evicting the oldest", async () => {
    const storage = memoryStorage();
    let nowMs = NOW;
    const now = () => nowMs;
    const apiKey = mintKey("full", NOW);
    const { client } = load({ storage, apiKey, now });
    const total = SearchRequestMemo.MAX_STORED_ENTRIES + 1;
    for (let page = 0; page < total; page++) {
      nowMs += 1;
      await client.search({ requests: [{ ...hits, page }] });
    }
    const reload = load({ storage, apiKey, now });
    await reload.client.search({ requests: [{ ...hits, page: total - 1 }] });
    expect(reload.send).toHaveBeenCalledTimes(0);
    await reload.client.search({ requests: [{ ...hits, page: 0 }] });
    expect(reload.send).toHaveBeenCalledTimes(1);
  });

  test("keeps stored answers under the byte cap, evicting the oldest", async () => {
    const storage = memoryStorage();
    let nowMs = NOW;
    const now = () => nowMs;
    const apiKey = mintKey("full", NOW);
    // Each answer is a third of the cap, so only two fit.
    const big = "x".repeat(Math.floor(SearchRequestMemo.MAX_STORED_BYTES / 3));
    const send = mock(async (request: EndRequest) => {
      const { requests } = sentBody.parse(JSON.parse(request.data ?? "{}"));
      return {
        status: 200,
        isTimedOut: false,
        content: JSON.stringify({
          results: requests.map((inner) => ({
            hits: [{ objectID: `${inner.page ?? 0}`, big }],
          })),
        }),
      };
    });
    const { client } = load({ storage, apiKey, now, send });
    for (const page of [0, 1, 2]) {
      nowMs += 1;
      await client.search({ requests: [{ ...hits, page }] });
    }
    const stored = [...storage.items.values()].join("");
    expect(stored.length).toBeLessThanOrEqual(
      SearchRequestMemo.MAX_STORED_BYTES,
    );
    const reload = load({ storage, apiKey, now });
    await reload.client.search({ requests: [{ ...hits, page: 2 }] });
    await reload.client.search({ requests: [{ ...hits, page: 1 }] });
    expect(reload.send).toHaveBeenCalledTimes(0);
    await reload.client.search({ requests: [{ ...hits, page: 0 }] });
    expect(reload.send).toHaveBeenCalledTimes(1);
  });
});
