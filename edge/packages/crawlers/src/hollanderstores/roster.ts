import { Effect, Schema } from "effect";
import { matchCanonicalMakePrefix } from "@junkyard-index/inventory/canonical-make";
import { inventoryHtmlAttribute, stripInventoryRawText } from "../inventory-html.ts";
import { hollanderElements, hollanderText } from "./html.ts";
import { hollanderDestination, usesHollanderPaging, type HollanderYard } from "./yards.ts";
import { hollanderPhoto } from "./photo.ts";

const short = Schema.String.check(Schema.isMaxLength(100));

export const HollanderRow = Schema.Struct({
  displayYear: Schema.String.check(Schema.isPattern(/^'\d{2}$/)),
  make: Schema.NullOr(short),
  model: short,
  vin: short,
  stock: short,
  url: Schema.String,
  imageUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export type HollanderRow = typeof HollanderRow.Type;

export interface HollanderPage {
  yard: string;
  total: number;
  rows: readonly HollanderRow[];
}

const hasClass = (tag: string, name: string) =>
  (inventoryHtmlAttribute(tag, "class") ?? "").split(/\s+/).includes(name);

export const hollanderBodyLimit = (code: string) =>
  (code === "strickerauto" ? 50 : 40) * 1024 * 1024;

class HollanderRosterError extends Schema.TaggedError<HollanderRosterError>()(
  "HollanderRosterError",
  {
    yard: Schema.String,
    page: Schema.Number,
    message: Schema.String,
  },
) {}

export const parseHollanderRoster = (yard: HollanderYard, raw: string, pageNumber = 1) =>
  Effect.try({
    try: () => parseRoster(yard, raw, pageNumber),
    catch: (error) =>
      new HollanderRosterError({
        yard: yard.code,
        page: pageNumber,
        message: error instanceof Error ? error.message : "Invalid native Hollander Stores roster.",
      }),
  });

function parseRoster(yard: HollanderYard, raw: string, pageNumber = 1) {
  if (!yard || Buffer.byteLength(raw) > hollanderBodyLimit(yard.code))
    throw new Error("Hollander Stores tenant or body bound changed");
  const html = stripInventoryRawText(raw);

  if (!/<\/html\s*>\s*$/i.test(html)) throw new Error("Hollander Stores document is truncated");
  const logos = hollanderElements(html, "a").filter(({ tag }) => hasClass(tag, "hpdcLogo"));
  const counts = [...hollanderText(html).matchAll(/Showing (\d+) Vehicles in Inventory/g)];

  if (
    logos.length !== 1 ||
    hollanderText(logos[0]?.body ?? "") !== yard.logo ||
    counts.length !== 1
  )
    throw new Error("Hollander Stores yard identity or published count changed");
  const total = Number(counts[0]?.[1]);

  if (usesHollanderPaging(yard)) {
    const tables = hollanderElements(html, "table").filter(({ tag }) => hasClass(tag, "table"));

    if (tables.length !== 1) throw new Error("Hollander Stores paged inventory table changed");
    const table = tables[0]?.body ?? "";
    const bodies = hollanderElements(table, "tbody");
    const footers = hollanderElements(table, "tfoot");

    if (bodies.length !== 1 || footers.length !== 1)
      throw new Error("Hollander Stores paging regions changed");

    const rows = hollanderElements(bodies[0]?.body ?? "", "tr").map(({ body }) => {
      const cells = hollanderElements(body, "td");
      const links = hollanderElements(cells[7]?.body ?? "", "a");

      if (cells.length !== 8 || links.length !== 1)
        throw new Error("Hollander Stores list columns changed");

      return {
        displayYear: hollanderText(cells[0]?.body ?? ""),
        // This view has no make column. Decode only valid VINs, never infer from its model code.
        make: null,
        model: hollanderText(cells[1]?.body ?? ""),
        stock: hollanderText(cells[2]?.body ?? ""),
        vin: hollanderText(cells[5]?.body ?? ""),
        url: new URL(inventoryHtmlAttribute(links[0]?.tag ?? "", "href") ?? "", yard.websiteUrl)
          .href,
      };
    });

    const last = Math.ceil(total / 20);
    const footer = footers[0]?.body ?? "";
    const current = hollanderText(footer.replace(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi, ""));

    const destinations = hollanderElements(footer, "a").map(({ tag }) =>
      inventoryHtmlAttribute(tag, "href"),
    );

    if (
      !Number.isSafeInteger(pageNumber) ||
      pageNumber < 1 ||
      pageNumber > last ||
      current !== String(pageNumber) ||
      rows.length !== Math.min(20, total - (pageNumber - 1) * 20) ||
      destinations.some(
        (href) =>
          !href ||
          !/^\/VehicleDealerSearch\?page=[1-9][0-9]*$/.test(href) ||
          Number(href.split("=")[1]) > last,
      ) ||
      (pageNumber < last &&
        !destinations.includes(`/VehicleDealerSearch?page=${pageNumber + 1}`)) ||
      (pageNumber === last && destinations.some((href) => Number(href?.split("=")[1]) > pageNumber))
    )
      throw new Error("Hollander Stores list page position, count or next destination changed");

    return validateRoster(yard, total, rows, pageNumber < last ? pageNumber + 1 : null);
  }

  if (pageNumber !== 1) throw new Error("Hollander Stores card view cannot be paged");

  const rows = html
    .split(hollanderCardStart())
    .slice(1)
    .map((region) => parseHollanderCard(yard, region));

  return validateRoster(yard, total, rows, null);
}

export const hollanderCardStart = () => /<div\b[^>]*class="individualPartHolder"[^>]*>/gi;

export function parseHollanderCard(yard: HollanderYard, region: string): HollanderRow {
  const headings = hollanderElements(region, "span").filter(({ body }) =>
    /^&#39;\d{2} /.test(body.trim()),
  );

  if (headings.length !== 1) throw new Error("Hollander Stores card heading changed");
  // An empty native make occupies a blank field, before whitespace normalization.
  const heading = (headings[0]?.body ?? "").trim().replace(/^&#39;/, "'");
  const match = /^('\d{2}) (.*)$/.exec(heading);
  const remainder = match?.[2] ?? "";
  const blankMake = remainder.startsWith(" ");
  const fields = blankMake ? null : matchCanonicalMakePrefix(hollanderText(remainder));

  if (!match?.[1]) throw new Error("Hollander Stores make/model fields changed");
  // Unknown prefixes remain row rejects, rather than guessing at the first word.
  const text = hollanderText(remainder);
  const items = hollanderElements(region, "li").map(({ body }) => hollanderText(body));

  const field = (prefix: string) => {
    const values = items.filter((item) => item.startsWith(prefix));

    if (values.length !== 1) throw new Error("Hollander Stores card requires one " + prefix);

    return values[0]?.slice(prefix.length).trim() ?? "";
  };

  const links = hollanderElements(region, "a").filter(({ tag }) =>
    (inventoryHtmlAttribute(tag, "href") ?? "").startsWith("/VehicleDealerShowParts/"),
  );

  if (links.length !== 1) throw new Error("Hollander Stores card destination changed");

  return {
    imageUrl:
      [...region.matchAll(/<img\b[^>]*>/gi)]
        .map(([tag]) => hollanderPhoto(inventoryHtmlAttribute(tag, "src")))
        .find((url) => url !== null) ?? null,
    displayYear: match[1],
    make: fields ? text.slice(0, fields.end).trim() : null,
    model: fields ? text.slice(fields.end).trim() : blankMake ? text : "",
    vin: field("VIN "),
    stock: field("Stock# "),
    url: new URL(inventoryHtmlAttribute(links[0]?.tag ?? "", "href") ?? "", yard.websiteUrl).href,
  };
}

function validateRoster(
  yard: HollanderYard,
  total: number,
  input: readonly HollanderRow[],
  nextPage: number | null,
) {
  const rows = Schema.decodeUnknownSync(Schema.Array(HollanderRow))(input, {
    onExcessProperty: "error",
  });

  if (
    !Number.isSafeInteger(total) ||
    total < 1 ||
    total > 25_000 ||
    !rows.length ||
    rows.length > 25_000 ||
    (!usesHollanderPaging(yard) && rows.length !== total) ||
    rows.some((row) => !hollanderDestination(row.url, yard)) ||
    new Set(rows.map((row) => row.url)).size !== rows.length
  )
    throw new Error("Hollander Stores count or tenant destinations do not reconcile");

  return { yard: yard.code, total, rows, nextPage };
}
