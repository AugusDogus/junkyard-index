import { expect, test } from "bun:test";
import type { BuyerEvent } from "@junkyard-index/marketing/buyer-events";
import type { SaveOnceResult } from "@junkyard-index/search/saved-search";
import { SearchUrl } from "@junkyard-index/search/url";
import { Result } from "effect";
import { SaveSearch, type SaveFailure } from "./save-search.ts";

const parse = (query: string) => SearchUrl.parse(new URLSearchParams(query));
const ID = "550e8400-e29b-41d4-a716-446655440000";

const held = (query: string, origin: SearchUrl["area"] | null = null) => {
  const form = SaveSearch.form(parse(query), origin);

  if (!form) throw new Error("This search can be saved");

  return { id: ID, savedAt: Date.now(), form };
};

async function send(answer: Result.Result<SaveOnceResult, SaveFailure>, query = "q=honda+civic") {
  const events: BuyerEvent[] = [];
  const order: string[] = [];

  const outcome = await SaveSearch.send(held(query), {
    post: async (command) => {
      order.push(command.action);
      await Promise.resolve();
      order.push("answered");

      return answer;
    },
    record: (event) => {
      order.push(event.event);
      events.push(event);
    },
  });

  return { outcome, events, order };
}

test("a search is held under the name the save window suggests, without alerts", () => {
  expect(SaveSearch.command(held("q=honda+civic&minYear=2016&maxYear=2018"))).toEqual({
    action: "save_once",
    requestId: ID,
    name: "2016-2018 honda civic",
    query: "honda civic",
    filters: {
      yardTypes: ["self_service"],
      minYear: 2016,
      maxYear: 2018,
      sortBy: "newest",
    },
  });
});

test("filters a free account cannot use are saved, as in the save window", () => {
  expect(held("q=civic&makes=HONDA&states=Texas").form.filters).toMatchObject({
    makes: ["HONDA"],
    states: ["Texas"],
  });
});

test("the area is saved with a radius, and a radius without a location blocks save_once", () => {
  expect(SaveSearch.form(parse("q=civic&radius=50"), null)).toBeNull();
  expect(SaveSearch.form(parse("radius=50"), null)).toBeNull();

  const form = SaveSearch.form(parse("q=civic&radius=50"), { lat: 30, lng: -97 });
  expect(form?.filters.near).toEqual({ lat: 30, lng: -97, radiusMiles: 50 });

  const noRadius = SaveSearch.form(parse("q=civic"), null);
  expect(noRadius?.query).toBe("civic");
  expect(noRadius?.filters.near).toBeUndefined();
});

test("a search without a name to suggest, or that cannot be saved, needs the save window", () => {
  expect(SaveSearch.form(parse(""), null)).toBeNull();
  expect(SaveSearch.form(parse("q=1HGCM*"), null)).toBeNull();
});

test("only a changed search counts as changed", () => {
  const { form } = held("q=civic&radius=50", { lat: 30, lng: -97 });
  expect(SaveSearch.matches(form, parse("q=civic+&radius=50&saveSearch=1&sort=distance"))).toBe(
    true,
  );
  expect(SaveSearch.matches(form, parse("q=civic&radius=100"))).toBe(false);
  expect(SaveSearch.matches(form, parse("q=accord&radius=50"))).toBe(false);
});

for (const tier of ["free", "lite", "full"] as const)
  test(`a confirmed save reports saved_search_created once, with the ${tier} plan`, async () => {
    const { events, order } = await send(
      Result.succeed({ outcome: "saved", id: ID, name: "honda civic", tier }),
    );

    expect(order).toEqual(["save_once", "answered", "saved_search_created"]);
    expect(events).toEqual([
      {
        event: "saved_search_created",
        properties: {
          tier,
          has_query: true,
          has_filters: true,
          email_alerts_enabled: false,
          discord_alerts_enabled: false,
        },
      },
    ]);
  });

test("nothing new saved means no saved_search_created", async () => {
  const same = { outcome: "already_saved", id: ID, name: "civic", tier: "free" } as const;
  expect((await send(Result.succeed(same))).events).toEqual([]);
  expect((await send(Result.succeed({ outcome: "limit" }))).events).toEqual([]);

  const failed = await send(Result.fail({ status: 503, message: "Try again." }));
  expect(failed.outcome).toEqual({ outcome: "failed", status: 503, message: "Try again." });
  expect(failed.events.map(({ event }) => event)).toEqual(["saved_search_failed"]);

  // Coming back without signing in is not a failed save.
  expect((await send(Result.fail({ status: 401, message: "" }))).events).toEqual([]);
});
