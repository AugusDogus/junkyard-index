import { effectiveLastSeenAtSql } from "@junkyard-index/inventory/effective-last-seen";
import { PublishedVehicle } from "@junkyard-index/inventory/published-vehicle";
import { YardPathRedirect } from "@junkyard-index/inventory/yard-path-redirect";
import { Cause, Clock, Effect, Option, Schema, Semaphore } from "effect";
import { SqlClient } from "effect/sql";
import { readSearchVisibility } from "../search-visibility.ts";
import { readBodyClasses } from "../stand-ins.ts";
import { StoredYardContext } from "../yard/stored-context.ts";
import { readCarMatches, readRequestTargets, targetKey } from "../bounties/request-matches.ts";
import { readShippingYards } from "../bounties/shipping-yards.ts";
import { reportFailure, YardsStuck } from "../telemetry/sentry.ts";
import { CarCounts } from "./car-counts.ts";
import { directoryNames, readDirectoryYards } from "./directory-names.ts";
import { FilterValues } from "./filter-lists.ts";
import {
  isSnapshotStuckLate,
  listingFields,
  YardSnapshotFormat,
  type SnapshotIndex,
} from "./format.ts";
import { cleanUp, pack, unpack, versionedKey } from "./objects.ts";
import { createYardSnapshots, readDecoded, type SnapshotReader } from "./reader.ts";
import { readSiteDirectory } from "./site-directory.ts";

/** How often a yard that could not be stored is tried again while nothing else changes. */
const RETRY_STUCK_MS = 10 * 60_000;

/**
 * How often the cars of every part request are read again while yards publish. During a crawl a
 * yard publishes most minutes, and each request is a search of all cars.
 */
const MATCHES_EVERY_MS = 15 * 60_000;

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

