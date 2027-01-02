import { yardsFile } from "@junkyard-index/marketing/yards-file";
import { Cause, Clock, Effect, Exit, Option, Schema } from "effect";
import { reportFailure, YardsStuck } from "../telemetry/sentry.ts";
import { isSnapshotStuckLate, type SnapshotIndex } from "../yard-snapshots/format.ts";
import { cleanUp, contentOf, pack, unpack, versionedKey } from "../yard-snapshots/objects.ts";
import { createYardSnapshots } from "../yard-snapshots/reader.ts";
import type { SiteDirectory } from "../yard-snapshots/site-directory.ts";
import type { SnapshotStore } from "../yard-snapshots/sync.ts";
import { buildSite } from "./build.ts";
import { SiteSnapshotFormat, type SiteIndex, type SiteObjects } from "./format.ts";

/** Longer than a Worker may run, so only a run that died is ever replaced. */
const CLAIM_MS = 16 * 60_000;

/**
 * When site-wide pages change: once per deployment, or also every so many minutes while yards
 * publish. This is the only place that decides it.
 */
export type SiteRefresh = "release" | { readonly everyMinutes: number };

export const SiteRefresh = {
  parse: (value: string): Option.Option<SiteRefresh> => {
    if (value === "release") return Option.some("release");

    return /^[1-9]\d{0,3}$/u.test(value)
      ? Option.some({ everyMinutes: Number(value) })
      : Option.none();
  },
} as const;

const utcDay = (at: number) => Math.floor(at / 86_400_000);

function due(
  prior: SiteIndex | null,
  refresh: SiteRefresh,
  release: number,
  yards: SnapshotIndex,
  now: number,
) {
  // An older Worker can still run during a deploy, and must not undo what the deploy stored.
  if (prior === null || prior.release < release) return true;

  if (refresh === "release") return false;

  const hasOverdueMissing = yards.stuck.some(
    ({ path, since }) =>
      isSnapshotStuckLate(since, now) &&
      (path === "directory" || yards.yards[path]?.content === null),
  );

  // Labels such as "Last checked" move with the calendar even when no yard publishes.
  return (
    now - prior.builtAt >= refresh.everyMinutes * 60_000 &&
    (prior.revision !== yards.revision ||
      yards.syncedAt > prior.builtAt ||
      hasOverdueMissing ||
      utcDay(prior.builtAt) !== utcDay(now))
  );
}

/**
 * Paths from a published site refresh that warrant a `YardsStuck` alert:
 * - Any yard that fell back to an older object (`fellBack`), because the yard snapshot sync does
 *   not know a stored R2 object is unreadable or corrupt and will not retry it automatically.
 * - Any yard left out (`leftOut`) whose snapshot has been missing past `SNAPSHOT_LATE_AFTER_MINUTES`,
 *   or that has no active catch-up timestamp within the grace window.
 */
function siteRefreshOverdueStuck(
  yards: SnapshotIndex,
  directory: SiteDirectory,
  result: { readonly leftOut: readonly string[]; readonly fellBack: readonly string[] },
  now: number,
): readonly string[] {
  const stuckSince = new Map(yards.stuck.map(({ path, since }) => [path, since]));

  const confirmedAtByKey = new Map(
    directory.yards.map((yard) => [
      `${yard.source}:${yard.code}`,
      yard.confirmedAt ?? yard.check?.at ?? null,
    ]),
  );

  const overdueLeftOut = result.leftOut.filter((path) => {
    const stuckAt = stuckSince.get(path);

    if (stuckAt !== undefined) return isSnapshotStuckLate(stuckAt, now);

    // A yard missing from `index.yards` entirely (`source:code`) can come from a stale directory
    // snapshot (`"directory"` is stuck) or a freshly confirmed yard whose context has not synced
    // yet. Apply the same grace window to that timestamp; otherwise alert immediately.
    if (!(path in yards.yards)) {
      const directoryStuckAt = stuckSince.get("directory");

      if (directoryStuckAt !== undefined) return isSnapshotStuckLate(directoryStuckAt, now);
      const confirmedAt = confirmedAtByKey.get(path) ?? null;

      if (confirmedAt !== null) return isSnapshotStuckLate(confirmedAt, now);
    }

    return true;
  });

  return [...overdueLeftOut, ...result.fellBack];
}

const Claim = Schema.fromJsonString(Schema.Struct({ at: Schema.Finite }));

const Unpublished = Schema.fromJsonString(Schema.Array(Schema.NonEmptyString));

const readStored = Effect.fnUntraced(function* <A, E>(
  store: SnapshotStore,
  key: string,
  decode: (text: string) => Effect.Effect<A, E>,
) {
  const etag = yield* store.head(key);
  const bytes = etag === null ? null : yield* store.read(key);

  // One this code cannot read is replaced, like a missing one.
  const value = bytes
    ? yield* unpack(bytes).pipe(Effect.flatMap(decode), Effect.option, Effect.map(Option.getOrNull))
    : null;

  return { etag, value };
});

const keysOf = (index: SiteIndex) => new Set([...Object.values(index.objects), ...index.cars]);

/**
 * Rebuilds the site-wide pages when they are due. It reads only stored snapshots. A run that fails
 * leaves the last version live and is due again at once. It also leaves a list of what it wrote,
 * so the next run writes only what changed since, and the one that succeeds retires the rest.
 */
