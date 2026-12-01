import { Schema } from "effect";
import {
  normalizeCanonicalMake,
  matchCanonicalMakePrefix,
} from "@junkyard-index/inventory/canonical-make";
import { Region } from "@junkyard-index/inventory/region";
import { VehicleEngine } from "@junkyard-index/inventory/vehicle-engine";
import { normalizeCanonicalColor } from "../inventory-color.ts";
import { inventoryVin } from "../inventory-vin.ts";
import { freshAddition } from "./selection.ts";
import { AUTORECYCLER_LOOKUP_PREFIX } from "./yards.ts";
import { retiredMirror } from "./mirrors.ts";

const id = Schema.String.check(Schema.isPattern(/^\d+x\d+$/));

const noError = {
  error: Schema.optionalKey(Schema.Never),
  errors: Schema.optionalKey(Schema.Never),
};

const fields = Schema.Record(Schema.String, Schema.Unknown);
const hit = Schema.Struct({ _id: id, _source: Schema.optionalKey(fields) });

const page = Schema.Struct({
  ...noError,
  responses: Schema.Tuple([
    Schema.Struct({
      ...noError,
      hits: Schema.Struct({ hits: Schema.Array(hit).check(Schema.isMaxLength(400)) }),
    }),
  ]),
});

const lookup = Schema.Struct({
  ...noError,
  docs: Schema.Array(
    Schema.Struct({
      ...noError,
      _id: Schema.String,
      found: Schema.Boolean,
      _type: Schema.optionalKey(Schema.Literal("custom.organization")),
      _source: Schema.optionalKey(fields),
    }),
  ),
});

export const decodeLegacyPage = Schema.decodeUnknownSync(page);
export const decodeLegacyOwners = Schema.decodeUnknownSync(lookup);
const isString = Schema.is(Schema.String);
const isNumber = Schema.is(Schema.Finite);
const isRecord = Schema.is(fields);
const reference = /^(?:\d+__LOOKUP__)?(\d+x\d+)$/;

type Hit = typeof hit.Type;

type Fields = typeof fields.Type;

function text(record: Fields, key: string) {
  const value = record[key];

  return isString(value) ? value.trim() : "";
}

function number(record: Fields, key: string) {
  const value = record[key];

  return isNumber(value) ? value : null;
}

function bare(value: string) {
  return reference.exec(value)?.[1];
}

export function legacyWindow(reply: typeof page.Type, before: string | null) {
  const hits = reply.responses[0].hits.hits;
  let bound = before;

  for (const row of hits) {
    if (bound !== null && row._id >= bound)
      throw new Error("Legacy AutoRecycler record IDs did not decrease below their checkpoint");
    bound = row._id;
  }

  return { hits, next: hits.length ? bound : null };
}

function identity(src: Fields) {
  const name = text(src, "name_text");
  const match = /^(\d{4})\s+(.+)$/.exec(name);
  const year = Number(match?.[1]) || number(src, "vehicle_year_number") || 0;
  const description = (match?.[2] ?? name).trim();
  const prefix = matchCanonicalMakePrefix(description);
  const split = description.indexOf(" ");

  const make =
    prefix?.make ?? normalizeCanonicalMake(split < 0 ? description : description.slice(0, split));

  const model = prefix
    ? description.slice(prefix.end).trim()
    : split < 0
      ? ""
      : description.slice(split + 1).trim();

  return { year, make, model, vin: inventoryVin(text(src, "vin_text"), String(year)) };
}

export function legacyAdditions(dates: Map<string, number>, hits: readonly Hit[], asOf: number) {
  for (const { _source: src } of hits) {
    if (!src) continue;
    const org = bare(text(src, "organization_custom_organization"));
    const date = number(src, "added_date_date");

    if (org && date !== null && freshAddition(date, asOf) && identity(src).vin)
      dates.set(org, Math.max(dates.get(org) ?? -Infinity, date));
  }
}

function geo(src: Fields, org: string) {
  const address = src.address1_geographic_address;

  if (!isRecord(address)) return null;
  const place = address.components;
  const city = (isRecord(place) && text(place, "city")) || text(src, "address_city_text");
  const abbr = isRecord(place) ? text(place, "state code") : "";
  const region = Region.fromAbbr(abbr);

  const lat = number(address, "lat"),
    lng = number(address, "lng");

  if (
    !region ||
    !city ||
    city.toLowerCase() === "unknown" ||
    lat === null ||
    lng === null ||
    Math.abs(lat) > 90 ||
    Math.abs(lng) > 180
  )
    return null;

  return {
    locationCode: AUTORECYCLER_LOOKUP_PREFIX + org,
    locationName: text(src, "name_text") || "AutoRecycler",
    locationCity: city,
    state: region.name,
    stateAbbr: region.abbr,
    lat,
    lng,
  };
}

