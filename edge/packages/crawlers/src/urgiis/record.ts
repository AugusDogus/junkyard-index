import { Schema } from "effect";
import { inventoryVin } from "../inventory-vin.ts";
import { urgiisOwnedUrl, type UrgiisTenant } from "./tenant.ts";

export const UrgiisControl = Schema.Struct({
  path: Schema.String.check(Schema.isMaxLength(500)),
  label: Schema.String.check(Schema.isMaxLength(200)),
  count: Schema.Natural,
});

export type UrgiisControl = typeof UrgiisControl.Type;

export const UrgiisRecord = Schema.Struct({
  years: Schema.Array(Schema.String),
  titles: Schema.Array(Schema.String),
  vins: Schema.Array(Schema.String),
  inquiries: Schema.Array(Schema.String),
  destinations: Schema.Array(Schema.String),
  stock: Schema.NullOr(Schema.String),
  image: Schema.NullOr(Schema.String),
  date: Schema.NullOr(Schema.String),
  purchaseDate: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export type UrgiisRecord = typeof UrgiisRecord.Type;

export type UrgiisModelPage = {
  make: UrgiisControl;
  model: UrgiisControl;
  records: readonly UrgiisRecord[];
};

type Model = Pick<UrgiisModelPage, "make" | "model">;

export type UrgiisContext =
  | ({ kind: "model" } & Model)
  | { kind: "arrivals"; modelsByPath: ReadonlyMap<string, Model>; makeLabels: readonly string[] };

const iisRouteLabel = (value: string) =>
  value
    .replace(/_/g, " ")
    .replace(/\+/g, ",")
    .replace(/\./g, "/")
    .replace(/~/g, "-")
    .replace(/and_/g, "&");

const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
const values = "12345678123457923456789";

/** North American VINs must carry a valid ISO 3779 check digit.
 * Pre-1981 serials still use the shared older-vehicle identity rule. */
function checkedVin(raw: string, year: string): string | null {
  const vin = inventoryVin(raw, year);

  if (vin === null || vin.length !== 17) return vin;

  if (/^([A-HJ-NPR-Z0-9])\1{16}$/.test(vin)) return null;
  let sum = 0;

  for (const [index, char] of [...vin].entries()) {
    const value = /^\d$/.test(char) ? Number(char) : Number(values[letters.indexOf(char)]);
    const weight = weights[index];

    if (!Number.isFinite(value) || weight === undefined) return null;
    sum += value * weight;
  }

  const remainder = sum % 11;

  return vin[8] === (remainder === 10 ? "X" : String(remainder)) ? vin : null;
}

interface IisNativeIdentity {
  make: string;
  model: string;
  leaf: string;
}

export interface IisAssessment {
  record: UrgiisRecord;
  nativeIdentity: IisNativeIdentity | null;
  nativeClaims: {
    years: string[];
    makeModels: string[];
    vins: string[];
    destinations: string[];
  };
  validVinClaims: string[];
  vin: string | null;
  year: number | null;
  destination: string | null;
  reasons: string[];
}

const one = (values: readonly string[]) => (new Set(values).size === 1 ? (values[0] ?? "") : "");

const usable = (value: string) =>
  /[A-Z0-9]/i.test(value) && !/^(?:other|unknown|n\/?a|none|null|undefined|[-?]+)$/i.test(value);

export function assessRecord(
  record: UrgiisRecord,
  context: UrgiisContext,
  tenant: UrgiisTenant,
): IisAssessment {
  const years = [...record.years],
    vins = [...record.vins];

  const makeModels: string[] = [];

  const rawYear = one(record.years),
    rawVin = one(record.vins),
    title = one(record.titles);

  const destinations = [...new Set(record.destinations)];
  const url = destinations.length === 1 ? urgiisOwnedUrl(destinations[0] ?? "", tenant) : null;
  const parts = url?.pathname.split("/") ?? [];
  const modelPath = parts.slice(0, 4).join("/");
  const known = context.kind === "model" ? context : context.modelsByPath.get(modelPath);

  const make =
    known?.make.label ??
    (parts[2]
      ? iisRouteLabel(parts[2])
      : context.kind === "arrivals"
        ? (context.makeLabels.find((label) => title.startsWith(label + " ") || title === label) ??
          "")
        : "");

  // Arrival labels supply the complete YMM independently. Delimit that label
  // once using its native parent, never fill a missing model from a route token.
  const arrivalLeaf = record.inquiries.includes(
    `${rawYear} ${make} ${title} - VIN ${rawVin}`.trim(),
  )
    ? title
    : title.startsWith(make + " ")
      ? title.slice(make.length).trim()
      : "";

  const leaf = known?.model.label ?? arrivalLeaf;
  const full = make + " " + leaf;

  const titleOk =
    title === full || (title === leaf && (leaf === make || leaf.startsWith(make + " ")));

  const model =
    titleOk && title.startsWith(make + " ")
      ? title.slice(make.length).trim()
      : titleOk && title === make && leaf === make
        ? leaf
        : "";

  const identity = usable(make) && usable(model) ? { make, model, leaf } : null;

  // Compare a supplied inquiry even when the labelled title is absent. This
  // normalizes the approved representation only; it never backfills a candidate.
  const inquiryModel =
    identity?.model ?? (leaf.startsWith(make + " ") ? leaf.slice(make.length).trim() : leaf);

  const inquiryIdentity =
    usable(make) && usable(inquiryModel) ? JSON.stringify([make, inquiryModel, leaf]) : null;

  // Raw unresolved labels remain in the record. Comparing an unknown boundary
  // as typed YMM would invent a contradiction from a missing delimiter.
  const comparableYmm = usable(make) && usable(leaf);

  if (comparableYmm)
    for (const claim of record.titles)
      makeModels.push(identity && claim === title ? JSON.stringify([make, model, leaf]) : claim);

  for (const inquiry of record.inquiries) {
    const claim = /^(\d{4})\s+(.*?)\s+-\s+VIN\s*(.*)$/.exec(inquiry);

    if (claim) {
      years.push(claim[1] ?? "");
      vins.push(claim[3] ?? "");

      if (comparableYmm)
        makeModels.push(
          claim[2] === full && inquiryIdentity !== null ? inquiryIdentity : (claim[2] ?? ""),
        );
    }

    for (const found of inquiry.matchAll(/\b[A-HJ-NPR-Z0-9]{17}\b/gi)) vins.push(found[0]);
  }

  const validVinClaims = [
    ...new Set(
      vins.flatMap((value) => {
        const embedded = [...value.matchAll(/\b[A-HJ-NPR-Z0-9]{17}\b/gi)].map((match) => match[0]);

        return [value, ...embedded].flatMap((claim) =>
          ["", ...years].flatMap((year) => {
            const vin = checkedVin(claim, year);

            return vin === null ? [] : [vin];
          }),
        );
      }),
    ),
  ].sort();

  const reasons: string[] = [];

  const year =
    /^\d{4}$/.test(rawYear) && Number(rawYear) >= 1886 && Number(rawYear) <= 2100
      ? Number(rawYear)
      : null;

  const vin = checkedVin(rawVin, rawYear);

  if (year === null) reasons.push("missing-or-invalid-native-year");

  if (vin === null) reasons.push("missing-or-invalid-native-vin");

  if (!titleOk || !identity || record.titles.some((value) => value !== title))
    reasons.push("native-parent-leaf-title-mismatch");

  if (record.inquiries.some((value) => value !== `${rawYear} ${full} - VIN ${rawVin}`.trim()))
    reasons.push("native-inquiry-identity-mismatch");
  const expectedPath = context.kind === "model" ? context.model.path.replace(/\/$/, "") : modelPath;

  if (
    !url ||
    url.search ||
    parts.length !== 6 ||
    parts[1] !== tenant.pathStyle ||
    !parts[4] ||
    parts[4] !== record.stock ||
    parts[5] !== rawYear ||
    parts.slice(0, 4).join("/") !== expectedPath
  )
    reasons.push("native-donor-destination-missing-conflicting-or-unowned");

  if ([years, vins, makeModels].some((claims) => new Set(claims.filter(Boolean)).size > 1))
    reasons.push("conflicting-native-required-claims");

  return {
    record,
    nativeIdentity: identity,
    nativeClaims: { years, vins, makeModels, destinations },
    validVinClaims,
    vin,
    year,
    destination: url && destinations.length === 1 ? url.href : null,
    reasons: [...new Set(reasons)],
  };
}
