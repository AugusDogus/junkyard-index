import { Schema } from "effect";
import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { normalizeCanonicalColor } from "../inventory-color.ts";
import { inventoryHtmlAttribute, stripInventoryRawText } from "../inventory-html.ts";
import { PULLNSAVE_ORIGIN, type PullNSaveYard } from "./yard.ts";

export const PULLNSAVE_PAGE_SIZE = 100;
export const PULLNSAVE_CHUNK_PAGES = 10;
export const PULLNSAVE_MAX_PAGES = 1_000;

const optionalText = Schema.optionalKey(Schema.NullOr(Schema.String));
const optionalNumber = Schema.optionalKey(Schema.NullOr(Schema.Finite));

const Record = Schema.Struct({
  astStoreNumber: Schema.Int.check(Schema.isGreaterThan(0)),
  stockId: Schema.String,
  rcvdDtTm: optionalText,
  vin: optionalText,
  year: optionalNumber,
  make: optionalText,
  model: optionalText,
  color: optionalText,
  transmissionDesc: optionalText,
  engineDesc: optionalText,
  yardRow: optionalNumber,
});

export const readPullNSavePage = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Record).check(Schema.isMaxLength(PULLNSAVE_PAGE_SIZE))),
);

export function readPullNSaveSelector(html: string) {
  if (/\/\.well-known\/(?:sg)?captcha\//.test(html))
    throw new Error("Pull-N-Save selector returned a SiteGround challenge.");
  const clean = stripInventoryRawText(html);

  const selectors = [...clean.matchAll(/<select\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)].filter(
    (match) => inventoryHtmlAttribute(match[1] ?? "", "id") === "pns_yard",
  );

  const selector = selectors[0];

  if (!selector || selectors.length !== 1)
    throw new Error("Expected one Pull-N-Save public yard selector.");
  const remainder = clean.slice(selector.index + selector[0].length);
  const end = remainder.search(/<\/select\s*>/i);
  const body = remainder.slice(0, end);

  if (end < 0 || /<select\b/i.test(body))
    throw new Error("Incomplete Pull-N-Save public yard selector.");
  const options = [...body.matchAll(/<option\b((?:[^>"']|"[^"]*"|'[^']*')*)>[^<]*<\/option\s*>/gi)];

  if (options.length * 2 !== [...body.matchAll(/<\/?option\b/gi)].length)
    throw new Error("Incomplete Pull-N-Save public yard options.");

  const ids = options.map((option) => {
    const value = inventoryHtmlAttribute(option[1] ?? "", "value");

    if (value === null || !/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value)))
      throw new Error("Invalid Pull-N-Save public yard ID.");

    return Number(value);
  });

  if (!ids.some((id) => id > 0) || new Set(ids).size !== ids.length)
    throw new Error("Pull-N-Save public yard list is empty or has duplicate IDs.");
  const payload = /var\s+pns_inventory_sf_ajax\s*=\s*(\{[^;]+\})/.exec(html)?.[1];

  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ nonce: Schema.NonEmptyString })))(
    payload,
  );

  return ids.filter((id) => id > 0).sort((a, b) => a - b);
}

const text = (raw: string | null | undefined) => raw?.trim() || null;

function receivedDate(value: string | null | undefined) {
  const raw = text(value);

  if (!raw) return null;
  // The legacy production worker parses zone-less provider timestamps in UTC.
  const utc = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?$/.test(raw) ? raw + "Z" : raw;
  const parsed = new Date(utc);

  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export function pullNSaveVehicle(row: typeof Record.Type, location: PullNSaveYard) {
  const { yard, region } = location;
  const vin = text(row.vin)?.toUpperCase();
  const year = row.year;
  const model = text(row.model);

  if (!vin || year == null || !Number.isInteger(year) || year <= 0 || !model) return null;
  const stockNumber = text(row.stockId);

  return {
    source: yard.source,
    vin,
    year,
    make: normalizeCanonicalMake(row.make ?? ""),
    model,
    color: normalizeCanonicalColor(row.color ?? null),
    stockNumber,
    imageUrl: stockNumber
      ? PULLNSAVE_ORIGIN +
        "/v1/Vehicles/Images/StockId/" +
        encodeURIComponent(stockNumber) +
        "/OrderId/1"
      : null,
    availableDate: receivedDate(row.rcvdDtTm),
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: region,
    stateAbbr: yard.state,
    lat: yard.lat,
    lng: yard.lng,
    section: null,
    row: row.yardRow == null ? null : String(row.yardRow),
    space: null,
    detailsUrl: null,
    partsUrl: null,
    pricesUrl: null,
    engine: text(row.engineDesc),
    trim: null,
    transmission: text(row.transmissionDesc),
  };
}
