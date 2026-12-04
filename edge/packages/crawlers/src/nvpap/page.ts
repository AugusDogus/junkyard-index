import { Schema } from "effect";
import { inventoryHtmlAttribute, stripInventoryRawText } from "../inventory-html.ts";
import type { NvpapYardCode } from "./yard.ts";

const field = Schema.String.check(Schema.isMaxLength(200));
const year = Schema.Int.check(Schema.isBetween({ minimum: 1886, maximum: 2100 }));

const metadata = Schema.fromJsonString(
  Schema.Struct({
    search_results: Schema.Array(
      Schema.Tuple([field, field, year, field, Schema.Int, Schema.Int]),
    ).check(Schema.isMaxLength(200)),
  }),
);

export interface NvpapRecord {
  make: string;
  model: string;
  year: number;
  vin: string;
  stock: string;
  color: string;
  row: string;
  date: string;
  images: readonly string[];
}

const named = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
]);

function decode(value: string): string {
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity: string, key: string) => {
    if (!key.startsWith("#")) {
      const result = named.get(key.toLowerCase());

      if (result === undefined) throw new Error("Unsupported Nevada inventory entity " + entity);

      return result;
    }

    const hex = key.slice(0, 2).toLowerCase() === "#x";
    const point = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);

    if (point <= 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff))
      throw new Error("Invalid Nevada inventory character reference");

    return String.fromCodePoint(point);
  });
}

