import { z } from "zod";
import {
  HollanderstoresRowSchema,
  type HollanderstoresPage,
} from "./hollanderstores-parser";
import {
  HOLLANDERSTORES_YARDS,
  hollanderstoresUsesPaging,
  hollanderstoresPageCount,
  hollanderstoresDestination,
} from "./hollanderstores-yard-metadata";
import { hollanderstoresVin } from "./hollanderstores-vin";
// Pure JS corruption checksum so workflow-side cursor imports need no Node modules.
import {
  inventoryCheckpointFingerprint as checksum,
  inventoryCheckpointJsonFingerprint,
} from "./inventory-checkpoint-fingerprint";

import {
  HOLLANDERSTORES_MAX_CURSOR_BYTES,
  HOLLANDERSTORES_MAX_REQUESTS,
  HOLLANDERSTORES_MAX_ROWS,
  HOLLANDERSTORES_MAX_YARD_ROWS,
} from "./hollanderstores-limits";
export { HOLLANDERSTORES_MAX_CURSOR_BYTES } from "./hollanderstores-limits";
const yardCount = HOLLANDERSTORES_YARDS.length;
const scope = checksum([
  HOLLANDERSTORES_YARDS,
  "card-or-paged-list/blank-make-vpic/check-digit/bounded-census-v3",
]);
const DISPLAY_YEAR_RE = /^'\d{2}$/;
const POSITIVE_INT_RE = /^[1-9][0-9]*$/;
const VALID_VIN_KEY_RE = /^[A-HJ-NPR-Z0-9]{17}$/;
const ROW_KEYS = new Set([
  "displayYear",
  "make",
  "model",
  "vin",
  "stock",
  "url",
  "imageUrl",
]);
const PAGE_KEYS = new Set(["yard", "total", "rows"]);
const YARD_URL_PREFIXES = HOLLANDERSTORES_YARDS.map(
  (yard) =>
    `${new URL(yard.websiteUrl).origin}/VehicleDealerShowParts/${yard.tenant}/`,
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validatePagesInPlace(value: unknown): value is HollanderstoresPage[] {
  if (!Array.isArray(value) || value.length > yardCount) return false;
  const seenUrls = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    const page: unknown = value[i];
    const expectedYard = HOLLANDERSTORES_YARDS[i];
    const prefix = YARD_URL_PREFIXES[i];
    if (!expectedYard || !prefix || !isPlainObject(page)) return false;
    for (const key in page) {
      if (Object.hasOwn(page, key) && !PAGE_KEYS.has(key)) return false;
    }
    const { yard, total, rows } = page;
    if (
      yard !== expectedYard.code ||
      typeof total !== "number" ||
      !Number.isSafeInteger(total) ||
      total < 1 ||
      total > HOLLANDERSTORES_MAX_YARD_ROWS ||
      !Array.isArray(rows) ||
      rows.length !== total
    )
      return false;
    seenUrls.clear();
    for (let r = 0; r < rows.length; r++) {
      const row: unknown = rows[r];
      if (!isPlainObject(row)) return false;
      for (const key in row) {
        if (Object.hasOwn(row, key) && !ROW_KEYS.has(key)) return false;
      }
      const { displayYear, make, model, vin, stock, url, imageUrl } = row;
      if (
        typeof displayYear !== "string" ||
        !DISPLAY_YEAR_RE.test(displayYear) ||
        (make !== null && (typeof make !== "string" || make.length > 100)) ||
        typeof model !== "string" ||
        model.length > 100 ||
        typeof vin !== "string" ||
        vin.length > 100 ||
        typeof stock !== "string" ||
        stock.length > 100 ||
        typeof url !== "string" ||
        !url.startsWith(prefix) ||
        !POSITIVE_INT_RE.test(url.slice(prefix.length)) ||
        (imageUrl !== undefined &&
          imageUrl !== null &&
          typeof imageUrl !== "string")
      )
        return false;
      if (seenUrls.has(url)) return false;
      seenUrls.add(url);
    }
  }
  return true;
}

function validateDecodedInPlace(
  value: unknown,
): value is Record<string, string | null> {
  if (!isPlainObject(value)) return false;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (!VALID_VIN_KEY_RE.test(key)) return false;
    const entry = value[key];
    if (entry === null) continue;
    if (typeof entry !== "string") return false;
    const trimmed = entry.trim();
    if (trimmed.length < 1 || trimmed.length > 100 || trimmed !== entry)
      return false;
  }
  return true;
}

