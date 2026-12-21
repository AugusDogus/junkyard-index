import { Effect, Option, Schema } from "effect";
import { HttpServerResponse } from "effect/http";

const latitude = Schema.NumberFromString.check(Schema.isBetween({ minimum: -90, maximum: 90 }));
const longitude = Schema.NumberFromString.check(Schema.isBetween({ minimum: -180, maximum: 180 }));
const location = Schema.Struct({ latitude, longitude });
const edgeLocation = Schema.Struct({ cf: location });

const ZipResponse = Schema.Struct({
  places: Schema.NonEmptyArray(
    Schema.Struct({
      ...location.fields,
      "place name": Schema.optionalKey(Schema.String),
      "state abbreviation": Schema.optionalKey(Schema.String),
    }),
  ),
});

const privateHeaders = { "cache-control": "private, no-store" };

export const readEdgeLocation = Schema.decodeUnknownOption(edgeLocation);

export function applyAutomaticOrigin(
  params: URLSearchParams,
  origin: Option.Option<typeof edgeLocation.Type>,
) {
  if (!params.has("autoLocation")) return;
  const requested = params.get("autoLocation") === "1";
  params.delete("autoLocation");

  if (!requested || params.has("lat") || params.has("lng")) return;

  if (
    !params.has("radius") &&
    !["distance", "vehicles_distance"].includes(params.get("sort") ?? "")
  )
    return;

  if (Option.isNone(origin)) return;
  params.set("lat", String(origin.value.cf.latitude));
  params.set("lng", String(origin.value.cf.longitude));
}

type ZipRead = (url: URL, init: RequestInit) => Promise<Response>;

class ZipUnavailable extends Schema.TaggedError<ZipUnavailable>()("ZipUnavailable", {}) {}

export type ZipCoordinatesResult =
  | {
      readonly kind: "ok";
      readonly lat: number;
      readonly lng: number;
      readonly label: string;
    }
  | { readonly kind: "invalid" }
  | { readonly kind: "unavailable" };

export function resolveZipCoordinates(
  zip: string | null,
  read: ZipRead = fetch,
): Effect.Effect<ZipCoordinatesResult> {
  if (!zip || !/^\d{5}$/u.test(zip)) return Effect.succeed({ kind: "invalid" });

  return Effect.gen(function* () {
    const result = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await read(new URL("https://api.zippopotam.us/us/" + zip), {
          signal,
          redirect: "manual",
          headers: { accept: "application/json" },
        });

        if (response.status === 404) return { missing: true as const };

        if (!response.ok) throw new ZipUnavailable();
        const data: unknown = await response.json();

        return { missing: false as const, data };
      },
      catch: () => new ZipUnavailable(),
    }).pipe(Effect.timeout("5 seconds"));

    if (result.missing) return { kind: "invalid" as const };

    const {
      places: [place],
    } = yield* Schema.decodeUnknownEffect(ZipResponse)(result.data);

    return {
      kind: "ok" as const,
      lat: place.latitude,
      lng: place.longitude,
      label: [place["place name"], place["state abbreviation"]].filter(Boolean).join(", "),
    };
  }).pipe(Effect.catch(() => Effect.succeed({ kind: "unavailable" as const })));
}

export function lookupZip(zip: string | null, read: ZipRead = fetch) {
  return resolveZipCoordinates(zip, read).pipe(
    Effect.flatMap((result) => {
      if (result.kind === "invalid") {
        return HttpServerResponse.json(
          { message: "Enter a valid 5-digit US ZIP code." },
          { status: 400, headers: privateHeaders },
        );
      }

      if (result.kind === "unavailable") {
        return HttpServerResponse.json(
          { message: "Could not verify that ZIP code right now." },
          { status: 503, headers: privateHeaders },
        );
      }

      return HttpServerResponse.json(
        { lat: result.lat, lng: result.lng, label: result.label },
        { headers: privateHeaders },
      );
    }),
  );
}
