import { PublishedVehicle, VinDecode } from "@junkyard-index/inventory/published-vehicle";
import { Effect, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { conflict } from "./source-policy.ts";

const Header = Schema.Struct({
  source: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/u)),
  indexVersion: Schema.Natural,
});

const Observation = Schema.Struct({
  vin: Schema.NonEmptyString,
  year: Schema.Int,
  pattern: Schema.NonEmptyString,
  updatedAt: Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
  data: VinDecode,
});

export type VinTaxonomyCapture = Effect.Success<ReturnType<typeof parseVinTaxonomyCapture>>;

export const parseVinTaxonomyCapture = Effect.fnUntraced(function* (text: string) {
  const [head, ...lines] = text.trimEnd().split("\n");

  if (!head)
    return yield* conflict("Missing the source and index version in the VIN taxonomy capture.");

  const header = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Header))(head);
  const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Observation));

  const byPattern = new Map<
    string,
    { pattern: string; updated_at: number; data: typeof VinDecode.Type }
  >();

  const targets = new Map<string, { vin: string; year: number; pattern: string }>();

  for (const line of lines) {
    const row = yield* decode(line);
    const { vin, year, pattern, data, updatedAt } = row;
    const entry = { pattern, data, updated_at: updatedAt };
    const prior = byPattern.get(pattern);

    if (
      pattern !== PublishedVehicle.pattern(vin, year) ||
      data.year !== year ||
      data.make.trim() === "" ||
      data.model.trim() === "" ||
      targets.has(vin) ||
      (prior && !isDeepStrictEqual(prior, entry))
    )
      return yield* conflict(
        "VIN taxonomy capture has inconsistent cache keys, years, or repeated observations.",
      );

    byPattern.set(pattern, entry);
    targets.set(vin, { vin, year, pattern });
  }

  return { ...header, cache: [...byPattern.values()], targets: [...targets.values()] };
});