const pagesSchema = z.custom<HollanderstoresPage[]>(
  validatePagesInPlace,
  "Hollander Stores complete count or tenant destinations do not reconcile",
);
const decodedSchema = z.custom<Record<string, string | null>>(
  validateDecodedInPlace,
  "Hollander Stores decoded VIN map is invalid",
);
const pendingSchema = z
  .object({
    yard: z.string(),
    total: z.number().int().positive().max(25_000),
    rows: z.array(HollanderstoresRowSchema).min(20).max(25_000),
  })
  .strict();
const common = {
  source: z.literal("hollanderstores"),
  version: z.literal(1),
  scope: z.literal(scope),
  startedAt: z.number().int().nonnegative(),
  previousAcceptedCount: z.number().int().nonnegative().nullable(),
  pages: pagesSchema,
  pending: pendingSchema.nullable(),
  decoded: decodedSchema,
  requests: z.number().int().nonnegative().max(HOLLANDERSTORES_MAX_REQUESTS),
};
/** A yard whose closing census drifted or whose rows failed its quality
 * guard. It publishes nothing this run; its previous inventory stays. */
const preservedSchema = z
  .object({ code: z.string().min(1), reason: z.string().min(1).max(4_000) })
  .strict();
export type HollanderstoresPreservedYard = z.infer<typeof preservedSchema>;
// Absent rather than empty, so checkpoints without preserved yards keep their
// existing wire form and checksum.
const preserved = z.array(preservedSchema).min(1).max(yardCount).optional();
const schema = z.discriminatedUnion("phase", [
  z.object({ ...common, phase: z.literal("opening") }).strict(),
  z.object({ ...common, phase: z.literal("decoding") }).strict(),
  z
    .object({
      ...common,
      phase: z.literal("closing"),
      preserved,
      closed: z
        .number()
        .int()
        .min(0)
        .max(yardCount - 1),
    })
    .strict(),
  z
    .object({
      ...common,
      phase: z.literal("ready"),
      preserved,
      closed: z
        .number()
        .int()
        .refine((value) => value === yardCount),
    })
    .strict(),
  z
    .object({
      ...common,
      phase: z.literal("complete"),
      preserved,
      closed: z
        .number()
        .int()
        .refine((value) => value === yardCount),
    })
    .strict(),
]);
export type HollanderstoresState = z.infer<typeof schema>;
export type HollanderstoresCursor = HollanderstoresState & { checksum: string };
export function hollanderstoresMissing(
  state: Pick<HollanderstoresState, "pages">,
): string[] {
  return [
    ...new Set(
      state.pages.flatMap((page) =>
        page.rows.flatMap((row) => {
          if (row.make?.trim()) return [];
          const vin = hollanderstoresVin(row.vin);
          return vin ? [vin] : [];
        }),
      ),
    ),
  ];
}
/** A checked cursor with its wire JSON. The census is about 19 MiB, so each
 * operation serializes it once and reuses that text. */