function text(value: string): string {
  return decode(value.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A row whose rendered VIN, year or model contradicts its JSON donor. One such
 * row is withheld as a rejected donor instead of failing the page, so a single
 * bad listing cannot reject the whole source; the 10% rejection limit still
 * fails a yard where such rows spread. Yard, year partition and stock checks
 * still fail the page, because they prove which yard and partition a page is.
 */
interface NvpapContradiction {
  stock: string;
  /** `stock:VIN` from the JSON row, matching `nvpapRecordKey`. */
  key: string;
  /** The JSON VIN when the row's VIN button agreed with it, else null. */
  vin: string | null;
  year: number;
}

export interface NvpapPage {
  records: NvpapRecord[];
  contradictions: NvpapContradiction[];
}

/** The native response is six digits, a newline, that many HTML characters,
 * then JSON. Treat both representations as one contract, never a partial page.
 */
export function parseNvpapPage(raw: string, yardCode: NvpapYardCode, year: number): NvpapPage {
  if (raw.length > 2_000_000) throw new Error("Nevada inventory exceeds the 2 MB character bound");
  const prefix = /^(\d{6})\n/.exec(raw);

  if (!prefix?.[1]) throw new Error("Nevada inventory length prefix is missing");
  const length = Number(prefix[1]);
  const markup = stripInventoryRawText(raw.slice(prefix[0].length, prefix[0].length + length));

  const data = Schema.decodeUnknownSync(metadata)(raw.slice(prefix[0].length + length), {
    onExcessProperty: "error",
  });

  if (
    !markup.startsWith('<div class="body-search-results">') ||
    !markup.endsWith("</div>") ||
    (data.search_results.length === 0 &&
      !markup.includes('<div class="body-search-results__empty">')) ||
    (data.search_results.length > 0 && !markup.includes('<div class="products-body-search">'))
  )
    throw new Error("Nevada inventory result wrapper or explicit empty state is missing");
  let depth = 0;

  for (const [tag] of markup.matchAll(/<\/?div\b[^>]*>/gi)) {
    depth += /^<\//.test(tag) ? -1 : 1;

    if (depth < 0) throw new Error("Nevada inventory has unmatched closing markup");
  }

  if (depth !== 0) throw new Error("Nevada inventory is truncated");
  const chunks = markup.split(/(?=<div class="products-body-search__item"\s)/).slice(1);

  if (chunks.length !== data.search_results.length)
    throw new Error("Nevada inventory HTML and JSON row counts disagree");
  const expectedStore = yardCode === "1074" ? "Las Vegas" : "Henderson";

  const rows = data.search_results.map(([make, model, sourceYear, vin, , store], index) => {
    const chunk = chunks[index];

    if (
      !chunk ||
      !chunk.startsWith('<div class="products-body-search__item" id="pt1-row-' + index + '">')
    )
      throw new Error("Nevada inventory row identity is missing or reordered");

    const cellMatches = (name: string) => [
      ...chunk.matchAll(
        new RegExp('<div class="products-body-search__' + name + '">([\\s\\S]*?)</div>', "g"),
      ),
    ];

    const cell = (name: string, absentValue?: "") => {
      const matches = cellMatches(name);
      const value = matches[0]?.[1];

      if (matches.length === 0 && absentValue !== undefined) return absentValue;

      if (matches.length !== 1 || value === undefined)
        throw new Error("Nevada inventory field is missing or duplicated: " + name);

      return text(value);
    };

    const vins = [...chunk.matchAll(/<button\b[^>]*>/g)].flatMap(([tag]) => {
      const value = inventoryHtmlAttribute(tag, "data-pt1-vin");

      return value === null ? [] : [value];
    });

    // Native stock identifies yard ownership and broad/year control parity.
    // Its optional display contract does not relax this traversal identity.
    const stock = cell("stock");

    // Checks run lazily in order, so a later cell is read only after every
    // earlier check holds. Page checks prove the yard and partition.
    const pageChecks: readonly (readonly [string, () => boolean])[] = [
      ["JSON store id", () => store === Number(yardCode)],
      ["requested year", () => year === 0 || sourceYear === year],
      ["store cell", () => cell("store") === expectedStore],
      ["stock format", () => /^[LH]\d{6}$/.test(stock)],
      ["stock yard prefix", () => stock.startsWith(yardCode === "1074" ? "L" : "H")],
    ];

    // Row checks bind the rendered donor to its JSON identity.
    const rowChecks: readonly (readonly [string, () => boolean])[] = [
      ["VIN button count", () => vins.length === 1],
      ["VIN button value", () => vins[0]?.trim().toUpperCase() === vin.trim().toUpperCase()],
      ["year cell", () => cell("year") === String(sourceYear)],
      [
        "model cell",
        // An empty source model renders as the make alone; the transform
        // withholds that donor as incomplete rather than inventing a model.
        () =>
          cell("model").toLowerCase() ===
          (model === "" && make !== "" ? make : make + " " + model).toLowerCase(),
      ],
    ];

    const pageFailure = pageChecks.find(([, holds]) => !holds());

    if (pageFailure)
      throw Error(
        "Nevada yard " +
          yardCode +
          " year " +
          year +
          " row " +
          index +
          " failed " +
          pageFailure[0] +
          ".",
      );
    const rowFailure = rowChecks.find(([, holds]) => !holds());

    if (rowFailure) {
      const vinBound = rowFailure[0] !== "VIN button count" && rowFailure[0] !== "VIN button value";

      return {
        status: "contradictory" as const,
        contradiction: {
          stock,
          key: stock + ":" + vin.trim().toUpperCase(),
          vin: vinBound ? vin.trim().toUpperCase() : null,
          year: sourceYear,
        },
      };
    }

    const record: NvpapRecord = {
      make: make.trim(),
      model: model.trim(),
      year: sourceYear,
      vin: vin.trim().toUpperCase(),
      stock,
      color: cell("color", ""),
      row: cell("row", ""),
      date: cell("date", ""),
      images: [...chunk.matchAll(/<img\b[^>]*>/g)].flatMap(([tag]) => {
        const src = inventoryHtmlAttribute(tag, "src");

        return src === null ? [] : [decode(src)];
      }),
    };

    return { status: "parsed" as const, record };
  });

  const records = rows.flatMap((row) => (row.status === "parsed" ? [row.record] : []));

  const contradictions = rows.flatMap((row) =>
    row.status === "contradictory" ? [row.contradiction] : [],
  );

  const stocks = [
    ...records.map((record) => record.stock),
    ...contradictions.map((contradiction) => contradiction.stock),
  ];

  if (new Set(stocks).size !== stocks.length)
    throw new Error("Nevada inventory repeated a stock number");

  return { records, contradictions };
}

export function nvpapRecordKey(record: NvpapRecord): string {
  return record.stock + ":" + record.vin;
}
