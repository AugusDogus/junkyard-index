import { Schema } from "effect";
import { inventoryVin } from "../inventory-vin.ts";
import { visibleText } from "../inventory-html.ts";
import { caltonOwnedUrl } from "./html.ts";

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const CaltonControl = Schema.Struct({
  path: Schema.NonEmptyString.check(Schema.isMaxLength(500)),
  literal: Schema.NonEmptyString.check(Schema.isMaxLength(1000)),
  label: Schema.NonEmptyString.check(Schema.isMaxLength(200)),
  count,
});

export type CaltonControl = typeof CaltonControl.Type;

export const CaltonContext = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("model"),
    sourceUrl: Schema.String,
    make: CaltonControl,
    model: CaltonControl,
  }),
  Schema.Struct({ kind: Schema.Literal("arrivals"), sourceUrl: Schema.String }),
]);

export type CaltonContext = typeof CaltonContext.Type;

export const CaltonRecord = Schema.Struct({
  sourceUrl: Schema.String,
  context: CaltonContext,
  ordinal: count,
  cardId: Schema.NullOr(Schema.String),
  years: Schema.Array(Schema.String),
  titles: Schema.Array(Schema.String),
  vins: Schema.Array(Schema.String),
  fields: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String })),
  destinations: Schema.Array(Schema.Struct({ literal: Schema.NullOr(Schema.String) })),
  images: Schema.Array(Schema.NullOr(Schema.String)),
});

export type CaltonRecord = typeof CaltonRecord.Type;

export interface CaltonCandidate {
  vin: string;
  year: number;
  make: string;
  model: string;
  detailsUrl: string;
  stockNumber: string | null;
  imageUrl: string | null;
  availableDate: string | null;
}

type CaltonEvidence = {
  validVinClaims: string[];
  reasons: string[];
};

type CaltonAssessment = CaltonEvidence &
  (
    | { status: "required-pass"; candidate: CaltonCandidate }
    | {
        status: "required-reject" | "identity-conflict" | "boundary-unknown";
        candidate: null;
      }
  );

const distinct = (values: readonly string[]) => [...new Set(values.map((value) => value.trim()))];

const one = (values: readonly string[]) => {
  const unique = distinct(values);

  return unique.length === 1 ? (unique[0] ?? "") : "";
};

const usable = (value: string) =>
  /[a-z0-9]/i.test(value) && !/^(?:unknown|other|n\/?a|none|null|undefined|[-?]+)$/i.test(value);

const optional = (values: readonly string[]) => one(values.filter(usable)) || null;

// Native menus and donor links use two different ampersand slug encoders.
// These observed aliases retain both published literal destinations.
const donorParentAliases = new Map([
  ["/parts/CHRYSLER/TOWN_-and_COUNTRY", "/parts/CHRYSLER/TOWN_and__COUNTRY"],
  ["/parts/LINCOLN/LINCOLN_-and_TOWN_CAR", "/parts/LINCOLN/LINCOLN_and__TOWN_CAR"],
]);

/** Donor destination parents that bind to a published model path. */
const caltonDonorParents = (modelPath: string) => {
  const alias = donorParentAliases.get(modelPath);

  return alias ? [modelPath, alias] : [modelPath];
};

