import { storedMatches } from "../../bounties/request-matches.ts";
import type { SnapshotReader } from "../../yard-snapshots/stored-object.ts";
import {
  type NearbySavedSearchBounty,
  type SavedSearchCommand,
  type SaveOnceResult,
  type SaveSearchOnce,
  type SavedSearchState,
} from "@junkyard-index/search/saved-search";
import { Config, Effect, Option, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { findNearbyBountiesForSavedSearches } from "../../bounties/nearby.ts";
import { accountSession } from "../session.ts";
import { billingOverview } from "../../subscriptions/billing-service.ts";
import {
  listSavedSearches,
  mutateSavedSearch,
  saveSearchOnce,
  savedSearchDiscordReady,
  SavedSearchProblem,
} from "./store.ts";

type Failure = { status: 400 | 401 | 403 | 404 | 409 | 412 | 503; message: string };

export type SavedListResult = { state: SavedSearchState } | Failure;

export type SavedWriteResult = { id: string } | SaveOnceResult | Failure;

const localFixture = Config.option(Config.Redacted("PARALLEL_SAVED_SEARCH_FIXTURE"));

const productionWrites = Config.Boolean("JUNKYARD_PRODUCTION_WRITES").pipe(
  Config.withDefault(false),
);

const previewWrites = Config.Boolean("JUNKYARD_PREVIEW_WRITES").pipe(Config.withDefault(false));

const failure = {
  status: 503,
  message: "The saved-search rehearsal database could not be verified. No changes were made.",
} as const;

const unauthorized = { status: 401, message: "Sign in to access your saved searches." } as const;
const badFixture = () => new SavedSearchProblem(failure);

// Only local workerd binds the private nonce. Alchemy deploys no such binding.
const fixtureNonce = Effect.gen(function* () {
  const value = yield* localFixture;

  if (Option.isNone(value)) return null;
  const nonce = Redacted.value(value.value);

  if (!Schema.is(Schema.String.check(Schema.isUUID(4)))(nonce)) return yield* badFixture();
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{
    ready: boolean;
  }>`SELECT current_database() = 'jyi_saved_search_fixture'
    AND (inet_server_addr() IS NULL OR inet_server_addr() IN ('127.0.0.1'::inet, '::1'::inet))
    AND current_setting('junkyard.saved_search_fixture', true) = ${nonce} AS ready`;

  if (row?.ready !== true) return yield* badFixture();

  return nonce;
});

const currentPublication = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{
    cursor: string | null;
  }>`SELECT alerts.current_publication_sequence()::text AS cursor`;

  if (!row?.cursor || !/^\d+$/u.test(row.cursor) || !Number.isSafeInteger(Number(row.cursor)))
    return yield* new SavedSearchProblem({
      status: 503,
      message:
        "The alert publication cursor has not been verified. No saved-search changes were applied.",
    });

  return Number(row.cursor);
}).pipe(Effect.mapError(badFixture));

const tierFor = (userId: string) =>
  billingOverview(userId).pipe(
    Effect.map((state) => {
      switch (state) {
        case "active-full":
          return "full" as const;
        case "active-lite":
          return "lite" as const;
        case "unavailable":
          return "unconfirmed" as const;
        default:
          return "free" as const;
      }
    }),
  );

const domainFailure = (error: SavedSearchProblem): Failure => ({
  status: error.status,
  message: error.message,
});

export const readSavedSearches = Effect.fnUntraced(
  function* (cookie: string, secret: Redacted.Redacted<string>) {
    const writable =
      (yield* productionWrites) || (yield* previewWrites) || Boolean(yield* fixtureNonce);

    if (!writable) return { state: { owner: "vercel" } } satisfies SavedListResult;
    const userId = cookie ? yield* accountSession(cookie, secret) : null;

    if (!userId) return unauthorized;

    const [tier, discordReady, searches] = yield* Effect.all(
      [tierFor(userId), savedSearchDiscordReady(userId), listSavedSearches(userId)],
      { concurrency: "unbounded" },
    );

    return {
      state: { owner: "candidate", tier, discordReady, searches },
    } satisfies SavedListResult;
  },
  Effect.catchTag("SavedSearchProblem", (error) => Effect.succeed(domainFailure(error))),
);

export const readNearbyBounties = Effect.fnUntraced(function* (
  cookie: string,
  secret: Redacted.Redacted<string>,
  snapshots: SnapshotReader,
) {
  const none: readonly NearbySavedSearchBounty[] = [];
  const userId = cookie ? yield* accountSession(cookie, secret) : null;

  if (!userId) return none;

  return yield* findNearbyBountiesForSavedSearches(
    userId,
    yield* listSavedSearches(userId),
    3,
    yield* storedMatches(snapshots),
  );
});

export const writeSavedSearch = Effect.fnUntraced(
  function* (
    cookie: string,
    secret: Redacted.Redacted<string>,
    command: SavedSearchCommand | SaveSearchOnce,
  ) {
    const writable =
      (yield* productionWrites) || (yield* previewWrites) || Boolean(yield* fixtureNonce);

    if (!writable)
      return {
        status: 409,
        message: "Vercel owns saved-search changes during the parallel run.",
      } as const;
    const userId = cookie ? yield* accountSession(cookie, secret) : null;

    if (!userId) return unauthorized;

    if (command.action === "save_once")
      return yield* saveSearchOnce(userId, yield* tierFor(userId), command, currentPublication);

    // Downgraded accounts may still delete searches and stop notifications, even when billing is unavailable.
    const needsTier =
      command.action !== "delete" && !(command.action === "alerts" && !command.enabled);

    const tier = needsTier ? yield* tierFor(userId) : "unconfirmed";

    return yield* mutateSavedSearch(userId, tier, command, currentPublication);
  },
  Effect.catchTag("SavedSearchProblem", (error) => Effect.succeed(domainFailure(error))),
);