export const refreshSite = Effect.fnUntraced(function* (
  store: SnapshotStore,
  options: { readonly refresh: SiteRefresh; readonly release: number },
) {
  const now = yield* Clock.currentTimeMillis;

  const { etag, value: prior } = yield* readStored(
    store,
    SiteSnapshotFormat.indexKey,
    SiteSnapshotFormat.decodeIndex,
  );

  // A new isolate-sized cache per run: it must not outlive the run or share memory with another.
  const snapshots = createYardSnapshots();
  const yards = yield* snapshots.readIndex(store);

  if (yards.directory === undefined) return { status: "waiting" as const };

  if (!due(prior, options.refresh, options.release, yards, now))
    return { status: "current" as const };

  const claim = yield* readStored(
    store,
    SiteSnapshotFormat.claimKey,
    Schema.decodeUnknownEffect(Claim),
  );

  if (claim.value && now - claim.value.at < CLAIM_MS) return { status: "busy" as const };

  const { value: listed } = yield* readStored(
    store,
    SiteSnapshotFormat.unpublishedKey,
    Schema.decodeUnknownEffect(Unpublished),
  );

  if (
    !(yield* store.swap(SiteSnapshotFormat.claimKey, pack(JSON.stringify({ at: now })), claim.etag))
  )
    return { status: "busy" as const };

  const unpublished = listed ?? [];
  const reusable = new Map(unpublished.map((key) => [contentOf(key), key]));
  const written: string[] = [];

  const put = Effect.fnUntraced(function* (folder: string, text: string, known: string | null) {
    const key = versionedKey(SiteSnapshotFormat.folder(folder), text, known, now);

    if (key === known) return key;

    const earlier = reusable.get(contentOf(key));

    if (earlier !== undefined && (yield* store.head(earlier)) !== null) return earlier;

    yield* store.write(key, pack(text));
    written.push(key);

    return key;
  });

  return yield* Effect.gen(function* () {
    const directory = yield* snapshots.readDirectory(store, yards.directory ?? "");
    const site = yield* buildSite(store, yards, directory, now);

    // The home page names this file by its content as the page reads it back, so name it the same
    // way. Pages that are still open download it, so it is never deleted.
    const landing = JSON.stringify(site.objects.landing);
    const yardList = yardsFile((yield* SiteSnapshotFormat.decodeLanding(landing)).yards);
    const yardListKey = "v1" + yardList.path;

    if ((yield* store.head(yardListKey)) === null)
      yield* store.write(yardListKey, new TextEncoder().encode(yardList.body));

    const putObject = (name: keyof SiteObjects) =>
      put(name, JSON.stringify(site.objects[name]), prior?.objects[name] ?? null);

    const next: SiteIndex = {
      revision: yards.revision,
      release: options.release,
      builtAt: now,
      carsAt: site.carsAt,
      objects: {
        directory: yield* putObject("directory"),
        landing: yield* putObject("landing"),
        overview: yield* putObject("overview"),
        carSitemap: yield* putObject("carSitemap"),
        routes: yield* putObject("routes"),
      },
      cars: yield* Effect.forEach(
        Array.from({ length: SiteSnapshotFormat.shards }, (_, number) => number),
        (number) =>
          Effect.flatMap(site.shard(number), (shard) =>
            put("cars/" + number, JSON.stringify(shard), prior?.cars[number] ?? null),
          ),
        { concurrency: 4 },
      ),
    };

    const swapped = yield* store.swap(
      SiteSnapshotFormat.indexKey,
      pack(JSON.stringify(next)),
      etag,
    );

    if (!swapped) return { status: "superseded" as const };

    yield* cleanUp(
      store,
      SiteSnapshotFormat.retiredKey,
      new Set([...(prior ? keysOf(prior) : []), ...unpublished]),
      keysOf(next),
      now,
    );

    const overdueStuck = siteRefreshOverdueStuck(yards, directory, site, now);

    return {
      status: "published" as const,
      written: written.length,
      fellBack: site.fellBack,
      leftOut: site.leftOut,
      overdueStuck,
    };
  }).pipe(
    Effect.onExit((exit) => {
      const published = Exit.isSuccess(exit) && exit.value.status === "published";

      if (published ? listed === null : written.length === 0) return Effect.void;

      return (
        published
          ? store.remove([SiteSnapshotFormat.unpublishedKey])
          : store.write(
              SiteSnapshotFormat.unpublishedKey,
              pack(JSON.stringify([...unpublished, ...written])),
            )
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not update the list of unpublished site files", cause),
        ),
      );
    }),
    Effect.ensuring(store.remove([SiteSnapshotFormat.claimKey]).pipe(Effect.ignore)),
  );
});

/**
 * Runs one site-page refresh and reports `YardsStuck` only for `fellBack` yards and `leftOut`
 * yards stuck at least `SNAPSHOT_LATE_AFTER_MINUTES`, matching `/api/status`.
 */
export const runSiteRefresh = (
  store: SnapshotStore,
  options: { readonly refresh: SiteRefresh; readonly release: number },
) =>
  Effect.gen(function* () {
    const result = yield* refreshSite(store, options);

    if (result.status !== "current") yield* Effect.logInfo("Site page refresh", result);

    if (result.status === "published" && result.overdueStuck.length > 0)
      yield* reportFailure("site.refresh")(
        Cause.fail(new YardsStuck({ paths: result.overdueStuck.slice(0, 20) })),
      );

    return result;
  }).pipe(
    Effect.tapCause(reportFailure("site.refresh")),
    Effect.tapCause((cause) => Effect.logError("Site page refresh failed", cause)),
  );
