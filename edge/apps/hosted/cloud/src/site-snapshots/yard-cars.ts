import { Effect, Option, Schedule, Stream } from "effect";
import { outageAfter } from "../status/outage.ts";
import { SitePagesHeld } from "../telemetry/sentry.ts";
import { type OpenCars, type SnapshotIndex, YardSnapshotFormat } from "../yard-snapshots/format.ts";
import { readRetired, unpack } from "../yard-snapshots/objects.ts";
import { readBytes, type SnapshotReader } from "../yard-snapshots/reader.ts";

/** One dropped read among hundreds is ordinary. */
const READ_RETRY = { times: 3, schedule: Schedule.exponential("200 millis") };

/** Yards read from storage at once. Waiting for each in turn is most of a run. */
const READ_AHEAD = 8;

type YardId = { readonly source: string; readonly code: string };

const yardKey = ({ source, code }: YardId) => JSON.stringify([source, code]);

const open = (bytes: Uint8Array) => unpack(bytes).pipe(Effect.flatMap(YardSnapshotFormat.openCars));

/**
 * Visits every yard's stored cars, one yard at a time. A yard the sync could not store is visited
 * at its last version, which the index still names, and one that was never stored is left out. A
 * yard whose object cannot be read falls back to the newest earlier version still in storage.
 *
 * Fails, so the site keeps its last version, when so many yards are failing that it is an outage,
 * or when a yard that has been stored has no version that can be read: pages may not be built
 * again until the next release, and one bad read must not hide a yard for that long.
 */
export const eachYardCars = Effect.fnUntraced(function* <Yard extends YardId, E>(
  reader: SnapshotReader,
  index: SnapshotIndex,
  yards: readonly Yard[],
  visit: (yard: Yard, cars: OpenCars) => Effect.Effect<void, E>,
) {
  const entries = new Map(
    Object.entries(index.yards).map(([path, entry]) => [
      yardKey(entry),
      { path, key: entry.content?.cars ?? null },
    ]),
  );

  const visited: { readonly yard: Yard; readonly path: string; readonly key: string }[] = [];
  const leftOut: string[] = [];

  for (const yard of yards) {
    const { path, key } = entries.get(yardKey(yard)) ?? {
      path: `${yard.source}:${yard.code}`,
      key: null,
    };

    if (key === null) leftOut.push(path);
    else visited.push({ yard, path, key });
  }

  const held = (paths: readonly string[], why: string) =>
    new SitePagesHeld({
      paths,
      message: `${why}: ${paths.slice(0, 10).join(", ")}${paths.length > 10 ? ` and ${paths.length - 10} more` : ""}. The site-wide pages keep their last version, and the next run tries again.`,
    });

  const stuck = new Set(index.stuck.map(({ path }) => path));
  const failing = [...leftOut, ...visited.flatMap(({ path }) => (stuck.has(path) ? [path] : []))];

  const checkOutage = Effect.suspend(() =>
    failing.length >= outageAfter(yards.length)
      ? Effect.fail(
          held(failing, `${failing.length} of ${yards.length} yards could not be stored or read`),
        )
      : Effect.void,
  );

  yield* checkOutage;
  const fellBack: string[] = [];

  const readOlder = Effect.fnUntraced(function* ({ source, code }: YardId, path: string) {
    const folder = YardSnapshotFormat.folder(YardSnapshotFormat.carsFolder(source, code)) + "/";
    const retired = yield* readRetired(reader, YardSnapshotFormat.retiredKey);

    // Keys start with the time they were written.
    const older = retired
      .flatMap(({ key }) => (key.startsWith(folder) ? [key] : []))
      .sort()
      .reverse();

    for (const key of older) {
      const cars = yield* readBytes(reader, key).pipe(Effect.flatMap(open), Effect.option);

      if (Option.isSome(cars)) return cars.value;
    }

    return yield* held([path], "No version of this yard's cars can be read");
  });

  yield* Stream.fromIterable(visited).pipe(
    // Only the small packed copies are read ahead. One yard at a time is unpacked.
    Stream.mapEffect(
      (entry) =>
        readBytes(reader, entry.key).pipe(
          Effect.retry(READ_RETRY),
          Effect.option,
          Effect.map((bytes) => ({ ...entry, bytes })),
        ),
      { concurrency: READ_AHEAD },
    ),
    Stream.runForEach(({ yard, path, bytes }) =>
      Effect.gen(function* () {
        const current = yield* Effect.fromOption(bytes).pipe(Effect.flatMap(open), Effect.option);

        if (Option.isSome(current)) return yield* visit(yard, current.value);
        fellBack.push(path);

        if (!stuck.has(path)) failing.push(path);
        yield* checkOutage;
        yield* visit(yard, yield* readOlder(yard, path));
      }),
    ),
  );

  return {
    yards: visited.map(({ yard }) => yard),
    /** Paths of yards shown at an earlier version, because their current one cannot be read. */
    fellBack,
    /** Paths of listed yards that no page shows yet, because no version was ever stored. */
    leftOut,
  };
});
