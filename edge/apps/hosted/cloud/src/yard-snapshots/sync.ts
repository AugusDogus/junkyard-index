import { effectiveLastSeenAtSql } from "@junkyard-index/inventory/effective-last-seen";
import { PublishedVehicle } from "@junkyard-index/inventory/published-vehicle";
import { YardPathRedirect } from "@junkyard-index/inventory/yard-path-redirect";
import { Cause, Clock, Effect, Option, Schema, Semaphore } from "effect";
import { SqlClient } from "effect/sql";
import { readSearchVisibility } from "../search-visibility.ts";
import { readBodyClasses } from "../stand-ins.ts";
import { StoredYardContext } from "../yard/stored-context.ts";
import { listingFields, YardSnapshotFormat, type SnapshotIndex } from "./format.ts";
import { cleanUp, pack, unpack, versionedKey } from "./objects.ts";
import type { SnapshotReader } from "./reader.ts";
import { readDirectorySitemaps, readSiteDirectory } from "./site-directory.ts";

/** How often a yard that could not be stored is tried again while nothing else changes. */
const RETRY_STUCK_MS = 10 * 60_000;

export interface SnapshotStore extends SnapshotReader {
  readonly head: (key: string) => Effect.Effect<string | null, unknown>;
  readonly write: (key: string, bytes: Uint8Array) => Effect.Effect<void, unknown>;
  /** Replaces an object only while its etag is `etag`, or only while it is absent when null. */
  readonly swap: (
    key: string,
    bytes: Uint8Array,
    etag: string | null,
  ) => Effect.Effect<boolean, unknown>;
  /** Takes at most 1,000 keys. */
  readonly remove: (keys: readonly string[]) => Effect.Effect<void, unknown>;
}

class YardNotStored extends Schema.TaggedError<YardNotStored>()("YardNotStored", {
  message: Schema.String,
}) {}

const clock = Schema.NullOr(Schema.Finite);

const YardRow = Schema.Struct({
  path: Schema.String,
  source: Schema.NonEmptyString,
  code: Schema.NonEmptyString,
  // Decoded with the yard's cars, so one yard this release cannot read stops only itself.
  context: Schema.Unknown,
  marker: Schema.String,
  lastPublishedAt: clock,
  yardUpdatedAt: clock,
});

const decodeContext = Schema.decodeUnknownEffect(StoredYardContext);
const CarRows = Schema.Array(Schema.Struct({ car: Schema.Array(Schema.Json) }));
const PathRows = Schema.Array(Schema.Struct({ from: Schema.String, to: Schema.String }));

const yardId = ({ source, code }: { readonly source: string; readonly code: string }) =>
  JSON.stringify([source, code]);

/** A yard confirmed after its context was written shows the later time. */
function confirmed(
  context: typeof StoredYardContext.Type,
  { lastPublishedAt, yardUpdatedAt }: typeof YardRow.Type,
): typeof StoredYardContext.Type {
  const latest = Math.max(lastPublishedAt ?? 0, yardUpdatedAt ?? 0);

  if (
    latest <= 0 ||
    (!context.checkUnknown && context.checkedAt !== null && latest <= context.checkedAt)
  )
    return context;

  return {
    ...context,
    checkedAt: Math.max(context.checkedAt ?? 0, latest),
    checkUnknown: false,
    yard: {
      ...context.yard,
      check: {
        at: Math.max(context.yard.check?.at ?? 0, latest),
        lastArrivalAt: context.yard.check?.lastArrivalAt ?? null,
      },
    },
  };
}

const readYards = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* Schema.decodeUnknownEffect(Schema.Array(YardRow))(
    yield* sql`SELECT path, source, code, context, "lastPublishedAt", "yardUpdatedAt",
      jsonb_build_array("lastPublishedAt", "yardUpdatedAt", "lastDepartedAt",
        context #> '{yard,publishedAt}', context->'checkedAt', context #> '{yard,count}')::text AS marker
      FROM (
        SELECT c.path, c.source, c.code, c.context,
          (SELECT max(p.committed_at)::float8 FROM inventory.crawl_publication p
            WHERE p.source=c.source AND p.yard=c.code) AS "lastPublishedAt",
          (SELECT NULLIF(y.updated_at, 0)::float8 FROM inventory.yard y
            WHERE y.source=c.source AND y.code=c.code) AS "yardUpdatedAt",
          (SELECT max(d.departed_at)::float8 FROM inventory.vehicle_departure d
            WHERE d.source=c.source AND d.location_code=c.code) AS "lastDepartedAt"
        FROM inventory.current_yard_context c
      ) yards ORDER BY path COLLATE "C"`,
  );
});

