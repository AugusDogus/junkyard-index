import { readUrgiisCensus } from "@junkyard-index/crawlers/urgiis-census";
import { urgiisSnapshot } from "@junkyard-index/crawlers/urgiis-snapshot";
import { URGIIS_TENANTS } from "@junkyard-index/crawlers/urgiis-tenant";
import { Effect, Option, Schema } from "effect";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";

const NativeDocument = Schema.fromJsonString(
  Schema.Struct({ url: Schema.String, html: Schema.String }),
);

const object = Schema.Record(Schema.String, Schema.Json);

const Golden = Schema.fromJsonString(
  Schema.Struct({
    code: Schema.Literals(["lambert", "norbs"]),
    documentsSha256: Schema.String,
    reads: Schema.Natural,
    vehicles: Schema.Array(object),
    yard: object,
    observedVins: Schema.Array(Schema.String),
    accounting: object,
  }),
);

// These receipts were regenerated using the pinned legacy publisher in three-page chunks.
const goldens = {
  lambert: "90645f39839b460783f8fd0aad74500d3dcb4e0e3b9a30629d9830d74dc2e93c",
  norbs: "72eee74e300969e9cd1597059510fcb1b356501696f70b084c11abc674a8d9ef",
} as const;

async function judge(root: string, code: keyof typeof goldens) {
  const tenant = URGIIS_TENANTS[code];
  const expectedBytes = await Bun.file(join(root, code + "-expected.json")).bytes();

  if (createHash("sha256").update(expectedBytes).digest("hex") !== goldens[code])
    throw new Error(
      code + " publication golden failed its SHA-256 check. Rebuild it with the pinned publisher.",
    );

  const expected = Schema.decodeUnknownSync(Golden)(
    new TextDecoder("utf-8", { fatal: true }).decode(expectedBytes),
  );

  const hash = createHash("sha256");
  const file = createReadStream(join(root, code + "-documents.jsonl"));
  file.on("data", (bytes) => hash.update(bytes));
  const lines = createInterface({ input: file, crlfDelay: Infinity });
  const entries = lines[Symbol.asyncIterator]();

  try {
    const census = await Effect.runPromise(
      readUrgiisCensus(tenant, async () => {
        const row = await entries.next();

        if (row.done) return undefined;
        const document = Schema.decodeUnknownOption(NativeDocument)(row.value);

        if (Option.isNone(document))
          throw new Error("Private IIS archive row must contain a URL and HTML body.");

        return document.value;
      }),
    );

    if (
      hash.digest("hex") !== expected.documentsSha256 ||
      census.responses !== expected.reads ||
      code !== expected.code
    )
      throw new Error(
        code + " native census differs from its publication golden. Rebuild the private replay.",
      );

    const snapshot = await Effect.runPromise(
      urgiisSnapshot(tenant, census.pages, census.arrivals, expected.vehicles.length),
    );

    const fields = expected.vehicles.reduce((n, row) => n + Object.keys(row).length, 0);

    const modeled = expected.vehicles.filter(
      (v) => v.detailsUrl !== tenant.origin + tenant.arrivalsPath,
    ).length;

    const vehicleMismatches = expected.vehicles.reduce(
      (n, v, i) => n + Number(!isDeepStrictEqual(v, snapshot.vehicles[i])),
      0,
    );

    if (
      snapshot.vehicles.length !== expected.vehicles.length ||
      vehicleMismatches ||
      modeled !== snapshot.modeledVehicles ||
      !isDeepStrictEqual(snapshot.yard, expected.yard) ||
      !isDeepStrictEqual(snapshot.accounting, expected.accounting) ||
      !isDeepStrictEqual(snapshot.observedVins, expected.observedVins)
    )
      throw new Error(
        code +
          " publication differs from the pinned publisher. " +
          JSON.stringify({
            rows: snapshot.vehicles.length,
            vehicleMismatches,
            modeledVehicles: snapshot.modeledVehicles,
            protectedVins: snapshot.observedVins.length,
            accounting: snapshot.accounting,
            yardMatches: isDeepStrictEqual(snapshot.yard, expected.yard),
            protectedVinOrderMatches: isDeepStrictEqual(
              snapshot.observedVins,
              expected.observedVins,
            ),
          }),
      );

    console.log(
      JSON.stringify({
        code,
        documents: census.responses,
        bytes: census.bytes,
        makes: census.makes,
        models: census.pages.length,
        arrivals: census.arrivals.length,
        badgeDrift: census.badgeDrift,
        platformUnreachable: census.platformUnreachable,
        advertised: census.advertised,
        vehicles: snapshot.vehicles.length,
        modeledVehicles: modeled,
        fields,
        vehicleMismatches,
        protectedVins: snapshot.observedVins.length,
        ...snapshot.accounting,
      }),
    );
  } finally {
    lines.close();
    file.destroy();
  }
}

const root = process.argv[2];

if (!root)
  throw new Error("Pass the private output directory from scripts/rewrite/urgiis-golden.sh.");

for (const code of ["lambert", "norbs"] as const) await judge(root, code);
