import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { PypFilterResponse, PypLocation } from "./native.ts";
import { pypYard, transformPypVehicle } from "./vehicle.ts";

const id = Schema.String.check(Schema.isUUID(4));

const bounded = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const clock = bounded(0, 8_640_000_000_000_000);
const pageSize = 500;

export const PypReceipt = Schema.Struct({
  attemptId: id,
  receivedAt: clock,
  bytes: bounded(1, 32 * 1024 * 1024),
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
});

export type PypReceipt = typeof PypReceipt.Type;

const page = Schema.Struct({ yard: Schema.NonEmptyString, page: Schema.Natural, body: PypReceipt });

const chunk = Schema.Struct({
  directory: PypReceipt,
  pages: Schema.Array(page).check(Schema.isMinLength(1), Schema.isMaxLength(30)),
});

export const PypDayManifest = Schema.Struct({
  version: Schema.Literal(1),
  source: Schema.Literal("pyp"),
  day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  runId: id,
  startedAt: clock,
  closedAt: clock,
  chunks: Schema.Array(chunk).check(Schema.isMinLength(1)),
});

export type PypDayManifest = typeof PypDayManifest.Type;

export type PypYard = ReturnType<typeof pypYard>;

export type PypVehicle = NonNullable<ReturnType<typeof transformPypVehicle>>;

export type PypPageResult = { raw: number; vehicles: number };

export class PypDailyError extends Schema.TaggedError<PypDailyError>()("PypDailyError", {
  message: Schema.String,
}) {}

type Work<A> = Effect.Effect<A, PypDailyError>;

export interface PypDailyPorts {
  read: (ref: PypReceipt) => Work<Uint8Array>;
  stageYards: (chunk: number, yards: readonly PypYard[]) => Work<void>;
  stagePage: (
    ordinal: number,
    yard: string,
    page: number,
    vehicles: readonly PypVehicle[],
    raw: number,
  ) => Work<void>;
  step: (ordinal: number, work: Work<PypPageResult>) => Work<PypPageResult>;
}

const invalid = (message: string) => new PypDailyError({ message });

function readBody<A, I>(ports: PypDailyPorts, ref: PypReceipt, schema: Schema.Codec<A, I>) {
  return Effect.gen(function* () {
    const bytes = yield* ports.read(ref);

    if (
      bytes.byteLength !== ref.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== ref.sha256
    )
      return yield* invalid("PYP archive body differs from its recorded size or digest.");

    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () => invalid("Invalid UTF-8 PYP archive body."),
    });

    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
      Effect.mapError(() => invalid("PYP response failed its native JSON schema.")),
    );
  });
}

function checkReceipts(run: PypDayManifest) {
  const start = Date.parse(run.day + "T00:00:00Z");

  if (
    !Number.isFinite(start) ||
    new Date(start).toISOString().slice(0, 10) !== run.day ||
    run.startedAt < start ||
    run.closedAt < run.startedAt ||
    run.closedAt >= start + 86_400_000
  )
    return invalid("PYP run is outside its sealed UTC day.");
  const seen = new Set<string>();
  let last = run.startedAt;

  for (const part of run.chunks) {
    for (const ref of [part.directory, ...part.pages.map((p) => p.body)]) {
      if (seen.has(ref.attemptId) || ref.receivedAt < last || ref.receivedAt > run.closedAt)
        return invalid("PYP native attempt is duplicated or outside its ordered run.");
      last = ref.receivedAt;
      seen.add(ref.attemptId);
    }
  }
}

function pageWork(
  ports: PypDailyPorts,
  ordinal: number,
  requested: typeof page.Type,
  location: PypLocation,
) {
  return Effect.gen(function* () {
    const response = yield* readBody(ports, requested.body, PypFilterResponse);
    const { Request, Vehicles } = response.ResponseData;

    if (
      !response.Success ||
      Request.YardCode.length !== 1 ||
      Request.YardCode[0] !== requested.yard ||
      Request.PageNumber !== requested.page + 1 ||
      Request.PageSize !== pageSize ||
      Request.Filter !== "" ||
      Request.FilterDeals ||
      Vehicles.length > pageSize ||
      Vehicles.some((v) => v.YardCode !== requested.yard)
    )
      return yield* invalid("PYP response does not match its successful unfiltered store request.");

    const rows = Vehicles.flatMap((row) => {
      const canonical = transformPypVehicle(row, location);

      return canonical ? [canonical] : [];
    });

    yield* ports.stagePage(ordinal, requested.yard, requested.page, rows, Vehicles.length);

    return { raw: Vehicles.length, vehicles: rows.length };
  });
}

export function runPypDaily(input: PypDayManifest, ports: PypDailyPorts) {
  return Effect.gen(function* () {
    const run = yield* Schema.decodeUnknownEffect(PypDayManifest)(input).pipe(
      Effect.mapError(() => invalid("Invalid PYP day manifest.")),
    );

    const problem = checkReceipts(run);

    if (problem) return yield* problem;
    let stores: readonly string[] | undefined;
    let storeIndex = 0;
    let pageNumber = 0;
    let pages = 0;
    let raw = 0;
    let vehicles = 0;

    for (const [chunkIndex, part] of run.chunks.entries()) {
      // The ordinary connector reacquires its directory on every chunk, filters malformed
      // locations and requires the sorted store membership to remain identical.
      const directory = yield* readBody(ports, part.directory, Schema.Array(Schema.Json));
      const locations = directory.filter(Schema.is(PypLocation));
      const byCode = new Map(locations.map((location) => [location.LocationCode, location]));
      const codes = [...byCode.keys()].sort();

      if (
        codes.length < 20 ||
        codes.length !== locations.length ||
        codes.includes("") ||
        (stores && (stores.length !== codes.length || stores.some((code, i) => code !== codes[i])))
      )
        return yield* invalid("PYP directory is incomplete, duplicated or changed between chunks.");
      stores = codes;
      yield* ports.stageYards(chunkIndex, locations.map(pypYard));

      for (const requested of part.pages) {
        const location = byCode.get(requested.yard);

        if (!location || requested.yard !== stores[storeIndex] || requested.page !== pageNumber)
          return yield* invalid(
            "PYP page skips or repeats a frozen store or zero-based page coordinate.",
          );
        const completed = yield* ports.step(pages, pageWork(ports, pages, requested, location));

        if (
          !Number.isSafeInteger(completed.raw) ||
          !Number.isSafeInteger(completed.vehicles) ||
          completed.raw < 0 ||
          completed.raw > pageSize ||
          completed.vehicles < 0 ||
          completed.vehicles > completed.raw
        )
          return yield* invalid("Invalid persisted PYP page counts.");
        pages++;
        raw += completed.raw;
        vehicles += completed.vehicles;

        if (completed.raw < pageSize) {
          storeIndex++;
          pageNumber = 0;
        } else pageNumber++;
      }
    }

    if (!stores || storeIndex !== stores.length || pageNumber !== 0)
      return yield* invalid("PYP run has no terminal short or empty page for every frozen store.");

    return {
      source: "pyp",
      day: run.day,
      runId: run.runId,
      yards: stores.length,
      chunks: run.chunks.length,
      pages,
      raw,
      vehicles,
      liveGateDays: 0,
    } as const;
  });
}
