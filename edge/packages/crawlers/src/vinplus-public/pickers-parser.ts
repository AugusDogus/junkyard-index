import { createHash } from "node:crypto";
import { Schema } from "effect";
import { inventoryHtmlAttribute, stripInventoryRawText } from "../inventory-html.ts";
import type { VinplusPair } from "../vinplus/protocol.ts";
import { PICKERS_DEFAULT_SITE, PICKERS_OPERATOR_ID, type PickersSite } from "./pickers-yards.ts";

const PICKERS_MAX_MAKES = 64;
const literal = Schema.NonEmptyString.check(Schema.isMaxLength(200));
const pairSchema = Schema.Struct({ make: literal, model: literal });
const pairKey = (pair: VinplusPair) => JSON.stringify([pair.make, pair.model]);

const boundedOptional = (value: string | undefined) =>
  value !== undefined && value.length <= 2048 ? value : null;

const nativeText = Schema.String.check(Schema.isMaxLength(200));
const optional = Schema.NullOr(Schema.String.check(Schema.isMaxLength(2048)));

const nativeRow = Schema.Struct({
  stock: Schema.String.check(Schema.isPattern(/^STK\d{6}$/)),
  provenanceHash: Schema.String,
  year: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1886, maximum: 2100 }))),
  make: nativeText,
  model: nativeText,
  color: optional,
  reference: optional,
  row: optional,
  date: optional,
  image: optional,
});

export type PickersNativeRow = typeof nativeRow.Type;

function text(raw: string): string {
  const entities = new Map([
    ["amp", "&"],
    ["nbsp", " "],
    ["quot", '"'],
    ["apos", "'"],
    ["lt", "<"],
    ["gt", ">"],
    ["copy", "©"],
  ]);

  return raw
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity: string, key: string) => {
      if (!key.startsWith("#")) {
        const result = entities.get(key.toLowerCase());

        if (result === undefined) throw new Error("Unsupported inventory entity " + entity);

        return result;
      }

      const hex = /^#x/i.test(key);
      const point = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);

      if (point <= 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff))
        throw new Error("Invalid inventory character reference");

      return String.fromCodePoint(point);
    })
    .replace(/\s+/g, " ")
    .trim();
}

function document(raw: string, site: PickersSite): string {
  if (Buffer.byteLength(raw) > 4 * 1024 * 1024 || !/<\/html>\s*$/i.test(raw))
    throw new Error("Pickers native HTML is oversized or incomplete");
  const html = stripInventoryRawText(raw);
  const body = text(html);

  if (
    !body.includes(site.yard.address) ||
    !body.includes(`${site.yard.city}, ${site.yard.state} ${site.yard.postalCode}`) ||
    !body.replace(/\D/g, "").includes(site.yard.phone.replace(/\D/g, ""))
  )
    throw new Error("Pickers native address or phone changed for " + site.code);

  return html;
}

export function parsePickersOwner(raw: string, site: PickersSite = PICKERS_DEFAULT_SITE): string {
  const html = document(raw, site);
  const body = text(html);

  if (!body.includes("Self-Service Auto Parts") || !body.includes(site.activeStatement))
    throw new Error("Pickers active self-service inventory statement changed");

  return JSON.stringify({
    address: site.yard.address,
    phone: site.yard.phone,
    active: true,
  });
}

