import {
  firstDigest as initialDigest,
  stagedDigest as publicationDigest,
  stageToken,
  runOrdinal,
} from "./chesterfield-stage.ts";
import { Effect, Schema } from "effect";
import {
  type ChesterfieldEvidence,
  ChesterfieldCatalog,
  ChesterfieldEvidenceError,
  replayChesterfield,
  resumeChesterfield,
} from "../../src/chesterfield/census.ts";
import {
  discoverChesterfield,
  openChesterfieldDirectory,
  readChesterfieldModelQueries,
} from "../../src/chesterfield/discovery.ts";
import { ChesterfieldQuery } from "../../src/chesterfield/form.ts";
import { CHESTERFIELD_YARDS, CHESTERFIELD_INVENTORY_URL } from "../../src/chesterfield/yard.ts";
import {
  fixtureDonor,
  queries,
  photos,
  pageBytes,
  photoBytes,
  largestPage,
  largestPhoto,
} from "./chesterfield-fixture.ts";

type Read = (request: Request) => Promise<Response>;

const appOrigin = "https://fixture.invalid";
const asOfMs = Date.UTC(2026, 10, 12, 18);

function verify(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function requestBody(read: Read, path: string) {
  return Effect.tryPromise({
    try: async () => {
      const response = await read(new Request("https://fixture.invalid/chesterfield/" + path));

      if (!response.ok)
        throw new Error(
          response.headers.has("x-chesterfield-reconcile")
            ? await response.text()
            : "HTTP " + response.status + " at " + path,
        );

      return response;
    },
    catch: (e) => new ChesterfieldEvidenceError({ message: String(e) }),
  });
}

function receipt(read: Read, path: string) {
  return requestBody(read, path).pipe(
    Effect.flatMap((response) =>
      Effect.tryPromise({
        try: async () => ({
          bytes: new Uint8Array(await response.arrayBuffer()),
          sha256: response.headers.get("x-sha256") ?? "",
          length: Number(response.headers.get("x-body-bytes")),
        }),
        catch: (e) => new ChesterfieldEvidenceError({ message: String(e) }),
      }),
    ),
  );
}

function meter(read: Read) {
  const measured = {
    discoveryCalls: 0,
    pageCalls: 0,
    photoCalls: 0,
    pageBytes: 0,
    photoBytes: 0,
    largestPage: 0,
    largestPhoto: 0,
  };

  const photoHashes = new Map<string, string>();

  const text = (path: string) =>
    requestBody(read, path).pipe(
      Effect.flatMap((response) =>
        Effect.tryPromise({
          try: async () => {
            measured.discoveryCalls++;

            return await response.text();
          },
          catch: (e) => new ChesterfieldEvidenceError({ message: String(e) }),
        }),
      ),
    );

  const evidence: ChesterfieldEvidence = {
    page: (query) =>
      receipt(read, "page/" + (Number(query.modelId) - 1)).pipe(
        Effect.tap((page) =>
          Effect.sync(() => {
            measured.pageCalls++;
            measured.pageBytes += page.bytes.length;
            measured.largestPage = Math.max(measured.largestPage, page.bytes.length);
          }),
        ),
      ),
    photo: (blob) =>
      receipt(read, "photo/" + blob).pipe(
        Effect.tap((photo) =>
          Effect.sync(() => {
            measured.photoCalls++;
            measured.photoBytes += photo.bytes.length;
            measured.largestPhoto = Math.max(measured.largestPhoto, photo.bytes.length);
            photoHashes.set(blob, photo.sha256);
          }),
        ),
      ),
  };

  return { measured, text, evidence, photoHashes };
}

function verifyVehicles(
  vehicles: Effect.Success<ReturnType<typeof replayChesterfield>>["vehicles"],
  photoHashes: ReadonlyMap<string, string>,
) {
  for (const vehicle of vehicles) {
    const id = Number(vehicle.stockNumber) - 1;
    const expected = fixtureDonor(id);
    const yard = CHESTERFIELD_YARDS[expected.yard];
    const hash = expected.photo === null ? null : photoHashes.get(String(expected.photo));
    verify(
      expected.accepted &&
        hash !== undefined &&
        vehicle.vin === expected.vin &&
        vehicle.stockNumber === expected.stock &&
        vehicle.year === 2010 &&
        vehicle.make.toUpperCase() === expected.make &&
        vehicle.model === expected.model &&
        vehicle.source === "chesterfield" &&
        vehicle.availableDate === "2026-11-12T00:00:00.000Z" &&
        vehicle.color === (id < 68 ? null : "Red") &&
        vehicle.row === (id === 70 ? null : "R4") &&
        vehicle.engine === "2.4 L" &&
        vehicle.imageUrl === (hash === null ? null : appOrigin + "/api/inventory-photos/" + hash) &&
        vehicle.locationCode === yard.code &&
        vehicle.locationName === yard.name &&
        vehicle.locationCity === yard.city &&
        vehicle.state === "Virginia" &&
        vehicle.stateAbbr === "VA" &&
        vehicle.lat === yard.lat &&
        vehicle.lng === yard.lng &&
        vehicle.detailsUrl === CHESTERFIELD_INVENTORY_URL &&
        [
          vehicle.trim,
          vehicle.transmission,
          vehicle.section,
          vehicle.space,
          vehicle.partsUrl,
          vehicle.pricesUrl,
        ].every((v) => v === null),
      "Synthetic canonical fields disagree for donor " + id,
    );
  }
}

export async function runChesterfieldWorkload(read: Read) {
  const { measured, text, evidence, photoHashes } = meter(read);

  const discovered = await Effect.runPromise(
    discoverChesterfield({
      session: text("session"),
      newest: text("newest"),
      models: (make) => text("models/" + make),
    }),
  );

  verify(
    discovered.queries.length === queries &&
      discovered.controls.length === 120 &&
      discovered.directory.makes.length === 73 &&
      discovered.yards.length === 3,
    "Synthetic native discovery missed catalog controls.",
  );
  const catalog = { ...discovered, asOfMs, previousAcceptedCount: 2237, appOrigin };
  const { yards, ...input } = catalog;
  void yards;

  const snapshot = await Effect.runPromise(
    replayChesterfield(Schema.decodeUnknownSync(ChesterfieldCatalog)(input), evidence),
  );

  verify(
    measured.discoveryCalls === 75 &&
      measured.pageCalls === queries &&
      measured.photoCalls === photos &&
      measured.pageBytes === pageBytes &&
      measured.photoBytes === photoBytes &&
      measured.largestPage === largestPage &&
      measured.largestPhoto === largestPhoto,
    "Physical callback or body size differs from the measured archive envelope.",
  );
  verify(
    snapshot.vehicles.length === 2237 &&
      snapshot.recordsProcessed === 2269 &&
      snapshot.duplicateVehicles === 25 &&
      snapshot.recordsRejected === 7 &&
      snapshot.observedVins.length === 0,
    "Chesterfield publication accounting changed.",
  );
  verifyVehicles(snapshot.vehicles, photoHashes);

  return {
    ...measured,
    publicationDigest: publicationDigest(initialDigest, snapshot.vehicles),
    accepted: snapshot.vehicles.length,
    rejected: snapshot.recordsRejected,
    repeats: snapshot.duplicateVehicles,
    readCallbacks: measured.discoveryCalls + measured.pageCalls + measured.photoCalls,
  };
}

const discovery = Schema.Struct({
  phase: Schema.Literal("directory"),
  index: Schema.Natural,
  directory: ChesterfieldCatalog.fields.directory,
  controls: ChesterfieldCatalog.fields.controls,
  queries: Schema.Array(ChesterfieldQuery),
});

const inventory = Schema.Struct({
  phase: Schema.Literal("inventory"),
  catalog: ChesterfieldCatalog,
  publicationDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  checkpoint: Schema.NullOr(Schema.Struct({ sha256: Schema.String, body: Schema.String })),
});

const readState = Schema.decodeUnknownSync(Schema.Union([discovery, inventory]));

async function open(read: Read) {
  const { text, measured } = meter(read);

  const opened = await Effect.runPromise(
    openChesterfieldDirectory({ session: text("session"), newest: text("newest") }),
  );

  verify(
    opened.controls.length === 120 &&
      opened.yards.length === 3 &&
      opened.directory.makes.length === 73,
    "Incomplete synthetic directory.",
  );

  return {
    state: JSON.stringify({
      phase: "directory",
      index: 0,
      directory: opened.directory,
      controls: opened.controls,
      queries: [],
    }),
    ...measured,
    rows: [],
    staged: 0,
    readCallbacks: measured.discoveryCalls,
  };
}

async function advance(read: Read, serialized: string) {
  const { text, measured, evidence, photoHashes } = meter(read);

  if (serialized.length > 18_000_000) throw new Error("Synthetic checkpoint is oversized.");
  const state = readState(JSON.parse(serialized), { onExcessProperty: "error" });

  if (state.phase === "directory") {
    const discovered = [...state.queries];
    const makes = state.directory.makes.slice(state.index, state.index + 32);
    verify(makes.length > 0, "Invalid fixture directory cursor.");

    for (const make of makes) {
      const body = await Effect.runPromise(text("models/" + make.id));
      discovered.push(
        ...(await Effect.runPromise(readChesterfieldModelQueries(state.directory, make.id, body))),
      );
    }

    const index = state.index + makes.length;

    const next =
      index < state.directory.makes.length
        ? { ...state, index, queries: discovered }
        : {
            phase: "inventory",
            publicationDigest: initialDigest,
            catalog: {
              directory: state.directory,
              controls: state.controls,
              queries: discovered,
              asOfMs,
              appOrigin,
              previousAcceptedCount: 2237,
            },
            checkpoint: null,
          };

    if (index === state.directory.makes.length)
      verify(discovered.length === queries, "Missing discovered model.");

    return {
      state: JSON.stringify(next),
      ...measured,
      rows: [],
      staged: 0,
      readCallbacks: measured.discoveryCalls,
    };
  }

  const result = await Effect.runPromise(
    resumeChesterfield(state.catalog, evidence, state.checkpoint),
  );

  verify(
    result.reads === measured.pageCalls + measured.photoCalls && result.reads <= 32,
    "Inventory exceeded its physical callback allowance.",
  );
  verifyVehicles(result.vehicles, photoHashes);

  if (!result.checkpoint)
    verify(
      result.accepted === 2237 &&
        result.recordsRejected === 7 &&
        result.recordsProcessed === 2269 &&
        result.duplicateVehicles === 25,
      "Final checkpoint failed synthetic admission.",
    );
  const digest = publicationDigest(state.publicationDigest, result.vehicles);

  return {
    publicationDigest: digest,
    state: result.checkpoint
      ? JSON.stringify({ ...state, publicationDigest: digest, checkpoint: result.checkpoint })
      : null,
    ...measured,
    rows: result.vehicles,
    staged: result.vehicles.length,
    accepted: result.accepted,
    rejected: result.recordsRejected,
    repeats: result.duplicateVehicles,
    readCallbacks: result.reads,
  };
}

export function startChesterfieldWorkload(read: Read, run: string) {
  const token = Schema.decodeUnknownSync(stageToken)({ run, ordinal: 0, prior: initialDigest });

  return runOrdinal(read, token, (reader) => open(reader));
}

export function stepChesterfieldWorkload(read: Read, serialized: string, run: string) {
  if (serialized.length > 256) throw new Error("Oversized Chesterfield receipt.");

  const token = Schema.decodeUnknownSync(stageToken)(JSON.parse(serialized), {
    onExcessProperty: "error",
  });

  if (!token.ordinal || token.run !== run)
    throw new Error("Chesterfield receipt belongs to a different run or ordinal.");

  return runOrdinal(read, token, (reader, previous) => {
    if (previous === null) throw new Error("Missing staged Chesterfield predecessor.");

    return advance(reader, previous);
  });
}
