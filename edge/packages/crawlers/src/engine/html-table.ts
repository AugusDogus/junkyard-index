import { Parser } from "htmlparser2";

export interface HtmlTableCell {
  readonly text: string;
  readonly hrefs: readonly string[];
  readonly srcs: readonly string[];
  readonly colspan: number;
}

export type HtmlTableRow = Readonly<Record<string, HtmlTableCell>>;

export interface HtmlTableMalformedRow {
  readonly cells: readonly HtmlTableCell[];
  readonly expectedColumns: number;
  readonly isFullWidthNotice: boolean;
}

export interface HtmlTableResult {
  readonly complete: boolean;
  readonly headers: readonly string[];
  readonly rows: readonly HtmlTableRow[];
  readonly malformedRows: readonly HtmlTableMalformedRow[];
  readonly emptyNotice: string | null;
}

export interface SelectOptionsResult {
  readonly complete: boolean;
  readonly options: readonly string[];
}

export interface ReadHtmlTableOptions {
  /**
   * Required header names (case-insensitive, whitespace-collapsed). Pass a
   * string for an exact header name or a non-empty array of aliases where the
   * first entry is the canonical key placed on every returned row.
   */
  readonly requiredHeaders: readonly (string | readonly string[])[];
  /** Optional exact `id` attribute a candidate `<table>` must carry. */
  readonly id?: string | undefined;
  /** When true, return null unless exactly one table matches. */
  readonly requireUnique?: boolean | undefined;
}

interface MutableCell {
  readonly isHeader: boolean;
  readonly colspan: number;
  readonly textParts: string[];
  readonly hrefs: string[];
  readonly srcs: string[];
}

interface MutableRow {
  readonly cells: MutableCell[];
}

interface ParsedTable {
  readonly id: string;
  readonly rows: MutableRow[];
  complete: boolean;
}

const IGNORED_TEXT_TAGS = new Set(["script", "style", "noscript", "template"]);

function normalizeSpace(raw: string): string {
  return raw.replace(/\s+/gu, " ").trim();
}

function normalizeHeader(raw: string): string {
  return normalizeSpace(raw).toLowerCase();
}

function parseColspan(raw: string | undefined): number {
  if (raw === undefined) return 1;
  const trimmed = raw.trim();

  if (!/^\d+$/u.test(trimmed)) return 1;

  const value = Number(trimmed);

  return Number.isSafeInteger(value) && value >= 1 ? value : 1;
}

function toPublicCell(cell: MutableCell): HtmlTableCell {
  return {
    text: normalizeSpace(cell.textParts.join("")),
    hrefs: cell.hrefs,
    srcs: cell.srcs,
    colspan: cell.colspan,
  };
}

function resolveHeaderMapping(
  rawHeaders: readonly string[],
  requiredHeaders: readonly (string | readonly string[])[],
): ReadonlyMap<number, string> | null {
  const indexByName = new Map<string, number>();

  for (let i = 0; i < rawHeaders.length; i += 1) {
    const h = rawHeaders[i];

    if (h !== undefined && h.length > 0 && !indexByName.has(h)) {
      indexByName.set(h, i);
    }
  }

  const canonicalByIndex = new Map<number, string>();

  for (let i = 0; i < rawHeaders.length; i += 1) {
    const h = rawHeaders[i];

    if (h !== undefined && h.length > 0) canonicalByIndex.set(i, h);
  }

  for (const requirement of requiredHeaders) {
    const aliases = Array.isArray(requirement) ? requirement : [requirement];
    const normalized = aliases.map(normalizeHeader).filter((a) => a.length > 0);
    const canonical = normalized[0];

    if (canonical === undefined) return null;

    let matchedIndex: number | undefined;

    for (const alias of normalized) {
      const idx = indexByName.get(alias);

      if (idx !== undefined) {
        matchedIndex = idx;
        break;
      }
    }

    if (matchedIndex === undefined) return null;
    canonicalByIndex.set(matchedIndex, canonical);
  }

  return canonicalByIndex;
}

function extractHeaderRowIndex(rows: readonly MutableRow[]): number {
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];

    if (row !== undefined && row.cells.length > 0 && row.cells.every((c) => c.isHeader)) {
      return i;
    }
  }

  return rows.findIndex((r) => r.cells.length > 0);
}

/**
 * Tolerant HTML table reader backed by `htmlparser2`. Finds the first table
 * whose headers match all `requiredHeaders`, maps every well-formed data row
 * by normalized header name (and canonical alias), isolates rows whose cell
 * count or `colspan` disagrees with the header count into `malformedRows`
 * (never silently shifting columns), recognizes a lone full-width notice row
 * as `emptyNotice`, and reports `complete: false` when `</table>` is missing.
 */