export function parsePickersInventory(raw: string, site: PickersSite = PICKERS_DEFAULT_SITE) {
  const html = document(raw, site);

  const forms = [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form\s*>/gi)].filter(
    (match) => inventoryHtmlAttribute(match[1] ?? "", "id") === "searchinventory",
  );

  const form = forms[0];

  if (
    forms.length !== 1 ||
    !form ||
    inventoryHtmlAttribute(form[1] ?? "", "action") !== "/Home/Inventory" ||
    inventoryHtmlAttribute(form[1] ?? "", "method")?.toLowerCase() !== "post"
  )
    throw new Error("Pickers published native inventory form changed");
  const selects = [...(form[2] ?? "").matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select\s*>/gi)];

  const makes = selects.filter(
    (match) => inventoryHtmlAttribute(match[1] ?? "", "name") === "VehicleMake",
  );

  const models = selects.filter(
    (match) => inventoryHtmlAttribute(match[1] ?? "", "name") === "VehicleModel",
  );

  if (
    makes.length !== 1 ||
    models.length !== 1 ||
    selects.some((match) => inventoryHtmlAttribute(match[1] ?? "", "required") !== null)
  )
    throw new Error("Pickers native selectors are missing, ambiguous or required");

  const options = (select: string) =>
    [...select.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option\s*>/gi)].map((match) => ({
      value: text(inventoryHtmlAttribute(match[1] ?? "", "value") ?? ""),
      label: text(match[2] ?? ""),
    }));

  const makeOptions = options(makes[0]?.[2] ?? "");
  const modelOptions = options(models[0]?.[2] ?? "");

  if (
    !makeOptions.some((option) => option.value === "" && option.label === "Select Make") ||
    !modelOptions.some((option) => option.value === "" && option.label === "Select Model")
  )
    throw new Error("Pickers published empty native selector choices changed");

  const directory = Schema.decodeUnknownSync(
    Schema.Array(literal).check(Schema.isBetweenLength(1, PICKERS_MAX_MAKES)),
  )(makeOptions.flatMap(({ value }) => (value ? [value] : [])));

  if (new Set(directory).size !== directory.length)
    throw new Error("Pickers native make directory contains duplicates");
  const anchors = [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)];

  if (
    !anchors.some((match) => inventoryHtmlAttribute(match[1] ?? "", "href") === site.appUrl) ||
    !anchors.some((match) => inventoryHtmlAttribute(match[1] ?? "", "href") === "/Home/PartPrices")
  )
    throw new Error("Pickers native public app or prices destination changed");

  if (
    anchors.some((match) => {
      const attributes = match[1] ?? "";
      const url = URL.parse(inventoryHtmlAttribute(attributes, "href") ?? "", site.origin);

      return (
        /^(?:next|last)$/i.test(text(match[2] ?? "")) ||
        /(?:^|\s)(?:next|last)(?:\s|$)/i.test(inventoryHtmlAttribute(attributes, "rel") ?? "") ||
        (url?.origin === site.origin &&
          ((url.pathname === "/Home/Inventory" && Boolean(url.search)) ||
            url.pathname.startsWith("/Home/Inventory/")))
      );
    })
  )
    throw new Error("Pickers native inventory now requires unsupported pagination");
  const tables = [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table\s*>/gi)];

  if (
    tables.length !== [...html.matchAll(/<table\b/gi)].length ||
    tables.length !== [...html.matchAll(/<\/table\b/gi)].length
  )
    throw new Error("Pickers native tables are incomplete or nested");
  const headers = site.headers;

  const inventory = tables.filter(
    (match) =>
      JSON.stringify(
        [
          ...(match[1] ?? "")
            .replace("<th>REF</>", "<th>REF</th>")
            .matchAll(/<th\b[^>]*>([\s\S]*?)<\/th\s*>/gi),
        ].map((cell) => text(cell[1] ?? "")),
      ) === JSON.stringify(headers),
  );

  if (inventory.length !== 1)
    throw new Error("Pickers complete eight-column inventory table is missing or ambiguous");
  const originalTable = inventory[0]?.[1] ?? "";
  let table = originalTable;

  if (site.code === "pickers-longview") {
    // Longview publishes one thead, direct donor rows and the literal REF</> typo.
    // Accept that captured spelling without repairing other malformed row markup.
    const head = /^\s*<thead\b[^>]*>([\s\S]*?)<\/thead\s*>([\s\S]*)$/i.exec(table);

    if (!head || [...table.matchAll(/<\/?thead\b/gi)].length !== 2)
      throw new Error("Pickers Longview requires one complete leading header");
    table = ((head[1] ?? "") + (head[2] ?? "")).replace("<th>REF</>", "<th>REF</th>");
  }

  if (/<\/?(?:thead|tbody)\b/i.test(table))
    throw new Error("Pickers direct-row inventory grammar changed");
  const tableRows = [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)];
  const header = tableRows[0]?.[1] ?? "";

  if (
    [...header.matchAll(/<th\b[^>]*>[\s\S]*?<\/th\s*>/gi)].length !== 8 ||
    header.replace(/<th\b[^>]*>[\s\S]*?<\/th\s*>/gi, "").trim()
  )
    throw new Error("Pickers native header is not one complete eight-cell row");

  if (
    tableRows.length * 2 !== [...table.matchAll(/<\/?tr\b/gi)].length ||
    table.replace(/<tr\b[^>]*>[\s\S]*?<\/tr\s*>/gi, "").trim()
  )
    throw new Error("Pickers native rows are incomplete or contain out-of-row content");

  const rows = tableRows.slice(1).map((match) => {
    const row = match[1] ?? "";

    const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td\s*>/gi)].map(
      (cell) => cell[1] ?? "",
    );

    if (
      cells.length !== 8 ||
      [...row.matchAll(/<\/?td\b/gi)].length !== 16 ||
      row.replace(/<td\b[^>]*>[\s\S]*?<\/td\s*>/gi, "").trim()
    )
      throw new Error("Pickers native row does not contain eight complete cells");
    const values = cells.map(text);

    const references = [...(cells[7] ?? "").matchAll(/<(?:a|img)\b([^>]*)>/gi)].flatMap((tag) => {
      const attributes = tag[1] ?? "";

      const value =
        inventoryHtmlAttribute(attributes, "href") ?? inventoryHtmlAttribute(attributes, "src");

      if (!value) return [];
      const url = URL.parse(value, site.origin + "/Home/Inventory");

      if (!url) return [];

      const stock = new RegExp("^/" + site.photoDirectory + "/(STK\\d{6})\\.jpg$").exec(
        url.pathname,
      )?.[1];

      return url.origin === site.origin && !url.username && !url.password && stock
        ? [{ stock, url: url.href }]
        : [];
    });

    const stock = references[0]?.stock;

    if (!stock || references.some((reference) => reference.stock !== stock))
      throw new Error(
        "Pickers native stock reference is missing or conflicts within its source row",
      );

    return {
      stock,
      provenanceHash: createHash("sha256").update(match[0]).digest("hex"),
      year: /^\d{4}$/.test(values[0] ?? "") ? Number(values[0]) : null,
      make: values[1] ?? "",
      model: values[2] ?? "",
      color: boundedOptional(values[site.code === "pickers-longview" ? 4 : 3]),
      reference: boundedOptional(values[site.code === "pickers-longview" ? 3 : 4]),
      row: boundedOptional(values[5]),
      date: boundedOptional(values[6]),
      image: boundedOptional(references[0]?.url),
    };
  });

  return { makes: directory, rows: rows.map((row) => Schema.decodeUnknownSync(nativeRow)(row)) };
}

