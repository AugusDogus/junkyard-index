import { Schema } from "effect";
import { inventoryTableSections } from "../chasencars/html.ts";
import { attr, document, text } from "./html.ts";

const field = Schema.String.check(Schema.isMaxLength(300));

export const ChesterfieldRecord = Schema.Struct({
  yard: field,
  make: field,
  model: field,
  year: field,
  color: field,
  body: field,
  engine: field,
  position: field,
  arrivalDate: field,
  stock: field,
  vin: field,
  images: Schema.Array(Schema.String.check(Schema.isMaxLength(4096))).check(
    Schema.isMaxLength(100),
  ),
});

export type ChesterfieldRecord = typeof ChesterfieldRecord.Type;

const decodeRecord = Schema.decodeUnknownSync(ChesterfieldRecord);

const headers = [
  "Pics",
  "Store",
  "Make",
  "Model",
  "Year",
  "Color",
  "Body",
  "Engine",
  "Yard Row",
  "Set",
];

/** Parse the complete native tables and their stock-bound donor photo dialogs. */
export function parseChesterfieldInventory(
  raw: string,
  tableCount: 1 | 3 = 1,
): ChesterfieldRecord[] {
  const html = document(raw);

  if (
    /<[^>]*\b(?:rel\s*=\s*["']?next\b|class\s*=\s*["'][^"']*\bpagination\b|data-page\b)/i.test(html)
  )
    throw new Error("Chesterfield exposes unprocessed pagination");

  const tables = [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table\s*>/gi)].flatMap((match) => {
    const table = match[1] ?? "";

    const labels = [...table.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th\s*>/gi)].map((m) =>
      text(m[1] ?? ""),
    );

    return JSON.stringify(labels) === JSON.stringify(headers) ? [table] : [];
  });

  if (tables.length !== tableCount)
    throw new Error("Unexpected Chesterfield inventory tables or columns");

  const modalStarts = [...html.matchAll(/<div\b[^>]*>/gi)].filter(([tag]) =>
    (attr(tag, "class") ?? "").split(/\s+/).includes("modal"),
  );

  const modals = new Map<string, string>();

  for (const [index, match] of modalStarts.entries()) {
    const id = attr(match[0], "id");

    if (!id || modals.has(id)) throw new Error("Missing or duplicate Chesterfield donor dialog ID");
    const chunk = html.slice(match.index, modalStarts[index + 1]?.index);
    // The native dialogs contain nested divs. Require a balanced modal root.
    let depth = 0;
    let end = 0;

    for (const tag of chunk.matchAll(/<\/?div\b[^>]*>/gi)) {
      depth += /^<\//.test(tag[0]) ? -1 : 1;

      if (depth === 0) {
        end = tag.index + tag[0].length;
        break;
      }
    }

    if (!end) throw new Error("Truncated Chesterfield donor dialog");
    modals.set(id, chunk.slice(0, end));
  }

  const records: ChesterfieldRecord[] = [];

  for (const table of tables) {
    const { body } = inventoryTableSections(table);
    const outsideRows = body.replace(/<tr\b[^>]*>[\s\S]*?<\/tr\s*>/gi, "");

    if (/<\/?(?:tr|td|th)\b/i.test(outsideRows))
      throw new Error("Chesterfield has donor cells outside complete rows");
    const rows = [...body.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)];

    if (rows.length >= 500) throw new Error("Chesterfield reached the 500-row completeness guard");

    if (rows.length !== [...body.matchAll(/<tr\b/gi)].length)
      throw new Error("Truncated Chesterfield donor row");

    for (const row of rows) {
      const cells = [...(row[1] ?? "").matchAll(/<td\b[^>]*>([\s\S]*?)<\/td\s*>/gi)].map(
        (m) => m[1] ?? "",
      );

      if (
        cells.length !== headers.length ||
        cells.length !== [...(row[1] ?? "").matchAll(/<td\b/gi)].length
      )
        throw new Error("Unexpected Chesterfield donor cells");

      const [photoCell, yard, make, model, year, color, body, engine, position, arrivalDate] =
        cells.map(text);

      void photoCell;
      const buttons = [...(cells[0] ?? "").matchAll(/<button\b[^>]*>/gi)];

      if (buttons.length > 1) throw new Error("Ambiguous Chesterfield photo identity");
      const target = attr(buttons[0]?.[0] ?? "", "data-target") ?? "";
      const modal = modals.get(target.slice(1)) ?? "";

      const titles = [...modal.matchAll(/<h5\b([^>]*)>([\s\S]*?)<\/h5\s*>/gi)].filter((m) =>
        (attr(m[1] ?? "", "class") ?? "").split(/\s+/).includes("modal-title"),
      );

      if (titles.length > 1) throw new Error("Ambiguous Chesterfield stock title");
      const stock = /^Images for Stock#\s+(\d+)$/.exec(text(titles[0]?.[2] ?? ""))?.[1] ?? "";
      records.push(
        decodeRecord({
          yard,
          make,
          model,
          year,
          color,
          body,
          engine,
          position,
          arrivalDate,
          stock,
          vin: make && target.startsWith("#" + make) ? target.slice(make.length + 1) : "",
          images: [...modal.matchAll(/<img\b[^>]*>/gi)].flatMap(([tag]) => {
            const src = attr(tag, "src");

            return (attr(tag, "class") ?? "").split(/\s+/).includes("yard-veh-img") && src
              ? [src]
              : [];
          }),
        }),
      );
    }
  }

  const explicitEmpty = [...html.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2\s*>/gi)].some((m) =>
    text(m[1] ?? "").includes("there aren't any matches in our current yard vehicle inventory"),
  );

  if (records.length === 0 && !explicitEmpty)
    throw new Error("Chesterfield empty table lacks the native no-matches confirmation");

  return records;
}
