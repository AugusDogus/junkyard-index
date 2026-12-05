import { Schema } from "effect";
import { stripInventoryRawText, inventoryHtmlAttribute } from "../inventory-html.ts";
import { vinplusOptionalText } from "../vinplus/protocol.ts";
import {
  LITTLETON_YARD,
  LITTLETON_INVENTORY_URL,
  LITTLETON_ORIGIN,
  LITTLETON_EMBED_URL,
} from "./yard.ts";

const decodeStock = Schema.decodeUnknownSync(Schema.String.check(Schema.isPattern(/^STK\d{6}$/)));

const decodeYear = Schema.decodeUnknownSync(
  Schema.Int.check(Schema.isBetween({ minimum: 1886, maximum: 2100 })),
);

function inventoryTableSections(table: string) {
  if (/<table\b/i.test(table)) throw new Error("Nested inventory table");
  const outside = table.replace(/<(thead|tbody)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");

  if (/<\/?(?:tr|td|th)\b/i.test(outside))
    throw new Error("Inventory cells outside the header/body contract");

  const section = (name: "thead" | "tbody") => {
    const matches = [
      ...table.matchAll(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}\\s*>`, "gi")),
    ];

    const content = matches[0]?.[1];

    if (
      matches.length !== 1 ||
      content === undefined ||
      [...table.matchAll(new RegExp(`<\\/?${name}\\b`, "gi"))].length !== 2
    )
      throw new Error(`Expected one complete inventory ${name}`);

    return content;
  };

  return { head: section("thead"), body: section("tbody") };
}

export interface LittletonPair {
  make: string;
  model: string;
}

interface LittletonTableRow extends LittletonPair {
  stock: string;
  year: number;
  row: string | null;
  date: string | null;
}

export const littletonPairKey = (pair: LittletonPair): string =>
  JSON.stringify([pair.make, pair.model]);

function calendarDate(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));

  return year >= 1886 &&
    year <= 2100 &&
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? date.toISOString().slice(0, 10)
    : null;
}

function tableDate(value: string): string | null {
  const match = /^(\d{2})\.(\d{2})\.(\d{2})$/.exec(value);

  return match ? calendarDate(2000 + Number(match[3]), Number(match[1]), Number(match[2])) : null;
}

function htmlText(raw: string): string {
  const entities = new Map([
    ["amp", "&"],
    ["nbsp", " "],
    ["quot", '"'],
    ["apos", "'"],
    ["lt", "<"],
    ["gt", ">"],
  ]);

  return raw
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity: string, key: string) => {
      if (!key.startsWith("#")) {
        const value = entities.get(key.toLowerCase());

        if (value === undefined)
          throw new Error("Unsupported Littleton inventory entity " + entity);

        return value;
      }

      const hex = /^#x/i.test(key);
      const point = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);

      if (point <= 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff))
        throw new Error("Invalid Littleton character reference");

      return String.fromCodePoint(point);
    })
    .replace(/\s+/g, " ")
    .trim();
}

function completeDocument(raw: string) {
  if (!/<\/html>\s*$/i.test(raw)) throw new Error("Littleton HTML is oversized or truncated");
  const embeds = [...raw.matchAll(/\biframe\.src\s*=\s*(["'])(.*?)\1\s*;/g)];

  if (embeds.length !== 1 || embeds[0]?.[2] !== LITTLETON_EMBED_URL)
    throw new Error("Littleton official VinPlus destination changed or is ambiguous");
}

export function parseLittletonOwner(raw: string): void {
  completeDocument(raw);

  // The root contains unrelated customer prose/entities. Only the required
  // ownership statements are compared here; inventory cells decode strictly.
  const body = stripInventoryRawText(raw)
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ");

  if (
    !body.includes(LITTLETON_YARD.address) ||
    !body.includes("Littleton, CO 80125") ||
    !body.replace(/\D/g, "").includes("3037911380") ||
    !body.includes(
      "Our entire inventory is placed on stands for the convenience of our customer, so all you have to do is bring your own tools and pull the parts you need.",
    )
  )
    throw new Error(
      "Littleton physical ownership or self-service active inventory statement changed",
    );
}

const collectionSchema = Schema.Struct({
  "@type": Schema.Literal("CollectionPage"),
  url: Schema.Literal(LITTLETON_INVENTORY_URL),
  description: Schema.String.check(Schema.isIncluding("Inventory is updated daily.")),
  mainEntity: Schema.Struct({
    "@type": Schema.Literal("ItemList"),
    description: Schema.Literal("Used vehicle inventory updated daily."),
  }),
  provider: Schema.Struct({
    "@type": Schema.Literal("AutoPartsStore"),
    name: Schema.Literal(LITTLETON_YARD.name),
    url: Schema.Literal(LITTLETON_ORIGIN + "/"),
    address: Schema.Struct({
      streetAddress: Schema.Literal(LITTLETON_YARD.address),
      addressLocality: Schema.Literal("Littleton"),
      addressRegion: Schema.Literal("CO"),
      postalCode: Schema.Literal("80125"),
      addressCountry: Schema.Literal("US"),
    }),
  }),
});

function tableRows(section: string, cell: "th" | "td"): string[][] {
  const rows = [...section.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)];

  if (
    rows.length !== [...section.matchAll(/<\/?tr\b/gi)].length / 2 ||
    section.replace(/<tr\b[^>]*>[\s\S]*?<\/tr\s*>/gi, "").trim()
  )
    throw new Error("Littleton table has incomplete or out-of-row cells");

  return rows.map((match) => {
    const row = match[1] ?? "";
    const pattern = new RegExp(`<${cell}\\b[^>]*>([\\s\\S]*?)<\\/${cell}\\s*>`, "gi");
    const cells = [...row.matchAll(pattern)];

    if (
      cells.length !== 6 ||
      [...row.matchAll(/<\/?(?:td|th)\b/gi)].length !== 12 ||
      row.replace(pattern, "").trim()
    )
      throw new Error("Littleton table row does not contain six complete cells");

    return cells.map((cell) => htmlText(cell[1] ?? ""));
  });
}

export function parseLittletonInventory(raw: string) {
  completeDocument(raw);

  let collections = 0;

  for (const script of raw.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (inventoryHtmlAttribute(script[1] ?? "", "type") !== "application/ld+json") continue;
    const value = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(script[2] ?? "");

    if (Schema.is(collectionSchema)(value)) collections++;
  }

  if (collections !== 1)
    throw new Error("Littleton current inventory collection or physical provider changed");
  const html = stripInventoryRawText(raw);
  const allTables = [...html.matchAll(/<table\b([^>]*)>([\s\S]*?)<\/table\s*>/gi)];

  const tables = allTables.filter((m) =>
    (inventoryHtmlAttribute(m[1] ?? "", "class") ?? "").split(/\s+/).includes("table-parts"),
  );

  if (
    tables.length !== 1 ||
    allTables.length !== [...html.matchAll(/<table\b/gi)].length ||
    allTables.length !== [...html.matchAll(/<\/table\b/gi)].length
  )
    throw new Error("Littleton complete inventory table is missing or ambiguous");
  const sections = inventoryTableSections(tables[0]?.[2] ?? "");

  if (
    JSON.stringify(tableRows(sections.head, "th")) !==
    JSON.stringify([["Year", "Make", "Model", "Stock#", "Vehicle Row", "Date Set in Yard"]])
  )
    throw new Error("Littleton inventory table headers changed");

  const rows: LittletonTableRow[] = tableRows(sections.body, "td").map((cells) => {
    const [year, make, model, stock, row, date] = cells;

    if (
      !/^\d{4}$/.test(year ?? "") ||
      !vinplusOptionalText(make) ||
      !vinplusOptionalText(model) ||
      !make ||
      !model
    )
      throw new Error("Littleton table is missing required native year/make/model traversal scope");

    return {
      year: decodeYear(Number(year)),
      make,
      model,
      stock: decodeStock(stock),
      row: vinplusOptionalText(row),
      date: tableDate(date ?? ""),
    };
  });

  rows.sort((a, b) => (a.stock < b.stock ? -1 : a.stock > b.stock ? 1 : 0));

  if (
    !rows.length ||
    rows.length > 10_000 ||
    new Set(rows.map((r) => r.stock)).size !== rows.length
  )
    throw new Error("Littleton stock coverage is empty, oversized or duplicated");

  const pairs = [
    ...new Map(rows.map((r) => [littletonPairKey(r), { make: r.make, model: r.model }])).values(),
  ].sort((a, b) =>
    littletonPairKey(a) < littletonPairKey(b)
      ? -1
      : littletonPairKey(a) > littletonPairKey(b)
        ? 1
        : 0,
  );

  if (pairs.length > 2_000)
    throw new Error("Littleton native query directory exceeds the bounded traversal limit");

  return { rows, pairs };
}
