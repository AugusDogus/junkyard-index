import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { PublishedVehicle, type VinDecode } from "@junkyard-index/inventory/published-vehicle";
import { VehicleName } from "@junkyard-index/inventory/vehicle-name";
import { Effect, Option, Schema } from "effect";

export type VinIdentity = {
  readonly key: string;
  readonly vin: string;
  readonly year: number;
};

export type VpicBatchResult = {
  readonly status: "complete" | "unavailable";
  readonly decodes: ReadonlyMap<string, typeof VinDecode.Type>;
};

const optionalText = Schema.optionalKey(Schema.NullOr(Schema.String));

const VpicRow = Schema.Struct({
  VIN: Schema.String,
  ErrorCode: Schema.String,
  Make: Schema.String,
  Model: Schema.String,
  ModelYear: Schema.String,
  Trim: optionalText,
  Series: optionalText,
  Series2: optionalText,
  DriveType: optionalText,
  ElectrificationLevel: optionalText,
  BodyClass: optionalText,
  DisplacementL: optionalText,
  EngineCylinders: optionalText,
  EngineConfiguration: optionalText,
  FuelTypePrimary: optionalText,
  Turbo: optionalText,
  TransmissionStyle: optionalText,
  TransmissionSpeeds: optionalText,
});

const VpicEnvelope = Schema.Struct({
  Results: Schema.Array(Schema.Json),
});

const ENDPOINT = "https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVINValuesBatch/";
const BATCH_SIZE = 50;
const MAX_ATTEMPTS = 3;

const cleanText = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim();

  if (!trimmed || /^(?:not applicable|n\/a|none|unknown)$/iu.test(trimmed)) return null;

  return trimmed;
};

const parseIntField = (value: string | null | undefined): number | null => {
  const cleaned = cleanText(value);

  if (!cleaned) return null;
  const parsed = Number.parseInt(cleaned, 10);

  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

const parseTurbo = (value: string | null | undefined): boolean | null => {
  const cleaned = cleanText(value);

  if (!cleaned) return null;

  if (/^(?:yes|true|1|turbo|turbocharged|twin[- ]?turbo)$/iu.test(cleaned)) return true;

  if (/^(?:no|false|0)$/iu.test(cleaned)) return false;

  return null;
};

export function vinIdentity(vin: string, year: number): VinIdentity | null {
  const key = PublishedVehicle.pattern(vin, year);

  if (key === null) return null;

  return { key, vin: vin.trim().toUpperCase(), year };
}

export function parseVpicResponse(
  body: Schema.Json,
  requests: readonly VinIdentity[],
): Map<string, typeof VinDecode.Type> {
  const decodes = new Map<string, typeof VinDecode.Type>();
  const envelope = Schema.decodeUnknownOption(VpicEnvelope)(body);

  if (Option.isNone(envelope)) return decodes;
  const validRows: (typeof VpicRow.Type)[] = [];

  for (const item of envelope.value.Results) {
    const parsed = Schema.decodeUnknownOption(VpicRow)(item);

    if (Option.isSome(parsed)) validRows.push(parsed.value);
  }

  for (const request of requests) {
    const matches = validRows.filter((row) => row.VIN.trim().toUpperCase() === request.vin);

    if (matches.length !== 1) continue;
    const row = matches[0];

    if (!row) continue;

    const codes = row.ErrorCode.split(",").map((code) => code.trim());

    // 1 is the check-digit warning. Every other nonzero code rejects identity.
    if (
      !codes.length ||
      codes.some((code) => code !== "0" && code !== "1") ||
      Number(row.ModelYear) !== request.year ||
      !row.Make.trim() ||
      !row.Model.trim()
    )
      continue;

    const make = normalizeCanonicalMake(row.Make);

    if (make === "Other") continue;

    decodes.set(request.key, {
      make,
      model: VehicleName.display(VehicleName.modelName(make, row.Model.trim())),
      year: request.year,
      trim: cleanText(row.Trim),
      series: cleanText(row.Series),
      series2: cleanText(row.Series2),
      driveType: cleanText(row.DriveType),
      electrificationLevel: cleanText(row.ElectrificationLevel),
      bodyClass: cleanText(row.BodyClass),
      displacementL: cleanText(row.DisplacementL),
      engineCylinders: parseIntField(row.EngineCylinders),
      engineConfiguration: cleanText(row.EngineConfiguration),
      fuelType: cleanText(row.FuelTypePrimary),
      turbo: parseTurbo(row.Turbo),
      transmissionStyle: cleanText(row.TransmissionStyle),
      transmissionSpeeds: parseIntField(row.TransmissionSpeeds),
    });
  }

  return decodes;
}

class VpicTransportError extends Schema.TaggedError<VpicTransportError>()("VpicTransportError", {
  message: Schema.String,
}) {}

const defaultSleep = (ms: number) =>
  Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

export type VpicTransport = (url: string, init: RequestInit) => Promise<Response>;

export function decodeVpicBatch(
  requests: readonly VinIdentity[],
  transport: VpicTransport = (url, init) => fetch(url, init),
  sleep: (ms: number) => Effect.Effect<void> = defaultSleep,
): Effect.Effect<VpicBatchResult> {
  return Effect.gen(function* () {
    const combined = new Map<string, typeof VinDecode.Type>();

    for (let start = 0; start < requests.length; start += BATCH_SIZE) {
      const chunk = requests.slice(start, start + BATCH_SIZE);
      let chunkResult: VpicBatchResult = { status: "unavailable", decodes: new Map() };

      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        yield* sleep(1000 * 2 ** attempt);

        const response = yield* Effect.tryPromise({
          try: (signal) =>
            transport(ENDPOINT, {
              method: "POST",
              headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                "User-Agent": "Junkyard Index VIN Spec Enrichment/1.0",
              },
              body: new URLSearchParams({
                format: "json",
                data: chunk.map((row) => `${row.vin},${row.year}`).join(";"),
              }),
              signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
            }),
          catch: () => new VpicTransportError({ message: "vPIC request failed" }),
        }).pipe(Effect.option);

        if (Option.isNone(response)) continue;
        const res = response.value;

        if (res.status === 429 || res.status >= 500) {
          const retryAfter = res.headers.get("Retry-After");

          const delay =
            retryAfter === null
              ? 0
              : /^\d+$/u.test(retryAfter)
                ? Number(retryAfter) * 1000
                : Date.parse(retryAfter) - Date.now();

          if (delay > 15_000) return { status: "unavailable", decodes: combined };

          if (delay > 0) yield* sleep(delay);
          continue;
        }

        if (!res.ok) return { status: "unavailable", decodes: combined };

        const json = yield* Effect.tryPromise({
          try: () => res.json(),
          catch: () => new VpicTransportError({ message: "vPIC returned invalid JSON" }),
        }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)), Effect.option);

        if (Option.isNone(json) || !Schema.is(VpicEnvelope)(json.value)) continue;

        chunkResult = {
          status: "complete",
          decodes: parseVpicResponse(json.value, chunk),
        };
        break;
      }

      for (const [key, value] of chunkResult.decodes) combined.set(key, value);

      if (chunkResult.status === "unavailable") return { status: "unavailable", decodes: combined };
    }

    return { status: "complete", decodes: combined };
  });
}