export function readHtmlTable(html: string, options: ReadHtmlTableOptions): HtmlTableResult | null {
  const completedTables: ParsedTable[] = [];
  const tableStack: ParsedTable[] = [];
  const rowStack: (MutableRow | null)[] = [];
  const cellStack: (MutableCell | null)[] = [];
  let ignoredDepth = 0;

  const currentCell = (): MutableCell | null => cellStack[cellStack.length - 1] ?? null;

  const parser = new Parser({
    onopentag(name, attribs) {
      const tag = name.toLowerCase();

      if (IGNORED_TEXT_TAGS.has(tag)) {
        ignoredDepth += 1;

        return;
      }

      if (ignoredDepth > 0) return;

      if (tag === "table") {
        tableStack.push({ id: (attribs.id ?? "").trim(), rows: [], complete: false });
        rowStack.push(null);
        cellStack.push(null);

        return;
      }

      const activeTable = tableStack[tableStack.length - 1];

      if (activeTable === undefined) return;

      if (tag === "tr") {
        const row: MutableRow = { cells: [] };
        activeTable.rows.push(row);
        rowStack[rowStack.length - 1] = row;
        cellStack[cellStack.length - 1] = null;

        return;
      }

      if (tag === "th" || tag === "td") {
        let row = rowStack[rowStack.length - 1] ?? null;

        if (row === null) {
          row = { cells: [] };
          activeTable.rows.push(row);
          rowStack[rowStack.length - 1] = row;
        }

        const cell: MutableCell = {
          isHeader: tag === "th",
          colspan: parseColspan(attribs.colspan),
          textParts: [],
          hrefs: [],
          srcs: [],
        };

        row.cells.push(cell);
        cellStack[cellStack.length - 1] = cell;

        return;
      }

      const cell = currentCell();

      if (cell === null) return;

      if (tag === "a" && attribs.href !== undefined) {
        const href = attribs.href.trim();

        if (href.length > 0) cell.hrefs.push(href);
      } else if (tag === "img" && attribs.src !== undefined) {
        const src = attribs.src.trim();

        if (src.length > 0) cell.srcs.push(src);
      } else if (tag === "br") {
        cell.textParts.push(" ");
      }
    },

    ontext(chunk) {
      if (ignoredDepth > 0) return;

      // WHATWG HTML5 13.2.5.7 treats empty end tags (`</>`) as bogus comments
      // that emit no text; htmlparser2 passes a leading `</>` verbatim into
      // `ontext`, whereas escaped `&lt;/&gt;` arrives as separate characters.
      const text = chunk.startsWith("</>") ? chunk.slice(3) : chunk;

      if (text.length === 0) return;

      const cell = currentCell();

      if (cell !== null) cell.textParts.push(text);
    },

    onclosetag(name, isImplied) {
      const tag = name.toLowerCase();

      if (IGNORED_TEXT_TAGS.has(tag)) {
        ignoredDepth = Math.max(0, ignoredDepth - 1);

        return;
      }

      if (ignoredDepth > 0) return;

      if (tag === "th" || tag === "td") {
        if (cellStack.length > 0) cellStack[cellStack.length - 1] = null;

        return;
      }

      if (tag === "tr") {
        if (rowStack.length > 0) rowStack[rowStack.length - 1] = null;

        if (cellStack.length > 0) cellStack[cellStack.length - 1] = null;

        return;
      }

      if (tag === "table") {
        const popped = tableStack.pop();
        rowStack.pop();
        cellStack.pop();

        if (popped !== undefined) {
          popped.complete = !isImplied;
          completedTables.push(popped);
        }
      }
    },
  });

  parser.write(html);
  parser.end();

  const candidates =
    options.id !== undefined
      ? completedTables.filter((table) => table.id === options.id)
      : completedTables;

  if (options.id !== undefined && options.requireUnique === true && candidates.length !== 1) {
    return null;
  }

  let matched: HtmlTableResult | null = null;

  for (const table of candidates) {
    const headerRowIndex = extractHeaderRowIndex(table.rows);

    if (headerRowIndex < 0) continue;

    const headerRow = table.rows[headerRowIndex];

    if (headerRow === undefined) continue;

    const rawHeaders = headerRow.cells.map((c) => normalizeHeader(c.textParts.join("")));
    const canonicalByIndex = resolveHeaderMapping(rawHeaders, options.requiredHeaders);

    if (canonicalByIndex === null) continue;

    const expectedColumns = rawHeaders.length;
    const rows: HtmlTableRow[] = [];
    const rawMalformed: HtmlTableMalformedRow[] = [];

    for (let r = headerRowIndex + 1; r < table.rows.length; r += 1) {
      const dataRow = table.rows[r];

      if (dataRow === undefined || dataRow.cells.length === 0) continue;

      const publicCells = dataRow.cells.map(toPublicCell);

      const aligned =
        publicCells.length === expectedColumns && publicCells.every((c) => c.colspan === 1);

      if (!aligned) {
        const firstCell = publicCells[0];

        rawMalformed.push({
          cells: publicCells,
          expectedColumns,
          isFullWidthNotice:
            publicCells.length === 1 &&
            firstCell !== undefined &&
            firstCell.colspan >= expectedColumns,
        });
        continue;
      }

      const entries: [string, HtmlTableCell][] = [];

      for (let c = 0; c < publicCells.length; c += 1) {
        const key = canonicalByIndex.get(c);
        const cell = publicCells[c];

        if (key !== undefined && cell !== undefined) entries.push([key, cell]);
      }

      if (entries.length > 0) rows.push(Object.fromEntries(entries));
    }

    const loneNotice =
      rows.length === 0 && rawMalformed.length === 1 && rawMalformed[0]?.isFullWidthNotice === true
        ? (rawMalformed[0].cells[0]?.text ?? "")
        : null;

    const result: HtmlTableResult = {
      complete: table.complete,
      headers: rawHeaders,
      rows,
      malformedRows: loneNotice !== null ? [] : rawMalformed,
      emptyNotice: loneNotice,
    };

    if (options.requireUnique !== true) return result;

    if (matched !== null) return null;

    matched = result;
  }

  return matched;
}

