import { expect, test } from "bun:test";
import { Effect } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { savedSearchResponse } from "./route.ts";

test("only the nearby-bounties view runs the bounty scan", async () => {
  const calls: string[] = [];

  const account: Parameters<typeof savedSearchResponse>[0] = {
    readSavedSearches: () => {
      calls.push("searches");

      return Effect.succeed({
        state: { owner: "candidate", tier: "full", discordReady: false, searches: [] },
      });
    },
    readNearbyBounties: () => {
      calls.push("bounties");

      return Effect.succeed([]);
    },
    writeSavedSearch: () => Effect.succeed({ id: "unused" }),
  };

  const get = (search: string) =>
    savedSearchResponse(account).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request("https://junkyardindex.com/api/dashboard/saved-searches" + search),
        ),
      ),
      Effect.map(HttpServerResponse.toWeb),
      Effect.flatMap((response) => Effect.promise(() => response.json())),
      Effect.runPromise,
    );

  expect(await get("")).toMatchObject({ searches: [] });
  expect(calls).toEqual(["searches"]);
  expect(await get("?view=nearby-bounties")).toEqual([]);
  expect(calls).toEqual(["searches", "bounties"]);
});