const PageName = Schema.Struct({ yard: Schema.Struct({ name: Schema.String }) });
const decodeName = Schema.decodeUnknownEffect(PageName);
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
        FROM inventory.native_yard_context c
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
        JOIN inventory.native_yard_context c USING (source, code) WHERE c.path <> o.path
      UNION ALL SELECT r.old_path, c.path FROM inventory.yard_path_redirect r
        JOIN inventory.native_yard_context c USING (source, code) WHERE c.path <> r.old_path`,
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
    ...[index.directory, index.counts, index.filters?.values].filter((key) => key !== undefined),
    ...Object.values(index.matches?.places ?? {}),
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
        yield* sql`SELECT concat_ws(':', n.committed_at, n.xmin) AS revision,
            n.committed_at::float8 AS "committedAt",
            (SELECT count(*) = 2 FROM pg_attribute WHERE NOT attisdropped AND (attrelid, attname) IN (
              ('inventory.yard'::regclass, 'last_seen_at'),
              ('inventory.vehicle'::regclass, 'kept_last_seen_at'))) AS "lastSeenPerYard"
          FROM inventory.native_yard_directory n`,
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

      const hiddenSources = Option.match(visibility, {
        onNone: () => prior?.filters?.hiddenSources ?? [],
        onSome: (known): readonly string[] => known.hiddenSources,
      });

      // A yard can become hidden with no publication, and its stored cars must go with it.
      const hidden = Option.match(visibility, {
        onNone: () => prior?.matches?.hidden,
        onSome: (known) =>
          JSON.stringify([
            known.hiddenSources,
            known.hiddenYards.map(({ source, code }) => `${source}:${code}`).sort(),
          ]),
      });

      const hiddenChanged = prior?.matches?.hidden !== hidden;

      const sitemapsEtag = yield* store.head(YardSnapshotFormat.sitemapsKey);

      const filtersReadable = yield* readDecoded(
        store,
        YardSnapshotFormat.filtersKey,
        YardSnapshotFormat.decodeFilters,
      ).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );

      // Without an answer the stored matches stay. A request that has none asks the database.
      const targets = yield* sql.withTransaction(readRequestTargets).pipe(
        Effect.tapCause((cause) => Effect.logError("Could not read the part requests", cause)),
        Effect.option,
      );

      const storedMatches = yield* readDecoded(
        store,
        YardSnapshotFormat.matchesKey,
        YardSnapshotFormat.decodeMatches,
      ).pipe(Effect.orElseSucceed(() => []));

      const matchesFresh =
        scope !== "all" &&
        prior?.matches !== undefined &&
        !hiddenChanged &&
        (prior.matches.revision === revision || now - prior.matches.readAt < MATCHES_EVERY_MS);

      const lastMatch = (target: string) =>
        storedMatches.filter(
          (match) => match.target === target && match.places === prior?.matches?.places[target],
        );

      /** The stored cars of a request, unless they are missing or due to be read again. */
      const keptMatch = (target: string) => (matchesFresh ? lastMatch(target)[0] : undefined);

      const matchesDue = Option.match(targets, {
        onNone: () => false,
        onSome: (known) =>
          !matchesFresh || known.some((target) => keptMatch(targetKey(target)) === undefined),
      });

      const sitemapsWritten =
        prior?.sitemapsReplaced !== undefined &&
        sitemapsEtag !== null &&
        sitemapsEtag !== prior.sitemapsReplaced;

      if (
        scope !== "all" &&
        prior?.revision === revision &&
        // Site-wide data that is missing or unreadable is due now; what could not be stored waits its turn.
        ((prior.directory !== undefined &&
          prior.counts !== undefined &&
          prior.filters !== undefined &&
          filtersReadable &&
          sitemapsWritten) ||
          prior.stuck.length > 0) &&
        (!matchesDue || prior.stuck.some(({ path }) => path === "matches")) &&
        (prior.filters === undefined ||
          prior.filters.hiddenSources.join() === hiddenSources.join()) &&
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

      const rows = yield* readYards;
      // By source and code, so a yard whose URL changed is still the same yard.
      const before = new Map(Object.values(prior?.yards ?? {}).map((yard) => [yardId(yard), yard]));
      const since = new Map(prior?.stuck.map((yard) => [yard.path, yard.since]));
      const stuck: SnapshotIndex["stuck"][number][] = [];
      const oneRead = yield* Semaphore.make(1);
      const counted = new Map<string, ReturnType<typeof CarCounts.count>>();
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

          counted.set(yardId(row), CarCounts.count(read.rows));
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
        name: "directory" | "names" | "filters" | "matches",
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

      // A yard whose cars did not change since it was counted keeps its stored counts. The rest were
      // counted as they were stored, or are counted in the database: a stuck yard, or one that has
      // no page.
      const nameYards = Effect.gen(function* () {
        const directory = yield* readDirectoryYards;
        const markers = new Map(rows.map((row) => [yardId(row), row.marker]));

        if (prior?.counts !== undefined && scope !== "all") {
          const kept = yield* readDecoded(store, prior.counts, CarCounts.decode).pipe(
            Effect.orElseSucceed(() => []),
          );

          for (const yard of kept) {
            const id = yardId(yard);

            if (yard.marker !== null && markers.get(id) === yard.marker && !counted.has(id))
              counted.set(id, yard.cars);
          }
        }

        const live = directory.filter((yard) => yard.count > 0);
        const fresh = yield* CarCounts.read(live.filter((yard) => !counted.has(yardId(yard))));

        const yards = [
          ...live.flatMap(({ source, code }) => {
            const cars = counted.get(yardId({ source, code }));

            return cars ? [{ source, code, cars }] : [];
          }),
          ...fresh,
        ];

        const names = yield* directoryNames(directory, CarCounts.of(yards), committedAt);

        const stored = yards
          .map((yard) => ({ ...yard, marker: markers.get(yardId(yard)) ?? null }))
          .sort((a, b) => (yardId(a) < yardId(b) ? -1 : 1));

        return {
          taxonomy: yield* put("taxonomy", JSON.stringify(names.taxonomy), prior?.taxonomy ?? null),
          counts: yield* put("counts", JSON.stringify(stored), prior?.counts ?? null),
          sitemaps: JSON.stringify(names.sitemaps),
        };
      });

      const names = Option.getOrNull(yield* storeSiteWide("names", nameYards));

      // Written before the index, which says nothing about the lists: a run that fails after this
      // leaves lists that are only newer.
      const listFilters = Effect.gen(function* () {
        if (Option.isNone(visibility))
          return yield* new YardNotStored({
            message: "Which yards are hidden is unknown, so the filter lists were not made.",
          });

        const markers = new Map(rows.map((row) => [yardId(row), row.marker]));

        const stored =
          prior?.filters === undefined || scope === "all"
            ? []
            : yield* readDecoded(store, prior.filters.values, FilterValues.decode).pipe(
                Effect.orElseSucceed(() => []),
              );

        const searched = yield* FilterValues.readYards;
        const cars = new Map(searched.map((yard) => [yardId(yard), yard.cars]));

        const unchanged = new Map(
          stored
            .filter(
              (yard) =>
                yard.marker !== null &&
                markers.get(yardId(yard)) === yard.marker &&
                cars.get(yardId(yard)) === yard.cars,
            )
            .map((yard) => [yardId(yard), yard]),
        );

        const fresh = yield* FilterValues.read(
          searched.filter((yard) => !unchanged.has(yardId(yard))),
        );

        const values = [
          ...searched.flatMap((yard) => unchanged.get(yardId(yard)) ?? []),
          ...fresh.map((yard) => ({
            ...yard,
            cars: cars.get(yardId(yard)) ?? 0,
            marker: markers.get(yardId(yard)) ?? null,
          })),
        ].sort((a, b) => (yardId(a) < yardId(b) ? -1 : 1));

        const pages = yield* Effect.forEach(rows, ({ source, code, context }) =>
          Effect.map(decodeName(context), ({ yard }) => ({ source, code, name: yard.name })),
        );

        const key = yield* put("filters", JSON.stringify(values), prior?.filters?.values ?? null);
        const lists = JSON.stringify(FilterValues.lists(values, pages, visibility.value));

        // Lists nobody could read would be due again every minute.
        yield* YardSnapshotFormat.decodeFilters(lists);

        const live = yield* readDecoded(store, YardSnapshotFormat.filtersKey, Effect.succeed).pipe(
          Effect.orElseSucceed(() => null),
        );

        if (lists !== live) yield* store.write(YardSnapshotFormat.filtersKey, pack(lists));

        return key;
      });

      const filterValues =
        Option.getOrUndefined(yield* storeSiteWide("filters", listFilters)) ??
        prior?.filters?.values;

      const matchRequests = Effect.gen(function* () {
        if (Option.isNone(targets))
          return yield* new YardNotStored({ message: "The part requests could not be read." });

        let complete = true;

        const matchOne = Effect.fnUntraced(function* (target: (typeof targets.value)[number]) {
          const key = targetKey(target);
          const known = Option.getOrUndefined(visibility);
          const { places, ...newest } = yield* readCarMatches(target, known);
          const shipping = yield* readShippingYards(target, known);
          const file = prior?.matches?.places[key] ?? null;

          const stored = yield* put(
            "matches",
            JSON.stringify({ places, shipping }),
            // A file that was lost is written again.
            file !== null && (yield* store.head(file)) !== null ? file : null,
          );

          return { target: key, ...newest, places: stored };
        });

        // A request that cannot be matched keeps its last version and does not hold up the others.
        const matched = (yield* Effect.forEach(targets.value, (target) => {
          const key = targetKey(target);
          const kept = keptMatch(key);

          if (kept !== undefined) return Effect.succeed([kept]);

          return sql.withTransaction(matchOne(target)).pipe(
            Effect.map((match) => [match]),
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
              complete = false;

              return Effect.logError("A part request could not be matched to cars", {
                target: key,
                cause: Cause.pretty(cause).slice(0, 1_000),
              }).pipe(
                // A version from before the change may list a hidden yard. Readers ask the database.
                Effect.as(hiddenChanged ? [] : lastMatch(key)),
              );
            }),
          );
        })).flat();

        const list = JSON.stringify(matched);
        yield* YardSnapshotFormat.decodeMatches(list);

        const live = yield* readDecoded(store, YardSnapshotFormat.matchesKey, Effect.succeed).pipe(
          Effect.orElseSucceed(() => null),
        );

        if (list !== live) yield* store.write(YardSnapshotFormat.matchesKey, pack(list));

        // Between two tries the failed one still shows as stuck, since the first failure.
        const retrying = matchesFresh && prior.matches.revision === "";

        if (!complete || retrying)
          stuck.push({ path: "matches", since: since.get("matches") ?? committedAt });

        return {
          ...(matchesFresh
            ? { revision: prior.matches.revision, readAt: prior.matches.readAt }
            : complete
              ? { revision, readAt: now }
              : // Read at no revision, so the next try, in 10 minutes, matches all of them again.
                { revision: "", readAt: now - (MATCHES_EVERY_MS - RETRY_STUCK_MS) }),
          places: Object.fromEntries(matched.map(({ target, places }) => [target, places])),
          ...(hidden === undefined ? undefined : { hidden }),
        };
      });

      const matches =
        Option.getOrUndefined(yield* storeSiteWide("matches", matchRequests)) ?? prior?.matches;

      const taxonomyKey = names?.taxonomy ?? prior?.taxonomy;

      if (taxonomyKey === undefined)
        return yield* new YardNotStored({
          message:
            "The make and model names could not be stored, and there is no earlier version to keep. The error above says why.",
        });

      const next = {
        revision,
        committedAt,
        taxonomy: taxonomyKey,
        yards: Object.fromEntries(yards),
        redirects: yield* readRedirects(new Set(rows.map((row) => row.path))),
        stuck,
        syncedAt: now,
      };

      // An etag comes from the content, so writing the same sitemaps again would look like no write.
      const storedSitemaps =
        sitemapsEtag === null
          ? null
          : yield* readDecoded(store, YardSnapshotFormat.sitemapsKey, Effect.succeed).pipe(
              Effect.orElseSucceed(() => null),
            );

      const newSitemaps =
        names === null || names.sitemaps === storedSitemaps ? null : names.sitemaps;

      // What could not be worked out keeps its last version, and shows as stuck.
      const counts = names?.counts ?? prior?.counts;

      const sitemapsReplaced =
        names === null ? prior?.sitemapsReplaced : newSitemaps === null ? null : sitemapsEtag;

      let index: SnapshotIndex = next;

      if (directory !== undefined) index = { ...index, directory };

      if (counts !== undefined) index = { ...index, counts };

      if (filterValues !== undefined)
        index = { ...index, filters: { values: filterValues, hiddenSources } };

      if (matches !== undefined) index = { ...index, matches };

      if (sitemapsReplaced !== undefined) index = { ...index, sitemapsReplaced };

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

      // Last, so that they never list a page whose names the index does not have yet. When this
      // fails, the next run sees the file it should have replaced and tries again.
      if (newSitemaps !== null)
        yield* store.write(YardSnapshotFormat.sitemapsKey, pack(newSitemaps));

      return {
        status: "published",
        yards: changed,
        stuck: stuck.map(({ path }) => path),
      } satisfies SnapshotSync;
    }),
  );
});

/**
 * Runs one yard snapshot sync and reports `YardsStuck` only for entries stuck at least
 * `SNAPSHOT_LATE_AFTER_MINUTES`, matching `/api/status` so transient single-run misses that
 * self-heal on retry do not trigger false-positive Sentry alerts.
 */
export const runSnapshotSync = (store: SnapshotStore) =>
  syncYardSnapshots(store).pipe(
    Effect.tap((result) =>
      result.status === "published" && result.stuck.length > 0
        ? Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const { stuck } = yield* createYardSnapshots().readIndex(store);

            const overdue = stuck.flatMap(({ path, since }) =>
              isSnapshotStuckLate(since, now) ? [path] : [],
            );

            if (overdue.length > 0)
              yield* reportFailure("snapshots.sync")(
                Cause.fail(new YardsStuck({ paths: overdue.slice(0, 20) })),
              );
          })
        : Effect.void,
    ),
    Effect.tap((result) =>
      result.status === "current" ? Effect.void : Effect.logInfo("Yard snapshot sync", result),
    ),
    Effect.tapCause(reportFailure("snapshots.sync")),
    Effect.tapCause((cause) => Effect.logError("Yard snapshot sync failed", cause)),
  );