/**
 * Extracts non-empty `<option value="...">` values from the first `<select>`
 * matching `selectName` (case-insensitive), preserving order and deduplicating.
 * Reports `complete: false` when the closing `</select>` tag is missing.
 */
export function readSelectOptions(html: string, selectName: string): SelectOptionsResult | null {
  const target = selectName.trim().toLowerCase();
  const options: string[] = [];
  const seen = new Set<string>();
  let inTargetSelect = false;
  let foundTarget = false;
  let complete = false;
  let ignoredDepth = 0;

  const parser = new Parser({
    onopentag(name, attribs) {
      const tag = name.toLowerCase();

      if (IGNORED_TEXT_TAGS.has(tag)) {
        ignoredDepth += 1;

        return;
      }

      if (ignoredDepth > 0) return;

      if (
        tag === "select" &&
        !foundTarget &&
        (attribs.name ?? "").trim().toLowerCase() === target
      ) {
        inTargetSelect = true;
        foundTarget = true;

        return;
      }

      if (tag === "option" && inTargetSelect) {
        const val = normalizeSpace(attribs.value ?? "");

        if (val.length > 0 && !seen.has(val)) {
          seen.add(val);
          options.push(val);
        }
      }
    },

    onclosetag(name, isImplied) {
      const tag = name.toLowerCase();

      if (IGNORED_TEXT_TAGS.has(tag)) {
        ignoredDepth = Math.max(0, ignoredDepth - 1);

        return;
      }

      if (tag === "select" && inTargetSelect) {
        inTargetSelect = false;
        complete = !isImplied;
      }
    },
  });

  parser.write(html);
  parser.end();

  return foundTarget ? { complete, options } : null;
}

/** Extracts whitespace-collapsed visible document text via `htmlparser2`. */
export function readHtmlText(html: string): string {
  const parts: string[] = [];
  let ignoredDepth = 0;

  const parser = new Parser({
    onopentag(name) {
      const tag = name.toLowerCase();

      if (IGNORED_TEXT_TAGS.has(tag)) {
        ignoredDepth += 1;
      } else if (ignoredDepth === 0) {
        parts.push(" ");
      }
    },

    ontext(chunk) {
      if (ignoredDepth > 0) return;
      const text = chunk.startsWith("</>") ? chunk.slice(3) : chunk;

      if (text.length > 0) parts.push(text);
    },

    onclosetag(name) {
      const tag = name.toLowerCase();

      if (IGNORED_TEXT_TAGS.has(tag)) {
        ignoredDepth = Math.max(0, ignoredDepth - 1);
      } else if (ignoredDepth === 0) {
        parts.push(" ");
      }
    },
  });

  parser.write(html);
  parser.end();

  return normalizeSpace(parts.join(""));
}
