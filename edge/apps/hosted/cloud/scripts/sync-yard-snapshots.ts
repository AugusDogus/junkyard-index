import { NodeServices } from "@effect/platform-node";
import { CredentialsFromEnv } from "@distilled.cloud/cloudflare/Credentials";
import { PgClient } from "@effect/sql-pg";
import { Config, Duration, Effect, Option, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { readSiteIndex } from "../src/site-snapshots/reader.ts";
import { refreshSite } from "../src/site-snapshots/refresh.ts";
import { siteRelease } from "../src/site-snapshots/release.ts";
import { YardSnapshotFormat } from "../src/yard-snapshots/format.ts";
import { createYardSnapshots, readDecoded } from "../src/yard-snapshots/reader.ts";
import { syncYardSnapshots, type SnapshotStore } from "../src/yard-snapshots/sync.ts";
import { assetPublisherSession } from "./asset-publisher-session.ts";

class SnapshotRequestFailed extends Schema.TaggedError<SnapshotRequestFailed>()(
  "SnapshotRequestFailed",
  { message: Schema.String },
) {}

const objectStore = (
  client: Effect.Success<ReturnType<typeof assetPublisherSession>>,
): SnapshotStore => {
  const request = (
    method: "GET" | "HEAD" | "PUT" | "DELETE",
    key: string,
    allowed: readonly number[] = [],
    init: RequestInit = {},
  ) =>
    Effect.tryPromise({
      try: () =>
        fetch(client.presign(key, { method, expiresIn: 60 }), {
          ...init,
          method,
          redirect: "error",
        }),
      catch: () =>
        new SnapshotRequestFailed({ message: `Could not reach R2 to ${method} ${key}. Retry.` }),
    }).pipe(
      Effect.filterOrFail(
        (response) => response.ok || allowed.includes(response.status),
        (response) =>
          new SnapshotRequestFailed({
            message: `R2 answered ${method} ${key} with HTTP ${response.status}. No index was replaced; retry.`,
          }),
      ),
    );

  const put = (key: string, bytes: Uint8Array, headers = {}, allowed: readonly number[] = []) =>
    request("PUT", key, allowed, { body: Uint8Array.from(bytes), headers });

  return {
    read: (key) =>
      request("GET", key, [404]).pipe(
        Effect.flatMap((response) =>
          response.ok
            ? Effect.promise(async () => new Uint8Array(await response.arrayBuffer()))
            : Effect.succeed(null),
        ),
      ),
    head: (key) =>
      request("HEAD", key, [404]).pipe(
        Effect.map((response) => (response.ok ? response.headers.get("etag") : null)),
      ),
    write: (key, bytes) => put(key, bytes).pipe(Effect.asVoid),
    swap: (key, bytes, etag) =>
      put(key, bytes, etag === null ? { "if-none-match": "*" } : { "if-match": etag }, [412]).pipe(
        Effect.map((response) => response.ok),
      ),
    remove: (keys) => Effect.forEach(keys, (key) => request("DELETE", key), { discard: true }),
  };
};

/** Fills the snapshots before a release that reads them. `--all` reads every yard again. */
const sync = Effect.gen(function* () {
  const client = yield* assetPublisherSession(
    yield* Config.NonEmptyString("YARD_SNAPSHOT_ACCOUNT"),
    yield* Config.NonEmptyString("YARD_SNAPSHOT_BUCKET"),
    "snapshots",
  ).pipe(Effect.provide(CredentialsFromEnv), Effect.provide(FetchHttpClient.layer));

  const database = PgClient.layer({
    host: yield* Config.NonEmptyString("PG_ORIGIN_HOST"),
    port: 6432,
    database: yield* Config.NonEmptyString("PG_ORIGIN_DATABASE"),
    username: yield* Config.NonEmptyString("PG_ORIGIN_USER"),
    password: yield* Config.Redacted("PG_ORIGIN_PASSWORD"),
    ssl: { rejectUnauthorized: true },
    maxConnections: 1,
    prepare: false,
    connectTimeout: Duration.seconds(30),
    connectRetries: 3,
  });

  const store = objectStore(client);

  // A release waits for this run, so a yard whose upload dropped is not left for ten minutes.
  const result = yield* syncYardSnapshots(
    store,
    process.argv.includes("--all") ? "all" : "stuck",
  ).pipe(Effect.provide(database));

  // Another run holds the lock, so the snapshots may not exist yet.
  if (result.status === "busy" || result.status === "superseded")
    return yield* new SnapshotRequestFailed({
      message: `Another snapshot sync is running (${result.status}). The live snapshots are intact; retry in a few minutes.`,
    });

  const { yards } = yield* createYardSnapshots().readIndex(store);
  const blank = Object.keys(yards).filter((path) => yards[path]?.content === null);

  if (blank.length > 0)
    return yield* new SnapshotRequestFailed({
      message: `${blank.length} yard pages would answer 503, because no version of them could be stored: ${blank.slice(0, 10).join(", ")}. The errors above say why. Nothing was released.`,
    });

  const site = yield* refreshSite(store, { refresh: "release", release: yield* siteRelease }).pipe(
    Effect.tapCause((cause) => Effect.logError("The site-wide pages' data was not built", cause)),
    Effect.option,
    Effect.map(Option.getOrNull),
  );

  if ((yield* store.head(YardSnapshotFormat.sitemapsKey)) === null)
    return yield* new SnapshotRequestFailed({
      message:
        "The directory sitemaps would answer 503, because they could not be stored. The errors above say why. Nothing was released.",
    });

  yield* readDecoded(store, YardSnapshotFormat.filtersKey, YardSnapshotFormat.decodeFilters).pipe(
    Effect.mapError(
      () =>
        new SnapshotRequestFailed({
          message:
            "The paid filter lists would answer 503, because they are missing or cannot be read. The errors above say why. Nothing was released.",
        }),
    ),
  );

  // The last version stays live, and the SitePages Worker tries again every minute.
  yield* readSiteIndex(store).pipe(
    Effect.mapError(
      () =>
        new SnapshotRequestFailed({
          message: `State pages would answer 503, because no version of their data is stored (${site?.status ?? "the error above says why"}). Nothing was released.`,
        }),
    ),
  );

  yield* Effect.logInfo("Snapshots are current", { yards: result, site });
});

await Effect.runPromise(sync.pipe(Effect.provide(NodeServices.layer)));