interface CheckedCursor {
  cursor: HollanderstoresCursor;
  wire?: string;
}
function check(value: unknown, includeWire = false): CheckedCursor {
  const state = schema.parse(value);
  const needed = hollanderstoresMissing(state),
    decoded = Object.keys(state.decoded);
  const closed = "closed" in state ? state.closed : 0;
  const pending = state.pending;
  const yard =
    HOLLANDERSTORES_YARDS[
      state.phase === "opening" ? state.pages.length : closed
    ];
  const pageRequests = (pages: typeof state.pages) =>
    pages.reduce(
      (sum, page) =>
        sum + hollanderstoresPageCount({ code: page.yard }, page.total),
      0,
    );
  if (
    pending &&
    (!yard ||
      !hollanderstoresUsesPaging(yard) ||
      pending.yard !== yard.code ||
      (state.phase !== "opening" && state.phase !== "closing") ||
      pending.rows.length >= pending.total ||
      pending.rows.length % 20 !== 0 ||
      new Set(pending.rows.map((row) => row.url)).size !==
        pending.rows.length ||
      pending.rows.some((row) => !hollanderstoresDestination(row.url, yard)))
  )
    throw new Error(
      "Hollander Stores checkpoint lost its ordered partial list roster",
    );
  // Closing preserves only yards it already read; completion may add yards
  // that failed their quality guard. Each yard appears once, in yard order.
  const preservedIndexes =
    "preserved" in state && state.preserved
      ? state.preserved.map(({ code }) =>
          HOLLANDERSTORES_YARDS.findIndex((yard) => yard.code === code),
        )
      : [];
  if (
    preservedIndexes.some(
      (index, position) =>
        index < 0 ||
        index >= closed ||
        index <= (preservedIndexes[position - 1] ?? -1),
    )
  )
    throw new Error(
      "Hollander Stores checkpoint lists a preserved yard that is unknown, repeated, out of order or not yet closed. The checkpoint is rejected and published inventory is unchanged; restart the ingestion run.",
    );
  if (
    state.pages.reduce(
      (sum, page) => sum + page.total,
      state.phase === "opening" ? (pending?.total ?? 0) : 0,
    ) > HOLLANDERSTORES_MAX_ROWS ||
    (state.requests === 0 ? state.startedAt !== 0 : state.startedAt <= 0) ||
    state.pages.some(
      (page, index) => page.yard !== HOLLANDERSTORES_YARDS[index]?.code,
    ) ||
    (state.phase === "opening"
      ? state.pages.length >= yardCount || decoded.length !== 0
      : state.pages.length !== yardCount) ||
    decoded.some((vin, index) => vin !== needed[index]) ||
    (decoded.length !== needed.length && decoded.length % 50 !== 0) ||
    (state.phase !== "opening" &&
      state.phase !== "decoding" &&
      decoded.length !== needed.length) ||
    (state.phase === "decoding" && decoded.length === needed.length) ||
    state.requests !==
      pageRequests(state.pages) +
        Math.ceil(decoded.length / 50) +
        pageRequests(state.pages.slice(0, closed)) +
        (pending ? pending.rows.length / 20 : 0)
  )
    throw new Error(
      "Hollander Stores checkpoint lost ordered complete yards, decode batches or closing evidence",
    );
  const json = JSON.stringify(state);
  const sum = inventoryCheckpointJsonFingerprint(json);
  // The strict schema has no checksum key, so appending ,"checksum":"<sum>"
  // before the closing brace matches JSON.stringify({ ...state, checksum: sum }).
  const suffix = `,"checksum":"${sum}"}`;
  const wireBytes = Buffer.byteLength(json) - 1 + Buffer.byteLength(suffix);
  if (wireBytes > HOLLANDERSTORES_MAX_CURSOR_BYTES)
    throw new Error("Hollander Stores checkpoint exceeds 32 MiB");
  const cursor: HollanderstoresCursor = { ...state, checksum: sum };
  return includeWire
    ? { cursor, wire: json.slice(0, -1) + suffix }
    : { cursor };
}
function checkpoint(value: unknown): HollanderstoresCursor {
  return check(value).cursor;
}
function verify(value: unknown, includeWire = false): CheckedCursor {
  const { checksum: expected, ...state } = z
    .object({ checksum: z.string() })
    .passthrough()
    .parse(value);
  const checked = check(state, includeWire);
  if (expected !== checked.cursor.checksum)
    throw new Error(
      "Hollander Stores checkpoint checksum changed; retain the last validated checkpoint",
    );
  return checked;
}
function verifySized(value: unknown, includeWire = false): CheckedCursor {
  if (!isPlainObject(value))
    throw new Error("Hollander Stores checkpoint absent or exceeds 32 MiB");
  return verify(value, includeWire);
}
function parse(value: unknown): HollanderstoresCursor {
  return verifySized(value).cursor;
}
export const HollanderstoresCursor = {
  initial(previousAcceptedCount: number | null = null): HollanderstoresCursor {
    return checkpoint({
      source: "hollanderstores",
      version: 1,
      scope,
      startedAt: 0,
      previousAcceptedCount,
      pages: [],
      pending: null,
      decoded: {},
      requests: 0,
      phase: "opening",
    });
  },
  checkpoint,
  parse,
  fromWire(raw: string): HollanderstoresCursor {
    if (Buffer.byteLength(raw) > HOLLANDERSTORES_MAX_CURSOR_BYTES)
      throw new Error("Hollander Stores wire checkpoint exceeds 32 MiB");
    // The raw size is checked above and check() bounds the re-serialized wire.
    return verify(JSON.parse(raw)).cursor;
  },
  serialize(cursor: HollanderstoresCursor): string {
    const { wire } = verifySized(cursor, true);
    if (wire === undefined)
      throw new Error("Hollander Stores checkpoint serialization failed");
    return wire;
  },
} as const;