export function pickersPairs(rows: readonly PickersNativeRow[]): VinplusPair[] {
  const pairs = new Map<string, VinplusPair>();

  for (const row of rows)
    if (row.make && row.model) {
      const pair = Schema.decodeUnknownSync(pairSchema)({
        make: row.make,
        model: row.model,
      });

      pairs.set(pairKey(pair), pair);
    }

  return [...pairs.values()].sort((left, right) =>
    pairKey(left) < pairKey(right) ? -1 : pairKey(left) > pairKey(right) ? 1 : 0,
  );
}

/** Only the public app's published canonical yard-info bootstrap is required. */
export function parsePickersApp(raw: string, site: PickersSite = PICKERS_DEFAULT_SITE): string {
  if (
    !/<\/html>\s*$/i.test(raw) ||
    !raw.includes(
      "var CLOUD_RUN_URL = 'https://inventory-search-api-581547763015.us-central1.run.app'",
    ) ||
    !raw.includes("fetch(CLOUD_RUN_URL + '/api/yard-info/' + yardSlug.replace(/-/g, '_'))")
  )
    throw new Error("Pickers public app canonical yard-info contract changed");

  return JSON.stringify({
    app: site.appUrl,
    route: "/api/yard-info/",
    slugPolicy: "hyphen-to-underscore-v1",
  });
}

export function parsePickersConfig(raw: string, site: PickersSite = PICKERS_DEFAULT_SITE): string {
  const configuration = Schema.Struct({
    success: Schema.Literal(true),
    yard_info: Schema.Struct({
      yard_id: Schema.Literal(PICKERS_OPERATOR_ID),
      resolved_location_id: Schema.Literal(site.locationId),
      multi_location_enabled: Schema.Literal(true),
      per_location_mode_enabled: Schema.Literal(true),
      status: Schema.optionalKey(Schema.String),
      features: Schema.Struct({
        alert_only_mode: Schema.Literal(false),
        hide_vehicle_search: Schema.Literal(false),
        demo_freshness_enabled: Schema.Literal(false),
        demo_synthesize_alert_matches: Schema.Literal(false),
      }),
      locations: Schema.Array(
        Schema.Struct({
          location_id: Schema.String,
          location_name: Schema.String,
          city: Schema.String,
          state: Schema.String,
        }),
      ),
    }),
  });

  const config = Schema.decodeUnknownSync(Schema.fromJsonString(configuration))(raw);
  const info = config.yard_info;

  if (info.status && /^(?:archived|inactive|disabled)$/i.test(info.status))
    throw new Error("Pickers public inventory is explicitly disabled");
  const locations = info.locations.filter((location) => location.location_id === site.locationId);
  const location = locations[0];

  if (
    locations.length !== 1 ||
    !location ||
    location.location_name !== site.vendorName ||
    location.city.trim() !== site.yard.city ||
    location.state !== "TX"
  )
    throw new Error(
      "Pickers resolved location or native/vendor geography bridge changed for " + site.code,
    );

  return JSON.stringify({
    yard: info.yard_id,
    location,
    features: info.features,
    nativeState: site.yard.state,
    vendorState: "TX",
  });
}
