import { PublishedVehicle } from "@junkyard-index/inventory/published-vehicle";
import { YardPathRedirect } from "@junkyard-index/inventory/yard-path-redirect";
import { DAY_MS } from "@junkyard-index/inventory/yard-freshness";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { readSearchVisibility } from "../search-visibility.ts";
import { readBodyClasses } from "../stand-ins.ts";
import { StoredYardContext } from "../yard/stored-context.ts";
import { listingFields, YardSnapshotFormat, type SnapshotIndex } from "./format.ts";
import type { SnapshotReader } from "./reader.ts";

/** Longer than any page render that could still be holding the index that named an object. */
const RETIRED_FOR_MS = DAY_MS;

export interface SnapshotStore extends SnapshotReader {
  readonly head: (key: string) => Effect.Effect<string | null, unknown>;
  readonly write: (key: string, bytes: Uint8Array) => Effect.Effect<void, unknown>;
  /** Replaces an object only while its etag is `etag`, or only while it is absent when null. */
  readonly swap: (
    key: string,
    bytes: Uint8Array,
    etag: string | null,
  ) => Effect.Effect<boolean, unknown>;
  readonly remove: (keys: readonly string[]) => Effect.Effect<void, unknown>;
}

const clock = Schema.NullOr(Schema.Finite);

const YardRows = Schema.Array(
  Schema.Struct({
    path: Schema.String,
    source: Schema.NonEmptyString,
    code: Schema.NonEmptyString,
    context: StoredYardContext,
    lastPublishedAt: clock,
    yardUpdatedAt: clock,
    lastDepartedAt: clock,
  }),
);

const CarRows = Schema.Array(Schema.Struct({ car: Schema.Array(Schema.Json) }));
const PathRows = Schema.Array(Schema.Struct({ from: Schema.String, to: Schema.String }));

/** A yard confirmed after its context was written shows the later time. */
function confirmed(row: (typeof YardRows.Type)[number]): typeof StoredYardContext.Type {
  const { context } = row;
  const latest = Math.max(row.lastPublishedAt ?? 0, row.yardUpdatedAt ?? 0);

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

const markerOf = ({
  context,
  lastPublishedAt,
  yardUpdatedAt,
  lastDepartedAt,
}: (typeof YardRows.Type)[number]) =>
  JSON.stringify([
    lastPublishedAt,
    yardUpdatedAt,
    lastDepartedAt,
    context.yard.publishedAt,
    context.checkedAt,
    context.yard.count,
  ]);

const readYards = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* Schema.decodeUnknownEffect(YardRows)(
    yield* sql`SELECT c.path, c.source, c.code, c.context,
      (SELECT max(p.committed_at)::float8 FROM inventory.crawl_publication p
        WHERE p.source=c.source AND p.yard=c.code) AS "lastPublishedAt",
      (SELECT NULLIF(y.updated_at, 0)::float8 FROM inventory.yard y
        WHERE y.source=c.source AND y.code=c.code) AS "yardUpdatedAt",
      (SELECT max(d.departed_at)::float8 FROM inventory.vehicle_departure d
        WHERE d.source=c.source AND d.location_code=c.code) AS "lastDepartedAt"
      FROM inventory.current_yard_context c ORDER BY c.path COLLATE "C"`,
  );
});

