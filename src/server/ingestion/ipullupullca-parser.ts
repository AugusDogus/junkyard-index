import { z } from "zod";
import { stripInventoryRawText } from "./inventory-html";
import {
  prattAttribute,
  prattContinuation,
  prattElements,
  prattText,
} from "./pratt-html";
import {
  IPULLUPULLCA_LOCATION_ID,
  IPULLUPULLCA_ORIGIN,
} from "./ipullupullca-yard-metadata";

const text = z.string().max(300);

export const IPullUPullCaRecordSchema = z
  .object({
    year: text,
    make: text,
    model: text,
    date: text,
    vin: text,
    stock: text,
    location: text,
    row: text,
    imageUrl: z.string().max(500),
  })
  .strict();

export type IPullUPullCaRecord = z.infer<typeof IPullUPullCaRecordSchema>;

export const IPullUPullCaDirectorySchema = z
  .object({
    makes: z.array(z.string().min(1).max(100)).min(1).max(100),
    models: z.record(z.array(z.string().min(1).max(100)).min(1).max(500)),
  })
  .strict();

export type IPullUPullCaDirectory = z.infer<typeof IPullUPullCaDirectorySchema>;

export const IPullUPullCaMakePageSchema = z
  .object({
    make: z.string().min(1).max(100),
    records: z.array(IPullUPullCaRecordSchema).max(5000),
  })
  .strict();

export type IPullUPullCaMakePage = z.infer<typeof IPullUPullCaMakePageSchema>;

const EXPECTED_HEADERS = [
  "Image",
  "Year",
  "Make",
  "Model",
  "Date",
  "Vin",
  "Stock#",
  "Location",
  "Row",
];

function extractImageUrl(cellHtml: string): string {
  const anchors = prattElements(cellHtml, "a", (tag) =>
    (prattAttribute(tag, "class") ?? "").split(/\s+/).includes("cboximg"),
  );
  if (anchors.length === 0) return "";
  if (anchors.length > 1)
    throw new Error("iPull-uPull Canada vehicle cell has ambiguous photos");
  const href = prattAttribute(anchors[0]?.tag ?? "", "href")?.trim() ?? "";
  if (!href) return "";
  const resolved = URL.parse(href, IPULLUPULLCA_ORIGIN);
  if (
    !resolved ||
    resolved.origin !== IPULLUPULLCA_ORIGIN ||
    !resolved.pathname.startsWith("/wp-content/uploads/inventory/") ||
    resolved.pathname.toLowerCase().endsWith(".svg")
  )
    return "";
  resolved.search = "";
  resolved.hash = "";
  return resolved.href;
}

export function parseIPullUPullCaDirectory(raw: string): IPullUPullCaDirectory {
  const html = stripInventoryRawText(raw);
  if (
    new TextEncoder().encode(raw).length > 4 * 1024 * 1024 ||
    [/<html\b/gi, /<body\b/gi, /<\/body\s*>/gi, /<\/html\s*>/gi].some(
      (pattern) => [...html.matchAll(pattern)].length !== 1,
    ) ||
    !/<\/body\s*>\s*<\/html\s*>\s*$/i.test(html)
  )
    throw new Error(
      "iPull-uPull Canada directory HTML is oversized or incomplete",
    );

  const body = prattText(html);
  if (!body.includes("(780) 930-5622") || !body.includes("Edmonton"))
    throw new Error(
      "iPull-uPull Canada physical Edmonton yard ownership changed",
    );

  const forms = prattElements(
    html,
    "form",
    (tag) => prattAttribute(tag, "id") === "inventory_search",
  );
  if (forms.length !== 1 || !forms[0])
    throw new Error(
      "iPull-uPull Canada #inventory_search form is absent or ambiguous",
    );
  const locationInputs = [...forms[0].body.matchAll(/<input\b[^>]*>/gi)].filter(
    (match) =>
      prattAttribute(match[0], "name") === "location" &&
      prattAttribute(match[0], "value") === IPULLUPULLCA_LOCATION_ID,
  );
  if (locationInputs.length !== 1)
    throw new Error(
      `iPull-uPull Canada Edmonton location id ${IPULLUPULLCA_LOCATION_ID} changed`,
    );

  const maps = [...raw.matchAll(/\bEdmonton\s*=\s*(\{[^\r\n]+\});/g)];
  if (maps.length !== 1 || !maps[0]?.[1])
    throw new Error(
      "iPull-uPull Canada inline Edmonton make/model directory is absent or ambiguous",
    );
  const models = z
    .record(z.array(z.string().min(1).max(100)).min(1).max(500))
    .parse(JSON.parse(maps[0][1]));
  const makes = Object.keys(models);
  if (makes.length === 0 || new Set(makes).size !== makes.length)
    throw new Error(
      "iPull-uPull Canada directory make list is empty or duplicated",
    );

  return IPullUPullCaDirectorySchema.parse({ makes, models });
}

