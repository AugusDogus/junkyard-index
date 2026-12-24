import {
  hollanderstoresBodyLimit,
  HOLLANDERSTORES_MAX_YARD_ROWS,
} from "./hollanderstores-limits";
import { z } from "zod";
import { hollanderVehiclePhoto } from "./vehicle-photo";
import { matchCanonicalMakePrefix } from "./normalization";
import { beaversClass, beaversElements, beaversText } from "./beavers-html";
import {
  inventoryHtmlAttribute,
  stripInventoryRawText,
} from "./inventory-html";
import {
  HOLLANDERSTORES_YARDS,
  hollanderstoresDestination,
  hollanderstoresUsesPaging,
  type HollanderstoresYard,
} from "./hollanderstores-yard-metadata";

export const HollanderstoresRowSchema = z
  .object({
    displayYear: z.string().regex(/^'\d{2}$/),
    make: z.string().max(100).nullable(),
    model: z.string().max(100),
    vin: z.string().max(100),
    stock: z.string().max(100),
    url: z.string().url(),
    imageUrl: z.string().nullable().optional(),
  })
  .strict();
export type HollanderstoresRow = z.infer<typeof HollanderstoresRowSchema>;
export const HollanderstoresPageSchema = z
  .object({
    yard: z.string(),
    total: z.number().int().positive().max(HOLLANDERSTORES_MAX_YARD_ROWS),
    rows: z
      .array(HollanderstoresRowSchema)
      .min(1)
      .max(HOLLANDERSTORES_MAX_YARD_ROWS),
  })
  .strict()
  .superRefine((page, ctx) => {
    const yard = HOLLANDERSTORES_YARDS.find((y) => y.code === page.yard);
    if (
      !yard ||
      page.rows.length !== page.total ||
      page.rows.some((row) => !hollanderstoresDestination(row.url, yard)) ||
      new Set(page.rows.map((row) => row.url)).size !== page.total
    )
      ctx.addIssue({
        code: "custom",
        message:
          "Hollander Stores complete count or tenant destinations do not reconcile",
      });
  });
export type HollanderstoresPage = z.infer<typeof HollanderstoresPageSchema>;

export interface HollanderstoresRosterSlice {
  readonly yard: string;
  readonly total: number;
  readonly rows: HollanderstoresRow[];
  readonly nextPage: number | null;
}

const CARD_SPLIT_RE = /<div\b[^>]*class="individualPartHolder"[^>]*>/gi;
const RAW_OPEN_RE = /<!--|<(?:script|style)(?=$|[^a-z0-9_])/i;
const SCRIPT_CLOSE_RE = /<\/script\s*>/i;
const STYLE_CLOSE_RE = /<\/style\s*>/i;
const RAW_END_PARTIAL_RE =
  /^<(?:\/(?:s(?:c(?:r(?:i(?:p(?:t\s*)?)?)?)?)?|t(?:y(?:l(?:e\s*)?)?)?)?)?$/i;

// Detach tiny extracted substrings (and streaming buffer tails) from larger
// HTML chunk slices so Bun/JSC never pins 24-48 MiB response buffers in RAM.
const detachString = (value: string): string =>
  value.length === 0 ? "" : Buffer.from(value, "utf8").toString("utf8");

function scanSegmentAnchors(segment: string): {
  readonly logos: { readonly tag: string; readonly body: string }[];
  readonly detailLinks: { readonly tag: string; readonly body: string }[];
} {
  const pairRe = /(<a\b[^>]*>)([\s\S]*?)<\/a\s*>/gi;
  const openRe = /<a\b/gi;
  const closeRe = /<\/a\s*>/gi;
  const logos: { tag: string; body: string }[] = [];
  const detailLinks: { tag: string; body: string }[] = [];
  let pairs = 0;
  let opens = 0;
  let closes = 0;
  let match: RegExpExecArray | null;
  while ((match = pairRe.exec(segment)) !== null) {
    pairs++;
    const tag = match[1] ?? "";
    const body = match[2] ?? "";
    if (beaversClass(tag, "hpdcLogo")) logos.push({ tag, body });
    if (
      (inventoryHtmlAttribute(tag, "href") ?? "").startsWith(
        "/VehicleDealerShowParts/",
      )
    )
      detailLinks.push({ tag, body });
  }
  while (openRe.exec(segment) !== null) opens++;
  while (closeRe.exec(segment) !== null) closes++;
  if (pairs !== opens || pairs !== closes)
    throw new Error("Malformed Beaver's a region");
  return { logos, detailLinks };
}

function parseCardSegment(
  region: string,
  yard: HollanderstoresYard,
  detailLinks: readonly { readonly tag: string; readonly body: string }[],
): HollanderstoresRow {
  const headings = beaversElements(region, "span").filter(({ body }) =>
    /^&#39;\d{2} /.test(body.trim()),
  );
  if (headings.length !== 1)
    throw new Error("Hollander Stores card heading changed");
  // An empty native make occupies a blank field, before whitespace normalization.
  const heading = (headings[0]?.body ?? "").trim().replace(/^&#39;/, "'");
  const match = /^('\d{2}) (.*)$/.exec(heading);
  const remainder = match?.[2] ?? "";
  const blankMake = remainder.startsWith(" ");
  const fields = blankMake
    ? null
    : matchCanonicalMakePrefix(beaversText(remainder));
  if (!match) throw new Error("Hollander Stores make/model fields changed");
  // Unknown prefixes remain row rejects, rather than guessing at the first word.
  const text = beaversText(remainder);
  const items = beaversElements(region, "li").map(({ body }) =>
    beaversText(body),
  );
  const field = (prefix: string) => {
    const values = items.filter((item) => item.startsWith(prefix));
    if (values.length !== 1)
      throw new Error("Hollander Stores card requires one " + prefix);
    return values[0]?.slice(prefix.length).trim() ?? "";
  };
  if (detailLinks.length !== 1)
    throw new Error("Hollander Stores card destination changed");
  const photo =
    [...region.matchAll(/<img\b[^>]*>/gi)]
      .map(([tag]) => hollanderVehiclePhoto(inventoryHtmlAttribute(tag, "src")))
      .find((url) => url !== null) ?? null;
  const make = fields ? text.slice(0, fields.end).trim() : null;
  const model = fields ? text.slice(fields.end).trim() : blankMake ? text : "";
  return {
    imageUrl: photo === null ? null : detachString(photo),
    displayYear: detachString(match[1] ?? ""),
    make: make === null ? null : detachString(make),
    model: detachString(model),
    vin: detachString(field("VIN ")),
    stock: detachString(field("Stock# ")),
    url: detachString(
      new URL(
        inventoryHtmlAttribute(detailLinks[0]?.tag ?? "", "href") ?? "",
        yard.websiteUrl,
      ).href,
    ),
  };
}

/**
 * Incremental card-view parser that strips comments/<script>/<style>, checks
 * document completeness, logo identity and count, and parses each card as
 * chunks arrive so multi-tens-of-MiB rosters (e.g. Stricker ~48 MiB) never
 * hold a full-document string or regex match array in memory.
 */
export function createHollanderstoresCardStreamParser(
  yard: HollanderstoresYard,
) {
  let rawMode:
    | "normal"
    | "comment"
    | "script-open"
    | "script-body"
    | "style-open"
    | "style-body" = "normal";
  let rawBuf = "";
  let segBuf = "";
  let tail = "";
  let prevTextTail = "";
  let segmentIndex = 0;
  const logos: { tag: string; body: string }[] = [];
  const counts: string[] = [];
  const rows: HollanderstoresRow[] = [];

  const processSegment = (segment: string) => {
    const { logos: segLogos, detailLinks } = scanSegmentAnchors(segment);
    for (const logo of segLogos) logos.push(logo);
    const segText = beaversText(segment);
    if (segText.length > 0) {
      const combined = prevTextTail ? `${prevTextTail} ${segText}` : segText;
      const minEnd = prevTextTail ? prevTextTail.length + 1 : 0;
      const countRe = /Showing (\d+) Vehicles in Inventory/g;
      let cm: RegExpExecArray | null;
      while ((cm = countRe.exec(combined)) !== null) {
        if (cm.index + cm[0].length > minEnd && cm[1] !== undefined)
          counts.push(cm[1]);
      }
      prevTextTail = detachString(
        combined.length > 64 ? combined.slice(-64) : combined,
      );
    }
    if (segmentIndex > 0) {
      if (rows.length >= HOLLANDERSTORES_MAX_YARD_ROWS)
        throw new Error(
          "Hollander Stores count or tenant destinations do not reconcile",
        );
      rows.push(parseCardSegment(segment, yard, detailLinks));
    }
    segmentIndex++;
  };

  const onClean = (clean: string) => {
    if (!clean.length) return;
    tail = detachString((tail + clean).slice(-64));
    segBuf += clean;
    CARD_SPLIT_RE.lastIndex = 0;
    let lastStart = 0;
    let match: RegExpExecArray | null;
    while ((match = CARD_SPLIT_RE.exec(segBuf)) !== null) {
      processSegment(segBuf.slice(lastStart, match.index));
      lastStart = match.index + match[0].length;
    }
    if (lastStart > 0) segBuf = detachString(segBuf.slice(lastStart));
  };

  const drainRaw = (final: boolean) => {
    while (rawBuf.length > 0) {
      if (rawMode === "normal") {
        const match = RAW_OPEN_RE.exec(rawBuf);
        if (match && match.index !== undefined) {
          // If `<script` or `<style` reaches the end of a non-final chunk, wait
          // for the next character to confirm the word boundary.
          const end = match.index + match[0].length;
          if (!final && match[0] !== "<!--" && end === rawBuf.length) {
            if (match.index > 0) {
              onClean(rawBuf.slice(0, match.index));
              rawBuf = rawBuf.slice(match.index);
            }
            return;
          }
          if (match.index > 0) onClean(rawBuf.slice(0, match.index));
          rawBuf = rawBuf.slice(end);
          const token = match[0].toLowerCase();
          rawMode =
            token === "<!--"
              ? "comment"
              : token === "<script"
                ? "script-open"
                : "style-open";
          continue;
        }
        if (final) {
          onClean(rawBuf);
          rawBuf = "";
          return;
        }
        const holdFrom = rawBuf.lastIndexOf("<");
        if (holdFrom >= 0 && rawBuf.length - holdFrom <= 8) {
          if (holdFrom > 0) {
            onClean(rawBuf.slice(0, holdFrom));
            rawBuf = rawBuf.slice(holdFrom);
          }
          return;
        }
        onClean(rawBuf);
        rawBuf = "";
        return;
      }
      if (rawMode === "comment") {
        const close = rawBuf.indexOf("-->");
        if (close >= 0) {
          rawBuf = rawBuf.slice(close + 3);
          rawMode = "normal";
          continue;
        }
        if (final)
          throw new Error("Unclosed inventory comment or raw-text element");
        rawBuf = rawBuf.length > 2 ? rawBuf.slice(-2) : rawBuf;
        return;
      }
      if (rawMode === "script-open" || rawMode === "style-open") {
        const close = rawBuf.indexOf(">");
        if (close >= 0) {
          rawBuf = rawBuf.slice(close + 1);
          rawMode = rawMode === "script-open" ? "script-body" : "style-body";
          continue;
        }
        if (final)
          throw new Error("Unclosed inventory comment or raw-text element");
        rawBuf = "";
        return;
      }
      const closeRe =
        rawMode === "script-body" ? SCRIPT_CLOSE_RE : STYLE_CLOSE_RE;
      const close = closeRe.exec(rawBuf);
      if (close && close.index !== undefined) {
        rawBuf = rawBuf.slice(close.index + close[0].length);
        rawMode = "normal";
        continue;
      }
      if (final)
        throw new Error("Unclosed inventory comment or raw-text element");
      const lastLt = rawBuf.lastIndexOf("<");
      if (lastLt >= 0 && RAW_END_PARTIAL_RE.test(rawBuf.slice(lastLt))) {
        rawBuf = rawBuf.slice(lastLt);
      } else {
        rawBuf = "";
      }
      return;
    }
  };

  return {
    write(chunk: string) {
      if (!chunk.length) return;
      rawBuf += chunk;
      drainRaw(false);
    },
    finish(): HollanderstoresRosterSlice {
      drainRaw(true);
      if (rawMode !== "normal")
        throw new Error("Unclosed inventory comment or raw-text element");
      processSegment(segBuf);
      segBuf = "";
      if (!/<\/html\s*>\s*$/i.test(tail))
        throw new Error("Hollander Stores document is truncated");
      if (
        logos.length !== 1 ||
        beaversText(logos[0]?.body ?? "") !== yard.logo ||
        counts.length !== 1
      )
        throw new Error(
          "Hollander Stores yard identity or published count changed",
        );
      return validateRoster(yard, Number(counts[0]), rows, null);
    },
  };
}

export function parseHollanderstoresRoster(
  raw: string,
  yard: HollanderstoresYard,
  pageNumber = 1,
): HollanderstoresRosterSlice {
  if (!yard || Buffer.byteLength(raw) > hollanderstoresBodyLimit(yard.code))
    throw new Error("Hollander Stores tenant or body bound changed");
  if (!hollanderstoresUsesPaging(yard)) {
    if (pageNumber !== 1)
      throw new Error("Hollander Stores card view cannot be paged");
    const parser = createHollanderstoresCardStreamParser(yard);
    const step = 256 * 1024;
    for (let offset = 0; offset < raw.length; offset += step) {
      parser.write(raw.slice(offset, offset + step));
    }
    return parser.finish();
  }
  const html = stripInventoryRawText(raw);
  if (!/<\/html\s*>\s*$/i.test(html))
    throw new Error("Hollander Stores document is truncated");
  const logos = beaversElements(html, "a").filter(({ tag }) =>
    beaversClass(tag, "hpdcLogo"),
  );
  const counts = [
    ...beaversText(html).matchAll(/Showing (\d+) Vehicles in Inventory/g),
  ];
  if (
    logos.length !== 1 ||
    beaversText(logos[0]?.body ?? "") !== yard.logo ||
    counts.length !== 1
  )
    throw new Error(
      "Hollander Stores yard identity or published count changed",
    );
  const total = Number(counts[0]?.[1]);
  const tables = beaversElements(html, "table").filter(({ tag }) =>
    beaversClass(tag, "table"),
  );
  if (tables.length !== 1)
    throw new Error("Hollander Stores paged inventory table changed");
  const table = tables[0]?.body ?? "";
  const bodies = beaversElements(table, "tbody");
  const footers = beaversElements(table, "tfoot");
  if (bodies.length !== 1 || footers.length !== 1)
    throw new Error("Hollander Stores paging regions changed");
  const rows = beaversElements(bodies[0]?.body ?? "", "tr").map(({ body }) => {
    const cells = beaversElements(body, "td");
    const links = beaversElements(cells[7]?.body ?? "", "a");
    if (cells.length !== 8 || links.length !== 1)
      throw new Error("Hollander Stores list columns changed");
    return {
      displayYear: beaversText(cells[0]?.body ?? ""),
      // This view has no make column. Decode only valid VINs, never infer from its model code.
      make: null,
      model: beaversText(cells[1]?.body ?? ""),
      stock: beaversText(cells[2]?.body ?? ""),
      vin: beaversText(cells[5]?.body ?? ""),
      url: new URL(
        inventoryHtmlAttribute(links[0]?.tag ?? "", "href") ?? "",
        yard.websiteUrl,
      ).href,
    };
  });
  const last = Math.ceil(total / 20);
  const footer = footers[0]?.body ?? "";
  const current = beaversText(
    footer.replace(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi, ""),
  );
  const destinations = beaversElements(footer, "a").map(({ tag }) =>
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
    (pageNumber === last &&
      destinations.some((href) => Number(href?.split("=")[1]) > pageNumber))
  )
    throw new Error(
      "Hollander Stores list page position, count or next destination changed",
    );
  return validateRoster(
    yard,
    total,
    rows,
    pageNumber < last ? pageNumber + 1 : null,
  );
}

function validateRoster(
  yard: HollanderstoresYard,
  total: number,
  input: unknown,
  nextPage: number | null,
) {
  const rows = z
    .array(HollanderstoresRowSchema)
    .min(1)
    .max(HOLLANDERSTORES_MAX_YARD_ROWS)
    .parse(input);
  if (
    !Number.isSafeInteger(total) ||
    total < 1 ||
    total > HOLLANDERSTORES_MAX_YARD_ROWS ||
    (!hollanderstoresUsesPaging(yard) && rows.length !== total) ||
    rows.some((row) => !hollanderstoresDestination(row.url, yard)) ||
    new Set(rows.map((row) => row.url)).size !== rows.length
  )
    throw new Error(
      "Hollander Stores count or tenant destinations do not reconcile",
    );
  return { yard: yard.code, total, rows, nextPage };
}

export function parseHollanderstoresPage(
  raw: string,
  yardIndex: number,
): HollanderstoresPage {
  const yard = HOLLANDERSTORES_YARDS[yardIndex];
  if (!yard) throw new Error("Hollander Stores tenant changed");
  const { nextPage, ...page } = parseHollanderstoresRoster(raw, yard);
  if (nextPage !== null)
    throw new Error("Hollander Stores roster needs more list pages");
  return HollanderstoresPageSchema.parse(page);
}