const readCars = Effect.fnUntraced(function* (source: string, code: string) {
  const sql = yield* SqlClient.SqlClient;
  const columns = sql.csv(listingFields.map((field) => sql`${sql(field)}`));

  const found = yield* Schema.decodeUnknownEffect(CarRows)(
    yield* sql`SELECT json_build_array(${columns}) AS car FROM inventory.vehicle
      WHERE source=${source} AND location_code=${code} AND missing_since_at IS NULL ORDER BY vin`,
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
    ? yield* YardSnapshotFormat.unpack(bytes).pipe(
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
    ...Object.values(index.yards).flatMap(({ context, cars }) =>
      cars === null ? [context] : [context, cars],
    ),
  ]);

type SnapshotSync =
  | { readonly status: "busy" | "current" | "superseded" }
  | { readonly status: "published"; readonly yards: number; readonly skipped: readonly string[] };

/**
 * Makes the stored snapshots match the last committed publication. It compares rather than
 * listens, so a run that failed or never happened is repaired by the next one.
 */
export const syncYardSnapshots = Effect.fnUntraced(function* (
  store: SnapshotStore,
  /** `all` reads every yard again, for a change to stored cars that no publication recorded. */
  scope: "changed" | "all" = "changed",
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
      const [{ revision, committedAt }] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([Schema.Struct({ revision: Schema.String, committedAt: Schema.Finite })]),
      )(
        yield* sql`SELECT concat_ws(':', p.captured_at, n.committed_at, n.xmin) AS revision,
            coalesce(n.committed_at, p.captured_at)::float8 AS "committedAt"
          FROM inventory.yard_page_publication p LEFT JOIN inventory.native_yard_directory n USING(singleton)`,
      );

      const { isYardHidden } = yield* readSearchVisibility(now);

      if (
        scope === "changed" &&
        prior?.revision === revision &&
        Object.values(prior.yards).every(
          (yard) => yard.hidden === isYardHidden(yard.source, yard.code),
        )
      )
        return { status: "current" } satisfies SnapshotSync;

      const put = Effect.fnUntraced(function* (folder: string, text: string, known: string | null) {
        const key = YardSnapshotFormat.versionedKey(folder, text, known, now);

        if (key !== known) yield* store.write(key, YardSnapshotFormat.pack(text));

        return key;
      });

      const [{ taxonomy }] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([Schema.Struct({ taxonomy: Schema.String })]),
      )(yield* sql`SELECT taxonomy::text AS taxonomy FROM inventory.current_yard_taxonomy`);

      const rows = yield* readYards;
      const skipped: string[] = [];
      let changed = 0;

      // One SQL connection reads the yards in turn while finished ones upload. Two at a time,
      // because a large yard is tens of megabytes before it is packed.
      const yards = yield* Effect.forEach(
        rows,
        Effect.fnUntraced(function* (row) {
          const { path, source, code } = row;
          const known = prior?.yards[path];
          const same = known?.source === source && known.code === code ? known : null;
          const hidden = isYardHidden(source, code);
          const marker = markerOf(row);
          let cars = same?.cars ?? null;

          if (scope === "all" || cars === null || same?.marker !== marker) {
            const read = yield* readCars(source, code);

            // Only a write outside the publish step can do this. Keep the last whole version.
            if (row.context.yard.dormant === null && read.rows.length !== row.context.yard.count) {
              skipped.push(path);

              if (same) return [path, { ...same, hidden }] as const;
            } else {
              cars = yield* put(
                YardSnapshotFormat.carsFolder(source, code),
                YardSnapshotFormat.encodeCars(read),
                cars,
              );
              changed += 1;
            }
          }

          const context = yield* put(
            "context",
            JSON.stringify(confirmed(row)),
            same?.context ?? null,
          );

          return [path, { source, code, marker, hidden, context, cars }] as const;
        }),
        { concurrency: 2 },
      );

      const next = {
        revision,
        committedAt,
        taxonomy: yield* put("taxonomy", taxonomy, prior?.taxonomy ?? null),
        yards: Object.fromEntries(yards),
        redirects: yield* readRedirects(new Set(rows.map((row) => row.path))),
        retired: [],
      } satisfies SnapshotIndex;

      const named = keysOf(next);
      const unnamed = prior ? [...keysOf(prior)].filter((key) => !named.has(key)) : [];
      const expired = prior?.retired.filter(({ at }) => now - at > RETIRED_FOR_MS) ?? [];

      const index: SnapshotIndex = {
        ...next,
        retired: [
          ...(prior?.retired.filter(({ at }) => now - at <= RETIRED_FOR_MS) ?? []),
          ...unnamed.map((key) => ({ key, at: now })),
        ],
      };

      // Nothing has named these for a day, whichever run wins the swap.
      if (expired.length > 0) yield* store.remove(expired.map(({ key }) => key));

      const swapped = yield* store.swap(
        YardSnapshotFormat.indexKey,
        YardSnapshotFormat.pack(JSON.stringify(index)),
        etag,
      );

      return swapped
        ? ({ status: "published", yards: changed, skipped } satisfies SnapshotSync)
        : ({ status: "superseded" } satisfies SnapshotSync);
    }),
  );
});