export function parseIPullUPullCaMakePage(
  raw: string,
  requestedMake: string,
  allowedModels?: readonly string[],
): IPullUPullCaMakePage {
  if (new TextEncoder().encode(raw).length > 4 * 1024 * 1024)
    throw new Error("iPull-uPull Canada make response exceeds 4 MiB");

  const html = stripInventoryRawText(raw);
  if (!html.trim())
    throw new Error(
      `iPull-uPull Canada returned an empty response for ${requestedMake}`,
    );

  const tables = prattElements(html, "table", (tag) =>
    (prattAttribute(tag, "class") ?? "").split(/\s+/).includes("stocktable"),
  );

  if (tables.length === 0) {
    if (/No Results Found/i.test(prattText(html)))
      throw new Error(
        `iPull-uPull Canada directory make ${requestedMake} unexpectedly collapsed to No Results Found`,
      );
    throw new Error(
      `iPull-uPull Canada inventory table is absent for ${requestedMake}`,
    );
  }
  if (tables.length !== 1 || !tables[0])
    throw new Error(
      `iPull-uPull Canada inventory table is ambiguous for ${requestedMake}`,
    );

  const tableBody = tables[0].body;
  const heads = prattElements(tableBody, "thead");
  if (heads.length !== 1 || !heads[0])
    throw new Error(
      `iPull-uPull Canada table header is absent for ${requestedMake}`,
    );
  const headers = prattElements(heads[0].body, "th").map((cell) =>
    prattText(cell.body),
  );
  if (JSON.stringify(headers) !== JSON.stringify(EXPECTED_HEADERS))
    throw new Error(
      `iPull-uPull Canada table columns changed for ${requestedMake}: ${headers.join(", ")}`,
    );

  const allRows = prattElements(tableBody, "tr");
  if (allRows.length < 2)
    throw new Error(
      `iPull-uPull Canada returned zero donor rows for ${requestedMake}`,
    );

  const dataRows = allRows.slice(1);
  const expectedMakeUpper = requestedMake.trim().toUpperCase();
  const allowedModelSet = allowedModels
    ? new Set(allowedModels.map((m) => m.trim().toUpperCase()))
    : null;

  const records = dataRows.map((row) => {
    const cells = prattElements(row.body, "td");
    if (cells.length !== 9 || [...row.body.matchAll(/<td\b/gi)].length !== 9)
      throw new Error(
        `iPull-uPull Canada donor row cell structure changed for ${requestedMake}`,
      );
    const values = cells.map((cell) => prattText(cell.body));
    const rowCellHtml = (cells[8]?.body ?? "").replace(
      /<span\b[^>]*style=["'][^"']*display\s*:\s*none[^"']*["'][^>]*>[\s\S]*?<\/span>/gi,
      "",
    );
    const record = IPullUPullCaRecordSchema.parse({
      imageUrl: extractImageUrl(cells[0]?.body ?? ""),
      year: values[1] ?? "",
      make: values[2] ?? "",
      model: values[3] ?? "",
      date: values[4] ?? "",
      vin: values[5] ?? "",
      stock: values[6] ?? "",
      location: values[7] ?? "",
      row: prattText(rowCellHtml),
    });
    if (record.location.trim().toUpperCase() !== "EDMONTON")
      throw new Error(
        `iPull-uPull Canada row reported unexpected location ${JSON.stringify(record.location)}`,
      );
    if (record.make.trim().toUpperCase() !== expectedMakeUpper)
      throw new Error(
        `iPull-uPull Canada make ${requestedMake} returned mismatched make ${JSON.stringify(record.make)}`,
      );
    if (
      allowedModelSet &&
      !allowedModelSet.has(record.model.trim().toUpperCase())
    )
      throw new Error(
        `iPull-uPull Canada make ${requestedMake} returned model ${JSON.stringify(record.model)} absent from directory`,
      );
    return record;
  });

  if (
    [...tableBody.matchAll(/<tr\b/gi)].length !== records.length + 1 ||
    prattContinuation(html).length > 0
  )
    throw new Error(
      `iPull-uPull Canada response for ${requestedMake} has unaccounted rows or server pagination`,
    );

  return IPullUPullCaMakePageSchema.parse({ make: requestedMake, records });
}
