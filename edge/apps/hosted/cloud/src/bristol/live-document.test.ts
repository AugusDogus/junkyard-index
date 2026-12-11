import { expect, test } from "bun:test";
import { Effect } from "effect";
import { ALSHNED_CONTACT } from "@junkyard-index/crawlers/alshned";
import { ReceiptUnavailable } from "@junkyard-index/crawlers/bristol-census";
import { liveDocument, type DocumentJournal } from "./live-document.ts";
import type { Received } from "./transport.ts";

const id = "06f65024-bb96-42ef-9153-80dff634256a";
const url = ALSHNED_CONTACT;

const failure = Effect.fail(
  new ReceiptUnavailable({ ordinal: 0, url, message: "Lost acknowledgment" }),
);

test("replays a saved receipt after completion acknowledgment loss without another admission or GET", async () => {
  let prior: Received | null = null;

  let admits = 0,
    sends = 0,
    finishes = 0;

  const journal: DocumentJournal = {
    intent: Effect.succeed(id),
    prior: () => Effect.sync(() => prior),
    save: (_, value) =>
      Effect.sync(() => {
        prior = value;
      }),
  };

  const read = liveDocument(0, url, journal, {
    now: () => 0,
    admit: () =>
      Effect.sync(() => {
        admits++;

        return { decision: "send", validForMs: 1000 } as const;
      }),
    send: async () => {
      sends++;

      return new Response("<p>Bristol</p>", { headers: { "content-type": "text/html" } });
    },
    finish: (completion) => {
      expect(completion.id).toBe(id);

      return ++finishes === 1 ? failure : Effect.succeed(true);
    },
  });

  await Effect.runPromise(Effect.flip(read));
  expect(await Effect.runPromise(read)).toBe("<p>Bristol</p>");
  expect([admits, sends, finishes]).toEqual([1, 1, 2]);
});

test("a charged request with a missing receipt gets no second send", async () => {
  let admits = 0,
    sends = 0,
    finishes = 0;

  const read = liveDocument(
    0,
    url,
    {
      intent: Effect.succeed(id),
      prior: () => Effect.succeed(null),
      save: () => failure,
    },
    {
      now: () => 0,
      admit: (attempt) => {
        expect(attempt.id).toBe(id);

        return Effect.succeed(
          ++admits === 1 ? { decision: "send", validForMs: 1000 } : { decision: "defer" },
        );
      },
      send: async () => {
        sends++;

        return new Response("busy", { status: 429 });
      },
      finish: () => {
        finishes++;

        return Effect.succeed(true);
      },
    },
  );

  await Effect.runPromise(Effect.flip(read));
  expect((await Effect.runPromise(Effect.flip(read))).message).toContain("deferred");
  expect([admits, sends, finishes]).toEqual([2, 1, 0]);
});

test("a deferred request never calls the yard or closes a charge", async () => {
  let sends = 0,
    finishes = 0;

  const read = liveDocument(
    0,
    url,
    {
      intent: Effect.succeed(id),
      prior: () => Effect.succeed(null),
      save: () => failure,
    },
    {
      now: () => 0,
      admit: () => Effect.succeed({ decision: "defer" }),
      send: async () => {
        sends++;

        return new Response();
      },
      finish: () => {
        finishes++;

        return Effect.succeed(true);
      },
    },
  );

  expect((await Effect.runPromise(Effect.flip(read))).message).toContain("deferred");
  expect([sends, finishes]).toEqual([0, 0]);
});