type Geo = NonNullable<ReturnType<typeof geo>>;

type Owner = { kind: "independent"; geo: Geo } | { kind: "direct" | "unresolved" };

export function legacyOwners(request: readonly string[], reply: typeof lookup.Type) {
  const expected = new Set(request);
  const result = new Map<string, Owner>();

  for (const doc of reply.docs) {
    const org = bare(doc._id.trim());
    const src = doc._source;

    if (
      !org ||
      !expected.has(org) ||
      result.has(org) ||
      (doc.found
        ? !src ||
          doc._type !== "custom.organization" ||
          (src._id !== undefined && bare(text(src, "_id")) !== org) ||
          (src._type !== undefined && src._type !== "custom.organization")
        : src !== undefined)
    )
      throw new Error("Unexpected AutoRecycler organization document");
    const parent = src ? text(src, "parent_organization_custom_organization") : "";

    if (parent && !bare(parent))
      throw new Error("Invalid AutoRecycler parent organization reference");
    const resolved = src ? geo(src, org) : null;
    result.set(
      org,
      retiredMirror(org) || retiredMirror(parent)
        ? { kind: "direct" }
        : resolved
          ? { kind: "independent", geo: resolved }
          : { kind: "unresolved" },
    );
  }

  if (result.size !== expected.size) throw new Error("Missing AutoRecycler organization document");

  return result;
}

export type LegacyOwner = Owner;

export function assessLegacyHit(
  row: Hit,
  owners: ReadonlyMap<string, Owner>,
  eligible: ReadonlySet<string>,
) {
  const src = row._source;

  if (!src) return { kind: "rejected", vin: null } as const;
  const key = text(src, "organization_custom_organization");
  const org = bare(key);
  const inventory = text(src, "inventory_id_text");
  const missingVin = src.vin_text == null || (isString(src.vin_text) && !src.vin_text.trim());

  if ((org && missingVin && bare(inventory)) || (key && !eligible.has(key)))
    return { kind: "excluded" } as const;
  const { year, make, model, vin } = identity(src);

  if (!org || !vin) return { kind: "rejected", vin: null } as const;
  const owner = owners.get(org);

  if (!owner) throw new Error("AutoRecycler row has no ownership decision: " + org);

  if (owner.kind === "direct") return { kind: "excluded" } as const;

  if (owner.kind === "unresolved") return { kind: "protected", vin } as const;

  if (
    owner.kind !== "independent" ||
    owner.geo.locationCode !== key ||
    !year ||
    !model ||
    !inventory
  )
    return { kind: "rejected", vin } as const;
  const image = src.preview_image_image;
  const date = number(src, "added_date_date");

  return {
    kind: "accepted",
    vehicle: {
      vin,
      source: "autorecycler" as const,
      year,
      make,
      model,
      ...owner.geo,
      color: normalizeCanonicalColor(text(src, "exterior_color_text")),
      stockNumber: text(src, "stock_number_text") || null,
      imageUrl:
        isString(image) && image ? (image.startsWith("//") ? "https:" + image : image) : null,
      availableDate:
        date !== null && Number.isFinite(new Date(date).getTime())
          ? new Date(date).toISOString()
          : null,
      section: null,
      row: text(src, "row_text") || null,
      space: null,
      partsUrl: null,
      pricesUrl: null,
      engine: VehicleEngine.normalize(text(src, "engine_size_text")),
      trim: null,
      transmission: null,
      detailsUrl: "https://app.autorecycler.io/details/" + inventory,
    },
  } as const;
}

export function legacyDateEvidence(
  dates: Map<string, boolean>,
  hit: Hit,
  owners: ReadonlyMap<string, Owner>,
) {
  const src = hit._source;

  if (!src) return;
  const code = text(src, "organization_custom_organization");

  if (!code || !bare(code) || owners.get(bare(code) ?? "")?.kind === "direct") return;

  if (!text(src, "vin_text") && bare(text(src, "inventory_id_text"))) return;
  const date = number(src, "added_date_date");
  dates.set(
    code,
    dates.get(code) === true || (date !== null && Number.isFinite(new Date(date).getTime())),
  );
}
