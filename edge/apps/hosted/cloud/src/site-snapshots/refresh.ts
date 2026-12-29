import { yardsFile } from "@junkyard-index/marketing/yards-file";
import { Clock, Effect, Option, Schema } from "effect";
import { cleanUp, pack, unpack, versionedKey } from "../yard-snapshots/objects.ts";
import { createYardSnapshots } from "../yard-snapshots/reader.ts";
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
  revision: string,
  now: number,
) {
  // An older Worker can still run during a deploy, and must not undo what the deploy stored.
  if (prior === null || prior.release < release) return true;

  if (refresh === "release") return false;

  // Labels such as "Last checked" move with the calendar even when no yard publishes.
  return (
    now - prior.builtAt >= refresh.everyMinutes * 60_000 &&
    (prior.revision !== revision || utcDay(prior.builtAt) !== utcDay(now))
  );
}

const Claim = Schema.fromJsonString(Schema.Struct({ at: Schema.Finite }));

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
 * leaves the last version live and is due again at once.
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

  if (!due(prior, options.refresh, options.release, yards.revision, now))
    return { status: "current" as const };

  const claim = yield* readStored(
    store,
    SiteSnapshotFormat.claimKey,
    Schema.decodeUnknownEffect(Claim),
  );

  if (claim.value && now - claim.value.at < CLAIM_MS) return { status: "busy" as const };

  if (
    !(yield* store.swap(SiteSnapshotFormat.claimKey, pack(JSON.stringify({ at: now })), claim.etag))
  )
    return { status: "busy" as const };

  let written = 0;

  const put = Effect.fnUntraced(function* (folder: string, text: string, known: string | null) {
    const key = versionedKey(SiteSnapshotFormat.folder(folder), text, known, now);

    if (key !== known) {
      yield* store.write(key, pack(text));
      written += 1;
    }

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
      prior ? keysOf(prior) : new Set(),
      keysOf(next),
      now,
    );

    return {
      status: "published" as const,
      written,
      fellBack: site.fellBack,
      leftOut: site.leftOut,
    };
  }).pipe(Effect.ensuring(store.remove([SiteSnapshotFormat.claimKey]).pipe(Effect.ignore)));
});