const readCars = Effect.fnUntraced(function* (
  { source, code }: typeof YardRow.Type,
  lastSeenPerYard: boolean,
) {
  const sql = yield* SqlClient.SqlClient;

  const columns = sql.csv(
    listingFields.map((field) =>
      field === "last_seen_at" && lastSeenPerYard
        ? effectiveLastSeenAtSql(sql, "v", "y")
        : sql`v.${sql(field)}`,
    ),
  );

  const found = yield* Schema.decodeUnknownEffect(CarRows)(
    yield* sql`SELECT json_build_array(${columns}) AS car FROM inventory.vehicle v
      LEFT JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
      WHERE v.source=${source} AND v.location_code=${code} AND v.missing_since_at IS NULL
      ORDER BY v.vin`,
  );

  const rows = yield* YardSnapshotFormat.decodeRows(
    listingFields,
    found.map(({ car }) => car),
  );

  const patterns = new Map(
    rows.flatMap((row) => {
      const pattern = PublishedVehicle.pattern(row.vin, row.year);

      return pattern === null ? [] : [[row.vin, pattern] as const];
    }),
  );

  const classes = yield* readBodyClasses(new Set(patterns.values()));

  const bodyClasses = new Map(
    [...patterns].flatMap(([vin, pattern]) => {
      const bodyClass = classes.get(pattern);

      return bodyClass ? [[vin, bodyClass] as const] : [];
    }),
  );

  return { rows, bodyClasses };
});

/** Recorded renames win, then the paths of the first directory, then the fixed list. */
const readRedirects = Effect.fnUntraced(function* (live: ReadonlySet<string>) {
  const sql = yield* SqlClient.SqlClient;

  const moved = yield* Schema.decodeUnknownEffect(PathRows)(
    yield* sql`SELECT o.path AS "from", c.path AS "to" FROM inventory.yard_page_context o
        JOIN inventory.current_yard_context c USING (source, code) WHERE c.path <> o.path
      UNION ALL SELECT r.old_path, c.path FROM inventory.yard_path_redirect r
        JOIN inventory.current_yard_context c USING (source, code) WHERE c.path <> r.old_path`,
  );

  const redirects = new Map([...YardPathRedirect.historical].filter(([, to]) => live.has(to)));

  for (const { from, to } of moved) redirects.set(from, to);

  for (const path of live) redirects.delete(path);

  return Object.fromEntries(redirects);
});

const readPrior = Effect.fnUntraced(function* (store: SnapshotStore) {
  const etag = yield* store.head(YardSnapshotFormat.indexKey);

  if (etag === null) return { etag, index: null };
  const bytes = yield* store.read(YardSnapshotFormat.indexKey);

  // An index this code cannot read is rebuilt from the database, like a missing one.
  const index = bytes
    ? yield* unpack(bytes).pipe(
        Effect.flatMap(YardSnapshotFormat.decodeIndex),
        Effect.option,
        Effect.map(Option.getOrNull),
      )
    : null;

  return { etag, index };
});

const keysOf = (index: SnapshotIndex) =>
  new Set([
    index.taxonomy,
    ...(index.directory === undefined ? [] : [index.directory]),
    ...Object.values(index.yards).flatMap(({ content }) =>
      content ? [content.context, content.cars] : [],
    ),
  ]);

const Head = Schema.Tuple([
  Schema.Struct({
    revision: Schema.String,
    committedAt: Schema.Finite,
    lastSeenPerYard: Schema.Boolean,
  }),
]);

type SnapshotSync =
  | { readonly status: "busy" | "current" | "superseded" }
  | { readonly status: "published"; readonly yards: number; readonly stuck: readonly string[] };

