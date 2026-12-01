import { expect, test } from "bun:test";
import { Effect, Redacted } from "effect";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { buyerHourFixture, vin } from "./buyer-hour-fixture.ts";
import { pinnedSearch } from "./candidate-pinned-search.ts";
import {
  type CandidateReply,
  digest,
  serveCandidateSlot,
  type SlotStore,
} from "./candidate-slot.ts";
import { EXPIRES, WINDOW_START } from "./hourly-shadow-inputs.ts";

const version = "3b9273e6-f19e-4095-92df-1cc362cf9caa";
const origin = "https://junkyard-index-rewrite-api-parallel-test.augusdogus.workers.dev";
const fixture = buyerHourFixture(0);
const now = fixture.source.capturedAt + 1;
const bytes = JSON.stringify(fixture);

const command = {
  version: 1,
  windowStart: WINDOW_START,
  index: 0,
  slot: 0,
  buyerSha256: digest(bytes),
  record: 0,
  ordinal: 0,
  logRow: 0,
  requestSha256: digest(
    JSON.stringify([
      {
        terms: ["audi"],
        makes: [],
        models: [],
        yardNames: [],
        service: null,
        earliestArrival: null,
        minimumYear: null,
        maximumYear: null,
        page: 0,
        hitsPerPage: 24,
      },
      [],
    ]),
  ),
  challenge: "0".repeat(64),
};

const page = {
  nbHits: 1,
  hits: [{ objectID: vin, source: IngestionSource.literals[0] }],
  elapsedMs: 7,
};

function state(body = bytes) {
  let reserved = false;
  const replies: CandidateReply[] = [];

  const store: SlotStore = {
    readBuyer: async () => body,
    reserve: async () => {
      if (reserved) return "existing";
      reserved = true;

      return "reserved";
    },
    read: async () => (replies[0] ? JSON.stringify(replies[0]) : null),
    publish: async (r) => {
      replies.push(r);
    },
  };

  return { store, replies };
}

test("reconstructs a bounded slot from the immutable buyer bytes and reuses the same completed call", async () => {
  const { store } = state();
  let sends = 0;

  const run = (challenge: string) =>
    Effect.runPromise(
      serveCandidateSlot(
        JSON.stringify({ ...command, challenge }),
        store,
        async (request) => {
          expect(request.spec.terms).toEqual(["audi"]);
          expect(request.references).toHaveLength(1);
          sends++;

          return page;
        },
        version,
        () => now,
      ),
    );

  const result = await run(command.challenge);
  expect(result.result).toEqual(page);
  expect(result.buyerSha256).toBe(digest(bytes));
  expect(await run(command.challenge)).toEqual(result);
  await expect(run("1".repeat(64))).rejects.toThrow("earlier candidate measurement");
  expect(sends).toBe(1);
});

test("rejects noncanonical input, unknown hour, digest, unselected slots and late attempts before dispatch", async () => {
  let sends = 0;

  const search = async () => {
    sends++;

    return page;
  };

  for (const [body, change, time] of [
    [bytes, { buyerSha256: "c".repeat(64) }, now],
    [bytes + "\n", { buyerSha256: digest(bytes + "\n") }, now],
    [bytes, { index: 1 }, now],
    [bytes, { slot: 1 }, now],
    [bytes, { slot: 16 }, now],
    [bytes, { spec: { query: "forbidden" } }, now],
    [bytes, {}, now - 2],
    [bytes, {}, EXPIRES],
  ] as const) {
    await expect(
      Effect.runPromise(
        serveCandidateSlot(
          JSON.stringify({ ...command, ...change }),
          state(body).store,
          search,
          version,
          () => time,
        ),
      ),
    ).rejects.toThrow();
  }

  expect(sends).toBe(0);
});

test("a lost post-dispatch receipt prevents a second Worker call", async () => {
  const { store } = state();
  let sends = 0;

  const run = () =>
    Effect.runPromise(
      serveCandidateSlot(
        JSON.stringify(command),
        store,
        async () => {
          sends++;
          throw Error("synthetic lost outbound acknowledgement");
        },
        version,
        () => now,
      ),
    );

  await expect(run()).rejects.toThrow("failed after this slot was reserved");
  await expect(run()).rejects.toThrow("no completed measurement");
  expect(sends).toBe(1);
});

test("targets only the immutable project preview and emits bounded public Worker evidence", async () => {
  const urls: string[] = [];

  const transport = pinnedSearch(
    { origin, version, oracle: Redacted.make("test") },
    async (url, options) => {
      urls.push(String(url));
      expect(options?.redirect).toBe("error");
      expect(new Headers(options?.headers).get("authorization")).toBe("Bearer test");
      expect(JSON.parse(String(options?.body))).toMatchObject({ terms: ["audi"] });

      return Response.json({
        nbHits: 1,
        hits: [{ ...page.hits[0], arbitrary: "unprojected field" }],
        additional: "private",
      });
    },
  );

  const reply = await Effect.runPromise(
    serveCandidateSlot(JSON.stringify(command), state().store, transport, version, () => now),
  );

  expect(reply.result.hits).toEqual(page.hits);
  expect(urls).toEqual([
    "https://3b9273e6-junkyard-index-rewrite-api-parallel-test.augusdogus.workers.dev/internal/search",
  ]);
  expect(() =>
    pinnedSearch({ origin: "https://example.org", version, oracle: Redacted.make("test") }),
  ).toThrow();
});
