import { ChainPages } from "@junkyard-index/inventory/chain-directory";
import { afterAll, expect, test } from "bun:test";
import { Clock, ConfigProvider, Effect, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import { publish, snapshotDatabase, t0 } from "../yard-snapshots/fixtures.ts";
import { edgeReader } from "../yard-snapshots/edge-reader.ts";
import { YardSnapshotFormat } from "../yard-snapshots/format.ts";
import { memoryEdgeCache, memorySnapshotStore } from "../yard-snapshots/memory-store.ts";
import { isVersionedKey, pack } from "../yard-snapshots/objects.ts";
import { createYardSnapshots, readDecoded, type SnapshotReader } from "../yard-snapshots/reader.ts";
import { syncYardSnapshots, type SnapshotStore } from "../yard-snapshots/sync.ts";
import { SiteSnapshotFormat } from "./format.ts";
import { readSiteIndex } from "./reader.ts";
import { refreshSite, runSiteRefresh, SiteRefresh } from "./refresh.ts";

const { run, dispose } = snapshotDatabase();

afterAll(dispose);

const atRelease = (release: number) => ({ refresh: "release" as const, release });
const hourly = { refresh: { everyMinutes: 60 }, release: 1 };
const today = new Date(t0).toISOString().slice(0, 10);

const readPages = Effect.fnUntraced(function* (store: SnapshotReader) {
  const index = yield* readSiteIndex(store);

  const pages = yield* readDecoded(
    store,
    index.objects.directory,
    SiteSnapshotFormat.decodeDirectory,
  );

  return { index, ...pages };
});

test(
  "state pages list each yard with its count and this week's arrivals, from storage alone",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { store } = memorySnapshotStore();
        yield* publish("1", "Elkridge", [
          { vin: "1FTFW1ET000000001", arrived: today },
          { vin: "1FTFW1ET000000002", arrived: "2020-01-01" },
        ]);
        yield* publish("2", "Laurel", [{ vin: "1FTFW1ET000000003", arrived: today }]);
        yield* syncYardSnapshots(store);
        yield* sql`TRUNCATE inventory.vehicle, inventory.yard, inventory.yard_page_publication CASCADE`;

        expect(yield* refreshSite(store, atRelease(1))).toMatchObject({ status: "published" });
        const { regions, chains } = yield* readPages(store);
        expect(regions.regions).toHaveLength(1);
        expect(regions.regions[0]).toMatchObject({ slug: "maryland", weekly: 2 });
        expect(regions.regions[0]?.yards.map((yard) => [yard.city, yard.count])).toEqual([
          ["Elkridge", 2],
          ["Laurel", 1],
        ]);
        expect(chains satisfies typeof ChainPages.Type).toHaveLength(1);
      }),
    ),
  30_000,
);

test(
  "by release, pages change once per deployment and not when a yard publishes",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        yield* syncYardSnapshots(store);
        yield* refreshSite(store, atRelease(1));

        yield* TestClock.adjust("2 days");
        yield* publish("1", "Elkridge", [
          { vin: "1FTFW1ET000000001" },
          { vin: "1FTFW1ET000000002" },
        ]);
        yield* syncYardSnapshots(store);
        expect(yield* refreshSite(store, atRelease(1))).toEqual({ status: "current" });
        expect((yield* readPages(store)).regions.regions[0]?.yards[0]?.count).toBe(1);

        expect(yield* refreshSite(store, atRelease(2))).toMatchObject({ status: "published" });
        expect((yield* readPages(store)).regions.regions[0]?.yards[0]?.count).toBe(2);
      }),
    ),
  30_000,
);

test(
  "by the hour, pages follow a publish after an hour, and a new day without one",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        yield* syncYardSnapshots(store);
        yield* refreshSite(store, hourly);

        yield* TestClock.adjust("30 minutes");
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000002" }]);
        yield* syncYardSnapshots(store);
        expect(yield* refreshSite(store, hourly)).toEqual({ status: "current" });
        yield* TestClock.adjust("30 minutes");
        expect(yield* refreshSite(store, hourly)).toMatchObject({ status: "published" });
        yield* TestClock.adjust("1 hour");
        expect(yield* refreshSite(store, hourly)).toEqual({ status: "current" });

        yield* TestClock.adjust("4 days");
        expect(yield* refreshSite(store, hourly)).toMatchObject({ status: "published" });
        expect((yield* readPages(store)).regions.regions[0]?.yards[0]?.checkedLabel).toContain(
          "Last checked",
        );
      }),
    ),
  30_000,
);