/**
 * Makes the stored snapshots match the last committed publication. It compares rather than
 * listens, so a run that failed or never happened is repaired by the next one. A yard that
 * cannot be stored keeps its last version and does not hold up the others.
 */
export const syncYardSnapshots = Effect.fnUntraced(function* (
  store: SnapshotStore,
  /**
   * `stuck` also tries again, at once, the yards that could not be stored. `all` reads and writes
   * every yard again, for a change no publication recorded or an object that cannot be read.
   */
  scope: "changed" | "stuck" | "all" = "changed",
) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;

      // The lock comes first, so this run reads the database no earlier than the last finished run.
      const [{ alone }] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([Schema.Struct({ alone: Schema.Boolean })]),
      )(
        yield* sql`SELECT pg_try_advisory_xact_lock(hashtext('inventory.yard_snapshots'), 0) AS alone`,
      );

      if (!alone) return { status: "busy" } satisfies SnapshotSync;

      const now = yield* Clock.currentTimeMillis;
      const { etag, index: prior } = yield* readPrior(store);

      // The row version also changes when a repair rewrites the directory at the same commit time.
      const [{ revision, committedAt, lastSeenPerYard }] = yield* Schema.decodeUnknownEffect(Head)(
        yield* sql`SELECT concat_ws(':', p.captured_at, n.committed_at, n.xmin) AS revision,
            coalesce(n.committed_at, p.captured_at)::float8 AS "committedAt",
            (SELECT count(*) = 2 FROM pg_attribute WHERE NOT attisdropped AND (attrelid, attname) IN (
              ('inventory.yard'::regclass, 'last_seen_at'),
              ('inventory.vehicle'::regclass, 'kept_last_seen_at'))) AS "lastSeenPerYard"
          FROM inventory.yard_page_publication p LEFT JOIN inventory.native_yard_directory n USING(singleton)`,
      );

      // Without an answer every yard keeps the one it had, as the page itself used to do.
      const visibility = yield* sql.withTransaction(readSearchVisibility(now)).pipe(
        Effect.tapCause((cause) => Effect.logError("Could not read which yards are hidden", cause)),
        Effect.option,
      );

      const isHidden = (yard: { source: string; code: string }, before: boolean) =>
        Option.match(visibility, {
          onNone: () => before,
          onSome: ({ isYardHidden }) => isYardHidden(yard.source, yard.code),
        });

      const hasSitemaps = (yield* store.head(YardSnapshotFormat.sitemapsKey)) !== null;

      if (
        scope !== "all" &&
        prior?.revision === revision &&
        // Site-wide data that is missing is due now; what could not be stored waits its turn.
        ((prior.directory !== undefined && hasSitemaps) || prior.stuck.length > 0) &&
        (prior.stuck.length === 0 ||
          (scope === "changed" && now - prior.syncedAt < RETRY_STUCK_MS)) &&
        Object.values(prior.yards).every((yard) => yard.hidden === isHidden(yard, yard.hidden))
      )
        return { status: "current" } satisfies SnapshotSync;

      const put = Effect.fnUntraced(function* (folder: string, text: string, known: string | null) {
        const reused = scope === "all" ? null : known;
        const key = versionedKey(YardSnapshotFormat.folder(folder), text, reused, now);

        if (key !== reused) yield* store.write(key, pack(text));

        return key;
      });

      const [{ taxonomy }] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([Schema.Struct({ taxonomy: Schema.String })]),
      )(yield* sql`SELECT taxonomy::text AS taxonomy FROM inventory.current_yard_taxonomy`);

      const rows = yield* readYards;
      // By source and code, so a yard whose URL changed is still the same yard.
      const before = new Map(Object.values(prior?.yards ?? {}).map((yard) => [yardId(yard), yard]));
      const since = new Map(prior?.stuck.map((yard) => [yard.path, yard.since]));
      const stuck: SnapshotIndex["stuck"][number][] = [];
      const oneRead = yield* Semaphore.make(1);
      let changed = 0;

      // A savepoint per yard: a query that fails would otherwise end the whole transaction.
      const readOne = (row: typeof YardRow.Type) =>
        oneRead.withPermit(sql.withTransaction(readCars(row, lastSeenPerYard)));

      const storeYard = Effect.fnUntraced(function* (
        row: typeof YardRow.Type,
        known: SnapshotIndex["yards"][string] | null,
      ) {
        const context = yield* decodeContext(row.context);
        let cars = known?.content?.cars ?? null;

        if (scope === "all" || cars === null || known?.marker !== row.marker) {
          const read = yield* readOne(row);

          // Only a write outside the publish step can do this.
          if (context.yard.dormant === null && read.rows.length !== context.yard.count)
            return yield* new YardNotStored({
              message: `The yard lists ${read.rows.length} cars and its publication counted ${context.yard.count}.`,
            });

          cars = yield* put(
            YardSnapshotFormat.carsFolder(row.source, row.code),
            YardSnapshotFormat.encodeCars(read),
            cars,
          );
          changed += 1;
        }

        return {
          cars,
          context: yield* put(
            "context",
            JSON.stringify(confirmed(context, row)),
            known?.content?.context ?? null,
          ),
        };
      });

      // One SQL connection reads the yards in turn while finished ones upload. Two at a time,
      // because a large yard is tens of megabytes before it is packed.
      const yards = yield* Effect.forEach(
        rows,
        Effect.fnUntraced(function* (row) {
          const { path, source, code, marker } = row;
          const known = before.get(yardId(row)) ?? null;
          const hidden = isHidden(row, known?.hidden ?? false);

          const content = yield* storeYard(row, known).pipe(
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
              stuck.push({ path, since: since.get(path) ?? committedAt });

              return Effect.logError("A yard could not be stored and keeps its last version", {
                source,
                code,
                cause: Cause.pretty(cause).slice(0, 1_000),
              }).pipe(Effect.as(null));
            }),
          );

          return [
            path,
            content
              ? { source, code, marker, hidden, content }
              : {
                  source,
                  code,
                  marker: known?.marker ?? "",
                  hidden,
                  content: known?.content ?? null,
                },
          ] as const;
        }),
        { concurrency: 2 },
      );

      // Like a yard: what cannot be stored keeps its last version and shows in the status.
      const storeSiteWide = <A, E>(
        name: "directory" | "sitemaps",
        work: Effect.Effect<A, E, SqlClient.SqlClient>,
      ) =>
        sql.withTransaction(work).pipe(
          Effect.asSome,
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
            stuck.push({ path: name, since: since.get(name) ?? committedAt });

            return Effect.logError(
              "Site-wide data could not be stored and keeps its last version",
              {
                name,
                cause: Cause.pretty(cause).slice(0, 1_000),
              },
            ).pipe(Effect.as(Option.none<A>()));
          }),
        );

      const directory = Option.getOrElse(
        yield* storeSiteWide(
          "directory",
          readSiteDirectory(now).pipe(
            Effect.flatMap((value) =>
              put("directory", JSON.stringify(value), prior?.directory ?? null),
            ),
          ),
        ),
        () => prior?.directory,
      );

      yield* storeSiteWide(
        "sitemaps",
        readDirectorySitemaps.pipe(
          Effect.flatMap((value) =>
            store.write(YardSnapshotFormat.sitemapsKey, pack(JSON.stringify(value))),
          ),
        ),
      );

      const next = {
        revision,
        committedAt,
        taxonomy: yield* put("taxonomy", taxonomy, prior?.taxonomy ?? null),
        yards: Object.fromEntries(yards),
        redirects: yield* readRedirects(new Set(rows.map((row) => row.path))),
        stuck,
        syncedAt: now,
      };

      const index: SnapshotIndex = directory === undefined ? next : { ...next, directory };

      const swapped = yield* store.swap(
        YardSnapshotFormat.indexKey,
        pack(JSON.stringify(index)),
        etag,
      );

      if (!swapped) return { status: "superseded" } satisfies SnapshotSync;

      yield* cleanUp(
        store,
        YardSnapshotFormat.retiredKey,
        prior ? keysOf(prior) : new Set(),
        keysOf(index),
        now,
      );

      return {
        status: "published",
        yards: changed,
        stuck: stuck.map(({ path }) => path),
      } satisfies SnapshotSync;
    }),
  );
});