function stockSegment(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export function assessCaltonRecord(
  record: CaltonRecord,
  nativeMakes: readonly string[],
  latestModelYear: number,
): CaltonAssessment {
  const yearRaw = one(record.years),
    title = one(record.titles),
    vinRaw = one(record.vins);

  const fields = (label: string) =>
    record.fields.flatMap((field) => (field.label === label ? [field.value] : []));

  const reasons: string[] = [];

  const conflict = [record.years, record.titles, record.vins].some(
    (claims) => distinct(claims.filter(Boolean).map((claim) => claim.toUpperCase())).length > 1,
  );

  if (conflict) reasons.push("conflicting-native-required-claims");

  const year =
    /^\d{4}$/.test(yearRaw) && Number(yearRaw) >= 1886 && Number(yearRaw) <= latestModelYear
      ? Number(yearRaw)
      : null;

  const vin = inventoryVin(vinRaw, yearRaw);

  const make =
    record.context.kind === "model"
      ? record.context.make.label
      : (nativeMakes.find((make) => title.startsWith(make + " ")) ?? "");

  const model = title.startsWith(make + " ") ? title.slice(make.length + 1).trim() : "";

  if (year === null) reasons.push("missing-or-invalid-native-year");

  if (vin === null) reasons.push("missing-or-invalid-native-vin");

  if (!usable(make) || !usable(model)) reasons.push("missing-or-unresolved-native-make-model");

  if (
    record.context.kind === "model" &&
    usable(title) &&
    title !== `${make} ${record.context.model.label}` &&
    !(record.context.model.label.startsWith(make + " ") && title === record.context.model.label)
  )
    reasons.push("native-title-and-published-model-conflict");

  const urls = record.destinations.map(({ literal }) =>
    literal === null ? null : caltonOwnedUrl(visibleText(literal), record.sourceUrl),
  );

  const destinations = distinct(urls.flatMap((url) => (url ? [url.href] : [])));
  const destination = urls[0];
  const parts = destination?.pathname.split("/") ?? [];

  const boundary =
    !urls.length ||
    urls.some((url) => !url || !/^\/parts\/[^/]+\/[^/]+\/[^/]+\/\d{4}$/.test(url.pathname));

  if (boundary) reasons.push("missing-or-foreign-native-donor-destination");

  if (destinations.length > 1) reasons.push("conflicting-native-donor-destinations");
  const donorParent = parts.slice(0, 4).join("/");

  if (
    destination &&
    record.context.kind === "model" &&
    !caltonDonorParents(record.context.model.path).includes(donorParent)
  )
    reasons.push("native-donor-destination-parent-conflict");

  if (destination && yearRaw && parts[5] !== yearRaw)
    reasons.push("native-year-and-destination-conflict");
  const stock = optional(fields("stock"));

  if (
    destination &&
    [stock, record.cardId].some(
      (value) => value && usable(value) && value !== stockSegment(parts[4] ?? ""),
    )
  )
    reasons.push("native-stock-and-destination-conflict");

  const validVinClaims = [
    ...new Set(
      record.vins.flatMap((claim) =>
        ["", ...record.years].flatMap((year) => {
          const value = inventoryVin(claim, year);

          return value === null ? [] : [value];
        }),
      ),
    ),
  ];

  const evidence = { validVinClaims, reasons };

  if (boundary) return { ...evidence, status: "boundary-unknown", candidate: null };

  if (conflict || reasons.some((reason) => reason.includes("conflict")))
    return { ...evidence, status: "identity-conflict", candidate: null };

  if (reasons.length || vin === null || year === null || !destination)
    return { ...evidence, status: "required-reject", candidate: null };
  const date = optional(fields("enter date"));

  const availableDate =
    date &&
    /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    Number.isFinite(Date.parse(date)) &&
    new Date(date).toISOString().slice(0, 10) === date
      ? date
      : null;

  const imageUrl = optional(
    record.images.flatMap((raw) => {
      const url = raw === null ? null : URL.parse(raw);

      return url &&
        url.origin === "https://da8h1v3w8q6n5.cloudfront.net" &&
        !url.username &&
        !url.password &&
        url.pathname.startsWith("/mm28/images/") &&
        !url.search &&
        !url.hash &&
        /\.(?:jpe?g|png|webp)$/i.test(url.pathname)
        ? [url.href]
        : [];
    }),
  );

  return {
    ...evidence,
    status: "required-pass",
    candidate: {
      vin,
      year,
      make,
      model,
      detailsUrl: destination.href,
      stockNumber: stock,
      imageUrl,
      availableDate,
    },
  };
}