test(
  "a second run waits for the first, and takes over from one that died",
  () =>
    run(
      Effect.gen(function* () {
        const { store, objects } = memorySnapshotStore();
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        expect(yield* refreshSite(store, atRelease(1)).pipe(Effect.isFailure)).toBe(true);
        yield* syncYardSnapshots(store);

        const claim = pack(JSON.stringify({ at: yield* Clock.currentTimeMillis }));
        yield* store.write(SiteSnapshotFormat.claimKey, claim);
        expect(yield* refreshSite(store, atRelease(1))).toEqual({ status: "busy" });
        yield* TestClock.adjust("16 minutes");
        expect(yield* refreshSite(store, atRelease(1))).toMatchObject({ status: "published" });
        expect(objects.has(SiteSnapshotFormat.claimKey)).toBe(false);
      }),
    ),
  30_000,
);

/** Six yards with one car each, so one failing yard is under a fifth of them and two are not. */
const sixYards = Effect.gen(function* () {
  const paths: string[] = [];

  for (const code of ["1", "2", "3", "4", "5", "6"])
    paths.push(yield* publish(code, `Town ${code}`, [{ vin: `1FTFW1ET00000000${code}` }]));

  return paths;
});

/** Runs a refresh whose reads of some yards' cars fail `times` times, waiting out its retries. */
const refreshWithout = Effect.fnUntraced(function* (
  store: SnapshotStore,
  options: { readonly codes: readonly string[]; readonly times: number; readonly release: number },
) {
  let left = options.times;

  const failing = {
    ...store,
    read: (key: string) =>
      options.codes.some((code) => key.includes(`/cars/pyp/${code}/`)) && left-- > 0
        ? Effect.fail(new Error("reset"))
        : store.read(key),
  };

  const running = yield* Effect.forkChild(
    refreshSite(failing, atRelease(options.release)).pipe(Effect.result),
  );

  yield* TestClock.adjust("10 seconds");

  return yield* Fiber.join(running);
});

const weekly = (store: SnapshotReader) =>
  readPages(store).pipe(Effect.map(({ regions }) => regions.regions[0]?.weekly));

test(
  "a dropped read is retried, and a yard with no readable version holds the site back",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        const [path] = yield* sixYards;
        yield* syncYardSnapshots(store);

        const without = (times: number, release: number) =>
          refreshWithout(store, { codes: ["1"], times, release });

        expect(yield* without(Infinity, 1)).toMatchObject({
          failure: { paths: [path] },
        });
        // Nothing is stored yet, so a deploy that needs these pages has to stop.
        expect(yield* readSiteIndex(store).pipe(Effect.isFailure)).toBe(true);

        // Still due, and the failed run left no claim to wait for.
        expect(yield* without(3, 1)).toMatchObject({
          success: { status: "published", fellBack: [] },
        });
        const first = yield* readPages(store);
        expect(yield* without(Infinity, 2)).toMatchObject({ failure: { paths: [path] } });
        expect(yield* readPages(store)).toEqual(first);
      }),
    ),
  30_000,
);

