export interface CsvParseOptions {
  readonly requireTrailingNewline?: boolean | undefined;
  readonly trimCells?: boolean | undefined;
  readonly skipEmptyLines?: boolean | undefined;
  readonly maxRecordChars?: number | undefined;
  readonly maxRows?: number | undefined;
}

/**
 * Strict RFC-4180 CSV parser (zero external dependencies).
 * Supports UTF-8 BOM, quoted fields, doubled-quote escapes (`""`), embedded
 * newlines inside quoted cells, CRLF/LF endings, and uniform column counts.
 */
export function parseCsvRows(
  raw: string,
  options?: CsvParseOptions,
): readonly (readonly string[])[] {
  if (options?.requireTrailingNewline === true && !raw.endsWith("\n")) {
    throw new Error("CSV response is missing its terminating newline (possible truncation).");
  }

  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const maxRecordChars = options?.maxRecordChars ?? 64 * 1024;
  const maxRows = options?.maxRows ?? 25_000;
  const trimCells = options?.trimCells === true;
  const skipEmptyLines = options?.skipEmptyLines === true;

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStart = true;
  let recordChars = 0;

  const pushCell = () => {
    row.push(trimCells ? field.trim() : field);
    field = "";
    fieldStart = true;
  };

  const pushRow = () => {
    if (skipEmptyLines && row.length === 1 && (row[0] ?? "").trim().length === 0) {
      row = [];
      recordChars = 0;

      return;
    }

    const expectedCols = rows[0]?.length;

    if (expectedCols !== undefined && row.length !== expectedCols) {
      throw new Error(
        `CSV row ${rows.length + 1} has ${row.length} columns; expected ${expectedCols}.`,
      );
    }

    rows.push(row);

    if (rows.length > maxRows + 1) {
      throw new Error(`CSV row count exceeds bound (${maxRows}).`);
    }

    row = [];
    recordChars = 0;
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    recordChars += 1;

    if (recordChars > maxRecordChars) {
      throw new Error(`CSV record exceeds ${maxRecordChars} character bound.`);
    }

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
          recordChars += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }

      continue;
    }

    if (fieldStart && ch === '"') {
      inQuotes = true;
      fieldStart = false;
      continue;
    }

    if (ch === ",") {
      pushCell();
      continue;
    }

    if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1;
      pushCell();
      pushRow();
      continue;
    }

    if (ch === "\n") {
      pushCell();
      pushRow();
      continue;
    }

    field += ch;
    fieldStart = false;
  }

  if (inQuotes) {
    throw new Error("CSV contains an unterminated quoted field.");
  }

  if (row.length > 0 || field.length > 0) {
    pushCell();
    pushRow();
  }

  return rows;
}

export interface CsvObjectOptions<TKey extends string> extends CsvParseOptions {
  readonly requiredHeaders: readonly TKey[];
  readonly optionalHeaders?: readonly string[] | undefined;
  readonly trimHeaders?: boolean | undefined;
  readonly requireUniqueHeaders?: boolean | undefined;
  readonly minRows?: number | undefined;
}

export function parseCsvObjects<TKey extends string>(
  raw: string,
  options: CsvObjectOptions<TKey>,
): readonly Readonly<Record<string, string>>[] {
  const rows = parseCsvRows(raw, options);
  const headerRow = rows[0];

  if (headerRow === undefined || rows.length < 1 + (options.minRows ?? 1)) {
    throw new Error("CSV export lacks header or minimum data rows.");
  }

  const headers = options.trimHeaders ? headerRow.map((h) => h.trim()) : [...headerRow];
  const colIndex = new Map<string, number>();

  for (const key of options.requiredHeaders) {
    const matches: number[] = [];

    for (let i = 0; i < headers.length; i += 1) {
      if (headers[i] === key) matches.push(i);
    }

    if (options.requireUniqueHeaders !== false && matches.length !== 1) {
      throw new Error(
        `CSV requires exactly one ${JSON.stringify(key)} column (found ${matches.length}).`,
      );
    }

    const first = matches[0];

    if (first === undefined) {
      throw new Error(`CSV is missing required column ${JSON.stringify(key)}.`);
    }

    colIndex.set(key, first);
  }

  for (const opt of options.optionalHeaders ?? []) {
    const idx = headers.indexOf(opt);

    if (idx >= 0 && !colIndex.has(opt)) colIndex.set(opt, idx);
  }

  const allCols = [...colIndex.entries()];
  const out: Record<string, string>[] = [];

  for (let r = 1; r < rows.length; r += 1) {
    const row = rows[r];

    if (row === undefined) continue;
    const obj: Record<string, string> = {};

    for (const [name, idx] of allCols) {
      obj[name] = row[idx] ?? "";
    }

    out.push(obj);
  }

  return out;
}

export function parseIsoCalendarDate(raw: string): string | null {
  const day = /^(\d{4}-\d{2}-\d{2})$/u.exec(raw.trim())?.[1];

  if (day === undefined) return null;
  const date = new Date(`${day}T00:00:00.000Z`);

  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === day
    ? date.toISOString()
    : null;
}

export function parseIsoTimestampDateOnly(raw: string): string | null {
  const day = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/u.exec(raw.trim())?.[1];

  if (day === undefined) return null;

  return parseIsoCalendarDate(day);
}

export function parseUsSlashDateIsoDay(raw: string): string | null {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(raw.trim());

  if (m === null) return null;
  const month = m[1]?.padStart(2, "0");
  const day = m[2]?.padStart(2, "0");
  const year = m[3];

  if (month === undefined || day === undefined || year === undefined) return null;
  const iso = `${year}-${month}-${day}`;
  const parsed = new Date(`${iso}T00:00:00Z`);

  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === iso
    ? iso
    : null;
}

const UNUSABLE_TEXT_RE = /^(?:unknown|other|n\/?a|null|none|undefined|[-?]+)$/iu;

export function isUsableFieldText(value: string): boolean {
  const trimmed = value.trim();

  return trimmed.length > 0 && /[A-Z0-9]/iu.test(trimmed) && !UNUSABLE_TEXT_RE.test(trimmed);
}

export function parseValidVehicleYear(raw: string, maxYear = 2100): number | null {
  const trimmed = raw.trim();

  if (!/^\d{4}$/u.test(trimmed)) return null;
  const year = Number(trimmed);

  return year >= 1886 && year <= maxYear ? year : null;
}
