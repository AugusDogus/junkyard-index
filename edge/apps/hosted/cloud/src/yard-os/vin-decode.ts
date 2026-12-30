import {
  YardOsVin,
  type YardOsVinDecodeError,
  type YardOsVinDecodeResult,
} from "@junkyard-index/hosted-cloud-web/yard-os";
import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { ConsumerBrand } from "@junkyard-index/inventory/consumer-brand";
import { ConsumerModel } from "@junkyard-index/inventory/consumer-model";
import { PublishedVehicle, VinDecode } from "@junkyard-index/inventory/published-vehicle";
import { VehicleEngine } from "@junkyard-index/inventory/vehicle-engine";
import { VehicleName } from "@junkyard-index/inventory/vehicle-name";
import { Clock, Effect, Option, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";

const optionalField = Schema.optionalKey(Schema.NullOr(Schema.String));

const VpicRow = Schema.Struct({
  ErrorCode: optionalField,
  Make: optionalField,
  Model: optionalField,
  ModelYear: optionalField,
  Trim: optionalField,
  Series: optionalField,
  Series2: optionalField,
  DriveType: optionalField,
  ElectrificationLevel: optionalField,
  DisplacementL: optionalField,
  EngineCylinders: optionalField,
  EngineConfiguration: optionalField,
  TransmissionStyle: optionalField,
  TransmissionSpeeds: optionalField,
  BodyClass: optionalField,
  FuelTypePrimary: optionalField,
});

const VpicResponse = Schema.Struct({
  Results: Schema.Array(VpicRow),
});

const decodeVpicJson = Schema.decodeUnknownOption(Schema.fromJsonString(VpicResponse));

const CacheRow = Schema.Array(
  Schema.Struct({
    data: Schema.NullOr(VinDecode),
  }),
);

type VpicDecodedFields = {
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly trim: string | null;
  readonly engine: string | null;
  readonly transmission: string | null;
  readonly driveType: string | null;
  readonly bodyClass: string | null;
  readonly fuelType: string | null;
};

function cleanValue(raw: string | null | undefined): string | null {
  const value = raw?.trim() ?? "";

  if (!value || value.toLowerCase() === "not applicable") return null;

  return value;
}

export function formatEngineSpec(input: {
  readonly displacementL: string | null;
  readonly cylinders: string | null;
  readonly configuration: string | null;
  readonly fuelType: string | null;
}): string | null {
  const displacement = input.displacementL
    ? VehicleEngine.normalize(`${input.displacementL}L`)
    : null;

  const cylinders = input.cylinders && /^\d{1,2}$/u.test(input.cylinders) ? input.cylinders : null;
  const config = input.configuration?.toLowerCase() ?? "";

  let layout = "";

  if (cylinders) {
    if (config.includes("v-shape") || config === "v") layout = `V${cylinders}`;
    else if (config.includes("in-line") || config.includes("inline")) layout = `I${cylinders}`;
    else if (config.includes("flat") || config.includes("horizontally")) layout = `H${cylinders}`;
    else layout = `${cylinders}-Cyl`;
  }

  const parts: string[] = [];

  if (displacement) parts.push(displacement);

  if (layout) parts.push(layout);

  if (parts.length === 0 && input.fuelType?.toLowerCase().includes("electric")) return "Electric";

  if (parts.length > 0 && input.fuelType?.toLowerCase().includes("diesel")) parts.push("Diesel");

  return parts.length > 0 ? parts.join(" ") : null;
}

export function formatTransmissionSpec(input: {
  readonly speeds: string | null;
  readonly style: string | null;
}): string | null {
  const style = input.style;
  const speeds = input.speeds && /^\d{1,2}$/u.test(input.speeds) ? input.speeds : null;

  if (!style) return null;

  const lower = style.toLowerCase();

  if (lower.includes("cvt") || lower.includes("continuously variable")) return "CVT";

  const label = lower.includes("manual")
    ? "Manual"
    : lower.includes("dual-clutch") || lower.includes("dct")
      ? "DCT"
      : lower.includes("automatic")
        ? "Automatic"
        : style;

  return speeds ? `${speeds}-Speed ${label}` : label;
}

function formatDriveType(raw: string | null): string | null {
  if (!raw) return null;

  const upper = raw.toUpperCase();

  if (upper.includes("AWD") || upper.includes("ALL-WHEEL")) return "AWD";

  if (upper.includes("4WD") || upper.includes("4X4") || upper.includes("4-WHEEL")) return "4WD";

  if (upper.includes("FWD") || upper.includes("FRONT-WHEEL")) return "FWD";

  if (upper.includes("RWD") || upper.includes("REAR-WHEEL")) return "RWD";

  if (upper.includes("4X2")) return "2WD";

  return raw;
}

export function parseVpicResponseText(bodyText: string): VpicDecodedFields | null {
  const parsed = decodeVpicJson(bodyText);

  if (Option.isNone(parsed)) return null;

  const [row] = parsed.value.Results;

  if (!row) return null;

  const rawMake = cleanValue(row.Make);
  const rawModel = cleanValue(row.Model);
  const rawYear = cleanValue(row.ModelYear);
  const year = rawYear ? Number(rawYear) : NaN;

  if (!rawMake || !rawModel || !Number.isInteger(year) || year < 1981 || year > 2100) return null;

  const canonicalMake = normalizeCanonicalMake(rawMake);
  const makeLabel = canonicalMake === "Other" ? VehicleName.display(rawMake) : canonicalMake;
  const brand = ConsumerBrand.resolve(makeLabel, rawModel, rawMake);

  const trim = cleanValue(row.Trim);
  const series = cleanValue(row.Series);
  const series2 = cleanValue(row.Series2);
  const driveTypeRaw = cleanValue(row.DriveType);
  const electrificationLevel = cleanValue(row.ElectrificationLevel);
  const fuelType = cleanValue(row.FuelTypePrimary);

  const model = ConsumerModel.resolve({
    make: brand.make,
    model: brand.model,
    year,
    trim,
    series,
    series2,
    driveType: driveTypeRaw,
    electrificationLevel,
  });

  return {
    year,
    make: brand.make,
    model,
    trim,
    engine: formatEngineSpec({
      displacementL: cleanValue(row.DisplacementL),
      cylinders: cleanValue(row.EngineCylinders),
      configuration: cleanValue(row.EngineConfiguration),
      fuelType,
    }),
    transmission: formatTransmissionSpec({
      speeds: cleanValue(row.TransmissionSpeeds),
      style: cleanValue(row.TransmissionStyle),
    }),
    driveType: formatDriveType(driveTypeRaw),
    bodyClass: cleanValue(row.BodyClass),
    fuelType,
  };
}

export type VinDecodeOutcome =
  | { readonly ok: true; readonly result: YardOsVinDecodeResult }
  | { readonly ok: false; readonly status: 400 | 404 | 502; readonly body: YardOsVinDecodeError };

type VpicFetcher = (vin: string) => Effect.Effect<Option.Option<VpicDecodedFields>>;

const fetchVpicLive: VpicFetcher = (vin) =>
  Effect.tryPromise(async () => {
    const response = await fetch(
      `https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValues/${encodeURIComponent(vin)}?format=json`,
      {
        method: "GET",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(6000),
      },
    );

    if (!response.ok) return null;

    const text = await response.text();

    return parseVpicResponseText(text);
  }).pipe(
    Effect.map((decoded) => Option.fromNullishOr(decoded)),
    Effect.orElseSucceed(() => Option.none<VpicDecodedFields>()),
  );

type CacheLookup = (pattern: string) => Effect.Effect<Option.Option<typeof VinDecode.Type>>;

const lookupSqlCache: CacheLookup = (pattern) =>
  Effect.gen(function* () {
    const sql = yield* Effect.serviceOption(SqlClient.SqlClient);

    if (Option.isNone(sql)) return Option.none();

    const rows = yield* sql.value`
      SELECT data FROM inventory.vin_decode_cache WHERE pattern = ${pattern} LIMIT 1
    `.pipe(Effect.option);

    if (Option.isNone(rows)) return Option.none();

    const decoded = Schema.decodeUnknownOption(CacheRow)(rows.value);

    if (Option.isNone(decoded)) return Option.none();

    const data = decoded.value[0]?.data ?? null;

    return Option.fromNullishOr(data);
  });

export const decodeYardOsVin = Effect.fnUntraced(function* (
  rawVin: string | null,
  deps?: {
    readonly lookupCache?: CacheLookup;
    readonly fetchVpic?: VpicFetcher;
  },
): Effect.fn.Return<VinDecodeOutcome> {
  const startedAt = yield* Clock.currentTimeMillis;
  const vin = rawVin ? YardOsVin.normalize(rawVin) : "";

  if (!YardOsVin.isValidFormat(vin)) {
    return {
      ok: false,
      status: 400,
      body: {
        code: "invalid_vin",
        error:
          "Enter a valid 17-character VIN (letters and numbers, excluding I, O, and Q). You can also enter specs manually.",
      },
    };
  }

  const checkDigitValid = YardOsVin.hasValidCheckDigit(vin);
  const inferredYear = YardOsVin.inferModelYear(vin);
  const pattern = inferredYear ? PublishedVehicle.pattern(vin, inferredYear) : null;

  const readCache = deps?.lookupCache ?? lookupSqlCache;
  const readVpic = deps?.fetchVpic ?? fetchVpicLive;

  const [cached, vpic] = yield* Effect.all(
    [pattern ? readCache(pattern) : Effect.succeed(Option.none()), readVpic(vin)],
    { concurrency: "unbounded" },
  );

  const finishedAt = yield* Clock.currentTimeMillis;
  const latencyMs = Math.max(1, finishedAt - startedAt);

  if (Option.isSome(vpic)) {
    const live = vpic.value;
    const hit = Option.isSome(cached);

    return {
      ok: true,
      result: {
        vin,
        year: live.year,
        make: live.make,
        model: live.model,
        trim: live.trim ?? (hit ? cached.value.trim : null),
        engine: live.engine,
        transmission: live.transmission,
        driveType: live.driveType ?? (hit ? formatDriveType(cached.value.driveType ?? null) : null),
        bodyClass: live.bodyClass,
        fuelType: live.fuelType,
        checkDigitValid,
        source: hit ? "cache_plus_vpic" : "vpic_live",
        latencyMs,
      },
    };
  }

  if (Option.isSome(cached)) {
    const hit = cached.value;
    const brand = ConsumerBrand.resolve(hit.make, hit.model);

    const model = ConsumerModel.resolve({
      make: brand.make,
      model: brand.model,
      year: hit.year,
      trim: hit.trim,
      series: hit.series ?? null,
      series2: hit.series2 ?? null,
      driveType: hit.driveType ?? null,
      electrificationLevel: hit.electrificationLevel ?? null,
    });

    return {
      ok: true,
      result: {
        vin,
        year: hit.year,
        make: brand.make,
        model,
        trim: hit.trim,
        engine: null,
        transmission: null,
        driveType: formatDriveType(hit.driveType ?? null),
        bodyClass: null,
        fuelType: null,
        checkDigitValid,
        source: "cache_only",
        latencyMs,
      },
    };
  }

  return {
    ok: false,
    status: 404,
    body: {
      code: "not_found",
      error:
        "Could not decode this VIN from NHTSA vPIC or cache. Double-check the characters or enter Year, Make, and Model manually.",
    },
  };
});

export const yardOsVinDecodeResponse = Effect.fnUntraced(function* (rawVin: string | null) {
  const outcome = yield* decodeYardOsVin(rawVin);

  if (!outcome.ok) {
    return yield* HttpServerResponse.json(outcome.body, {
      status: outcome.status,
      headers: {
        "cache-control": "private, no-store",
        "x-robots-tag": "noindex, nofollow",
      },
    });
  }

  return yield* HttpServerResponse.json(outcome.result, {
    status: 200,
    headers: {
      "cache-control": "private, no-store",
      "x-robots-tag": "noindex, nofollow",
    },
  });
});