test(
  "a yard that cannot be stored or read shows its last version, unless a fifth of them fail",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        const [one = "", two = ""] = yield* sixYards;
        yield* syncYardSnapshots(store);
        yield* TestClock.adjust("1 minute");

        const unstorable = {
          ...store,
          write: (key: string, bytes: Uint8Array) =>
            key.includes("/cars/pyp/1/")
              ? Effect.fail(new Error("reset"))
              : store.write(key, bytes),
        };

        const arrivals = (code: string) => [
          { vin: `1FTFW1ET00000000${code}` },
          { vin: `1FTFW1ET00000001${code}`, arrived: today },
        ];

        // The sync could not store yard 1, so the index still names the version before.
        yield* publish("1", "Town 1", arrivals("1"));
        yield* syncYardSnapshots(unstorable);
        expect(yield* refreshSite(store, atRelease(1))).toMatchObject({ fellBack: [] });
        const before = yield* weekly(store);

        // Yard 2's new object is damaged. The one it replaced is kept for a day.
        yield* TestClock.adjust("11 minutes");
        yield* publish("2", "Town 2", arrivals("2"));
        yield* syncYardSnapshots(store);
        const { yards } = yield* createYardSnapshots().readIndex(store);
        yield* store.write(yards[two]?.content?.cars ?? "", new Uint8Array([1]));
        expect(yield* refreshSite(store, atRelease(2))).toMatchObject({
          status: "published",
          fellBack: [two],
        });
        // Yard 1's arrival is in, and yard 2's is not.
        expect(yield* weekly(store)).toBe((before ?? 0) + 1);

        // Two of six is a fifth: more likely storage than two bad yards.
        yield* store.write(yards[one]?.content?.cars ?? "", new Uint8Array([1]));
        expect(yield* refreshSite(store, atRelease(3)).pipe(Effect.flip)).toMatchObject({
          paths: [one, two],
        });

        // The runbook's way out: every object is written again.
        yield* syncYardSnapshots(store, "all");
        expect(yield* refreshSite(store, atRelease(3))).toMatchObject({ fellBack: [] });
        expect(yield* weekly(store)).toBe((before ?? 0) + 2);
      }),
    ),
  30_000,
);

test(
  "a yard that was never stored is left out and named, and one whose URL changed is not",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();

        const failing = (code: string) => ({
          ...store,
          write: (key: string, bytes: Uint8Array) =>
            key.includes(`/cars/pyp/${code}/`)
              ? Effect.fail(new Error("reset"))
              : store.write(key, bytes),
        });

        const listed = readPages(store).pipe(
          Effect.map(({ regions }) => regions.regions[0]?.yards.map((yard) => yard.city)),
        );

        const [one = ""] = yield* sixYards;
        yield* syncYardSnapshots(failing("1"));
        expect(yield* refreshSite(store, atRelease(1))).toMatchObject({
          status: "published",
          fellBack: [],
          leftOut: [one],
        });
        expect(yield* listed).toEqual(["Town 2", "Town 3", "Town 4", "Town 5", "Town 6"]);

        yield* syncYardSnapshots(store, "stuck");
        yield* TestClock.adjust("1 minute");

        const moved = yield* publish("2", "Springfield", [{ vin: "1FTFW1ET000000022" }]);
        yield* syncYardSnapshots(failing("2"));

        const { yards, stuck } = yield* createYardSnapshots().readIndex(store);
        expect(stuck).toMatchObject([{ path: moved }]);
        expect(yards[moved]?.content).not.toBeNull();
        expect(yield* refreshSite(store, atRelease(2))).toMatchObject({ leftOut: [] });
        expect(yield* listed).toHaveLength(6);
      }),
    ),
  30_000,
);

test(
  "a new release rebuilds under either setting, and an older Worker cannot undo it",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        yield* syncYardSnapshots(store);
        yield* refreshSite(store, atRelease(2));
        expect(yield* refreshSite(store, atRelease(1))).toEqual({ status: "current" });
        expect(yield* refreshSite(store, { ...hourly, release: 3 })).toMatchObject({
          status: "published",
        });
      }),
    ),
  30_000,
);

test(
  "a failing delete never holds back the pages, and old objects go in calls the bucket accepts",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001", arrived: today }]);
        yield* syncYardSnapshots(store);
        const old = Array.from({ length: 2_500 }, (_, i) => ({ key: `old-${i}`, at: 0 }));
        yield* store.write(SiteSnapshotFormat.retiredKey, pack(JSON.stringify(old)));

        const stubborn = {
          ...store,
          remove: (keys: readonly string[]) =>
            keys[0]?.startsWith("old-") ? Effect.fail(new Error("down")) : store.remove(keys),
        };

        expect(yield* refreshSite(stubborn, atRelease(1))).toMatchObject({ status: "published" });
        expect(yield* readDecoded(store, SiteSnapshotFormat.retiredKey, Effect.succeed)).toContain(
          "old-",
        );
        expect(yield* refreshSite(store, atRelease(2))).toMatchObject({ status: "published" });
        expect(
          yield* readDecoded(store, SiteSnapshotFormat.retiredKey, Effect.succeed),
        ).not.toContain("old-");
      }),
    ),
  30_000,
);

test(
  "a run that fails late leaves its files for the next one, and the leftovers are deleted a day after it works",
  () =>
    run(
      Effect.gen(function* () {
        const { store, objects } = memorySnapshotStore();
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        yield* syncYardSnapshots(store);
        let written: string[] = [];

        const failing: SnapshotStore = {
          ...store,
          write: (key, bytes) =>
            store.write(key, bytes).pipe(Effect.tap(() => Effect.sync(() => written.push(key)))),
          swap: (key, bytes, etag) =>
            key === SiteSnapshotFormat.indexKey
              ? Effect.fail(new Error("down"))
              : store.swap(key, bytes, etag),
        };

        const pageFiles = () => written.filter(isVersionedKey);

        expect(yield* refreshSite(failing, atRelease(1)).pipe(Effect.isFailure)).toBe(true);
        const first = pageFiles();
        expect(first.length).toBeGreaterThan(SiteSnapshotFormat.shards);

        // Nothing changed, so nothing is written again.
        written = [];
        yield* TestClock.adjust("1 minute");
        expect(yield* refreshSite(failing, atRelease(1)).pipe(Effect.isFailure)).toBe(true);
        expect(pageFiles()).toEqual([]);

        // Only what changed is.
        yield* publish("1", "Elkridge", [
          { vin: "1FTFW1ET000000002", make: "Honda", model: "Civic" },
        ]);
        yield* syncYardSnapshots(store);
        written = [];
        expect(yield* refreshSite(failing, atRelease(1)).pipe(Effect.isFailure)).toBe(true);
        expect(pageFiles().length).toBeGreaterThan(0);
        expect(pageFiles().length).toBeLessThan(20);

        // A listed file that is gone is written again, never named.
        const gone = first.find((key) => key.includes("/cars/")) ?? "";
        objects.delete(gone);

        expect(yield* refreshSite(store, atRelease(1))).toMatchObject({ status: "published" });
        const index = yield* readSiteIndex(store);
        const named = new Set([...Object.values(index.objects), ...index.cars]);

        for (const key of named) expect(objects.has(key)).toBe(true);
        expect(first.filter((key) => named.has(key)).length).toBeGreaterThan(200);
        const leftovers = () => first.filter((key) => objects.has(key) && !named.has(key));
        expect(leftovers().length).toBeGreaterThan(0);

        yield* TestClock.adjust("25 hours");
        expect(yield* refreshSite(store, atRelease(2))).toMatchObject({ status: "published" });
        expect(leftovers()).toEqual([]);

        for (const key of Object.values((yield* readSiteIndex(store)).objects))
          expect(objects.has(key)).toBe(true);
      }),
    ),
  30_000,
);

test(
  "through the edge copy, pages show a second release within seconds",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        const cache = yield* memoryEdgeCache;
        const cached = edgeReader(store, () => cache);
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        yield* syncYardSnapshots(store);
        yield* refreshSite(store, atRelease(1));
        expect((yield* readPages(cached)).index.release).toBe(1);
        yield* publish("1", "Elkridge", [
          { vin: "1FTFW1ET000000001" },
          { vin: "1FTFW1ET000000002" },
        ]);
        yield* syncYardSnapshots(store);
        yield* refreshSite(store, atRelease(2));
        yield* TestClock.adjust("11 seconds");
        const { index, regions } = yield* readPages(cached);
        expect(index.release).toBe(2);
        expect(regions.regions[0]?.yards[0]?.count).toBe(2);
      }),
    ),
  30_000,
);

test("the refresh setting is a release or whole minutes, and nothing else", () => {
  expect(SiteRefresh.parse("release")).toEqual(Option.some("release"));
  expect(SiteRefresh.parse("60")).toEqual(Option.some({ everyMinutes: 60 }));

  for (const value of ["", "0", "-5", "1.5", "hourly", "99999"])
    expect(SiteRefresh.parse(value)).toEqual(Option.none());
});

const withSentrySink = <A, E, R>(
  use: (envelopes: string[]) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, Exclude<R, never>> =>
  Effect.gen(function* () {
    const envelopes: string[] = [];

    const sink = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        envelopes.push(await request.text());

        return Response.json({});
      },
    });

    const config = ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        JUNKYARD_WORKER_SENTRY: JSON.stringify({
          dsn: `http://synthetic@127.0.0.1:${sink.port}/1`,
          environment: "verification",
          release: "fixture",
        }),
      }),
    );

    return yield* use(envelopes).pipe(
      Effect.provide(config),
      Effect.ensuring(Effect.promise(() => sink.stop(true))),
    );
  });

const failingWrites = (store: SnapshotStore, codes: readonly string[]): SnapshotStore => ({
  ...store,
  write: (key, bytes) =>
    codes.some((code) => key.includes(`/cars/pyp/${code}/`))
      ? Effect.fail(new Error("reset"))
      : store.write(key, bytes),
});

test(
  "a freshly published yard catching up within the grace window rebuilds site pages without raising YardsStuck, and recovers cleanly",
  () =>
    run(
      withSentrySink((envelopes) =>
        Effect.gen(function* () {
          const { store } = memorySnapshotStore();
          const [one = ""] = yield* sixYards;

          // First sync fails for brand-new yard 1; five healthy yards succeed.
          yield* syncYardSnapshots(failingWrites(store, ["1"]));

          // Site refresh still rebuilds pages for healthy yards and emits no YardsStuck alert.
          expect(yield* runSiteRefresh(store, hourly)).toMatchObject({
            status: "published",
            leftOut: [one],
            overdueStuck: [],
          });
          expect(envelopes).toEqual([]);
          expect((yield* readPages(store)).regions.regions[0]?.yards).toHaveLength(5);

          // Still 1 second short of the 60-minute grace boundary -> still no false-positive alert.
          yield* TestClock.adjust("59 minutes");
          yield* TestClock.adjust("59 seconds");
          expect(yield* runSiteRefresh(store, { ...hourly, release: 2 })).toMatchObject({
            status: "published",
            leftOut: [one],
            overdueStuck: [],
          });
          expect(envelopes).toEqual([]);

          // Yard 1 catches up via stuck-yard retry without a new DB publish (same revision, newer syncedAt).
          yield* TestClock.adjust("1 second");
          yield* syncYardSnapshots(store, "stuck");
          yield* TestClock.adjust("60 minutes");
          expect(yield* runSiteRefresh(store, { ...hourly, release: 2 })).toMatchObject({
            status: "published",
            leftOut: [],
            overdueStuck: [],
          });
          expect(envelopes).toEqual([]);
          expect((yield* readPages(store)).regions.regions[0]?.yards).toHaveLength(6);
        }),
      ),
    ),
  30_000,
);

test(
  "a yard stuck at or past the exact 60-minute grace boundary raises YardsStuck even when snapshot sync has stopped",
  () =>
    run(
      withSentrySink((envelopes) =>
        Effect.gen(function* () {
          const { store } = memorySnapshotStore();
          const [one = ""] = yield* sixYards;

          yield* syncYardSnapshots(failingWrites(store, ["1"]));
          expect(yield* runSiteRefresh(store, hourly)).toMatchObject({
            status: "published",
            leftOut: [one],
            overdueStuck: [],
          });
          expect(envelopes).toEqual([]);

          // Snapshot sync stops completely (neither revision nor syncedAt moves).
          yield* TestClock.adjust("59 minutes");
          expect(yield* runSiteRefresh(store, hourly)).toEqual({ status: "current" });
          expect(envelopes).toEqual([]);

          // At the exact 60-minute boundary, hourly refresh runs and alerts loudly on YardsStuck.
          yield* TestClock.adjust("1 minute");
          expect(yield* runSiteRefresh(store, hourly)).toMatchObject({
            status: "published",
            leftOut: [one],
            overdueStuck: [one],
          });
          expect(envelopes).toHaveLength(1);
          expect(envelopes[0]).toContain("site.refresh");
          expect(envelopes[0]).toContain("YardsStuck");
          expect(envelopes[0]).toContain(`"yards":["${one}"]`);
        }),
      ),
    ),
  30_000,
);

test(
  "multiple stuck yards report only overdue yards, while unreadable fellBack objects alert immediately",
  () =>
    run(
      withSentrySink((envelopes) =>
        Effect.gen(function* () {
          const { store } = memorySnapshotStore();
          const paths: string[] = [];

          // 11 yards so 2 failing yards stay below outageAfter(11) = 3.
          for (let i = 1; i <= 10; i++) {
            const code = String(i);
            paths.push(
              yield* publish(code, `Town ${code}`, [
                { vin: `1FTFW1ET0000000${code.padStart(2, "0")}` },
              ]),
            );
          }

          const [one = "", two = ""] = paths;
          yield* syncYardSnapshots(failingWrites(store, ["1"]));

          // 50 minutes later, yard 11 publishes and also fails its first store.
          yield* TestClock.adjust("50 minutes");
          const eleven = yield* publish("11", "Town 11", [{ vin: "1FTFW1ET000000011" }]);
          yield* syncYardSnapshots(failingWrites(store, ["1", "11"]));

          // 10 minutes later: yard 1 is at exact 60m (overdue), yard 11 is at 10m (within grace).
          yield* TestClock.adjust("10 minutes");
          expect(yield* runSiteRefresh(store, atRelease(1))).toMatchObject({
            status: "published",
            leftOut: [one, eleven].sort(),
            overdueStuck: [one],
          });
          expect(envelopes).toHaveLength(1);
          expect(envelopes[0]).toContain(`"yards":["${one}"]`);
          expect(envelopes[0]).not.toContain(eleven);

          // Recover stuck yards, then publish yard 2 and corrupt its new cars object (fellBack).
          yield* syncYardSnapshots(store, "stuck");
          yield* TestClock.adjust("1 minute");
          yield* publish("2", "Town 2", [
            { vin: "1FTFW1ET000000002" },
            { vin: "1FTFW1ET000000102", arrived: today },
          ]);
          yield* syncYardSnapshots(store);
          const { yards } = yield* createYardSnapshots().readIndex(store);
          yield* store.write(yards[two]?.content?.cars ?? "", new Uint8Array([1]));

          envelopes.length = 0;
          expect(yield* runSiteRefresh(store, atRelease(2))).toMatchObject({
            status: "published",
            leftOut: [],
            fellBack: [two],
            overdueStuck: [two],
          });
          expect(envelopes).toHaveLength(1);
          expect(envelopes[0]).toContain("YardsStuck");
          expect(envelopes[0]).toContain(`"yards":["${two}"]`);
        }),
      ),
    ),
  30_000,
);

test(
  "a directory yard missing from index.yards respects confirmedAt grace and alerts once 60 minutes pass",
  () =>
    run(
      withSentrySink((envelopes) =>
        Effect.gen(function* () {
          const { store } = memorySnapshotStore();
          const [one = ""] = yield* sixYards;
          yield* syncYardSnapshots(store);

          // Simulate index.yards missing yard 1 while directory.yards lists it with a fresh confirmedAt.
          const index = yield* createYardSnapshots().readIndex(store);
          const { [one]: _dropped, ...remainingYards } = index.yards;
          yield* store.write(
            YardSnapshotFormat.indexKey,
            pack(JSON.stringify({ ...index, yards: remainingYards })),
          );

          expect(yield* runSiteRefresh(store, atRelease(1))).toMatchObject({
            status: "published",
            leftOut: ["pyp:1"],
            overdueStuck: [],
          });
          expect(envelopes).toEqual([]);

          yield* TestClock.adjust("60 minutes");
          expect(yield* runSiteRefresh(store, atRelease(2))).toMatchObject({
            status: "published",
            leftOut: ["pyp:1"],
            overdueStuck: ["pyp:1"],
          });
          expect(envelopes).toHaveLength(1);
          expect(envelopes[0]).toContain("site.refresh");
          expect(envelopes[0]).toContain("YardsStuck");
        }),
      ),
    ),
  30_000,
);
