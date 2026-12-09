import { z } from "zod";
import {
  HTP_SUPPLIERS,
  type HtpSupplier,
  htpStoreUrl,
} from "./heavytruckparts-yard-metadata";
import {
  HtpCensusDrift,
  htpNextTarget,
  htpPageSchema,
  htpRoster,
  type HtpPage,
} from "./heavytruckparts-census";
import { htpStoreSource } from "./heavytruckparts-catalog";
import { HtpStoreCensus } from "./heavytruckparts-store-census";
// Pure corruption check, safe for Workflow cursor imports.
import { inventoryCheckpointFingerprint as hash } from "./inventory-checkpoint-fingerprint";

export const HTP_MAX_CURSOR_BYTES = 8 * 1024 * 1024;
// v4: opening and closing censuses of the unsorted listing plus year slices,
// since SortBy truncates (2026-12-05).
const scope = hash([
  HTP_SUPPLIERS,
  "salvage-only-unsorted-listing-year-slices-open-close-v4",
]);
/** Pages one census of one supplier may read. */
const MAX_PAGES = 160;
const totalSchema = z.number().int().min(1).max(2000);
const pagesSchema = z.array(z.unknown()).max(MAX_PAGES);
const censusSchema = z
  .object({
    code: z.string(),
    total: totalSchema,
    opening: pagesSchema,
    closing: pagesSchema,
  })
  .strict();
const common = {
  source: z.literal("heavytruckparts"),
  version: z.literal(1),
  scope: z.literal(scope),
  startedAt: z.number().int().nonnegative(),
  requests: z.number().int().min(0).max(512),
  bytes: z
    .number()
    .int()
    .min(0)
    .max(512 * 2 * 1024 * 1024),
  previousAcceptedCount: z.number().int().nonnegative().nullable(),
  completed: z.array(censusSchema).max(20),
};
const schema = z.discriminatedUnion("phase", [
  z.object({ ...common, phase: z.literal("store-opening") }).strict(),
  z
    .object({
      ...common,
      phase: z.literal("census"),
      total: totalSchema,
      pages: pagesSchema,
    })
    .strict(),
  z
    .object({
      ...common,
      phase: z.literal("closing"),
      total: totalSchema,
      opening: pagesSchema,
      pages: pagesSchema,
    })
    .strict(),
  z
    .object({
      ...common,
      phase: z.literal("store-closing"),
      total: totalSchema,
      opening: pagesSchema,
      closing: pagesSchema,
    })
    .strict(),
  z.object({ ...common, phase: z.literal("ready") }).strict(),
  z.object({ ...common, phase: z.literal("complete") }).strict(),
]);
export type HtpCensus = {
  code: string;
  total: number;
  opening: HtpPage[];
  closing: HtpPage[];
};
type State = z.infer<typeof schema>;
// Keep the discriminated union explicit when replacing boundary-unknown pages.
type Parsed =
  | (Omit<Extract<State, { phase: "census" }>, "completed" | "pages"> & {
      completed: HtpCensus[];
      pages: HtpPage[];
    })
  | (Omit<
      Extract<State, { phase: "closing" }>,
      "completed" | "opening" | "pages"
    > & { completed: HtpCensus[]; opening: HtpPage[]; pages: HtpPage[] })
  | (Omit<
      Extract<State, { phase: "store-closing" }>,
      "completed" | "opening" | "closing"
    > & { completed: HtpCensus[]; opening: HtpPage[]; closing: HtpPage[] })
  | (Omit<
      Exclude<State, { phase: "census" | "closing" | "store-closing" }>,
      "completed"
    > & { completed: HtpCensus[] });
export type HtpCursor = Parsed & { checksum: string };
function supplier(index: number): HtpSupplier {
  const s = HTP_SUPPLIERS[index];
  if (!s) throw new Error("HTP checkpoint exceeds configured supplier order");
  return s;
}
/**
 * A supplier's census pages, in the exact order the census reads them;
 * `complete` also requires the census to reconcile.
 */
function parsePages(
  raw: readonly unknown[],
  s: HtpSupplier,
  complete: boolean,
): HtpPage[] {
  const pages = raw.map((p) => htpPageSchema(s).parse(p));
  if (complete) htpRoster(s, pages);
  else if (!htpNextTarget(s, pages))
    throw new Error(`HTP ${s.code} census frontier is already exhausted`);
  return pages;
}
/**
 * Both complete censuses of a supplier, which must hold the same items with
 * the same details, compared as sets sorted by item. Turnover between them
 * is drift, so the day retries.
 */
export function htpClosedCensuses(
  s: HtpSupplier,
  rawOpening: readonly unknown[],
  rawClosing: readonly unknown[],
) {
  const opening = parsePages(rawOpening, s, true),
    closing = parsePages(rawClosing, s, true);
  if (
    JSON.stringify(htpRoster(s, opening)) !==
    JSON.stringify(htpRoster(s, closing))
  )
    throw new HtpCensusDrift(
      `HTP ${s.code} closing census holds different items than the opening census`,
    );
  return { opening, closing };
}
function checkpoint(input: unknown): HtpCursor {
  const state = schema.parse(input);
  const completed = state.completed.map((c, i) => {
    const s = supplier(i);
    if (c.code !== s.code)
      throw new Error("HTP checkpoint changed supplier order");
    return { ...c, ...htpClosedCensuses(s, c.opening, c.closing) };
  });
  let parsed: Parsed,
    requests = completed.reduce(
      (sum, c) => sum + 2 + c.opening.length + c.closing.length,
      0,
    );
  if (state.phase === "census") {
    const pages = parsePages(state.pages, supplier(completed.length), false);
    parsed = { ...state, completed, pages };
    requests += 1 + pages.length;
  } else if (state.phase === "closing") {
    const s = supplier(completed.length);
    const opening = parsePages(state.opening, s, true),
      pages = parsePages(state.pages, s, false);
    parsed = { ...state, completed, opening, pages };
    requests += 1 + opening.length + pages.length;
  } else if (state.phase === "store-closing") {
    const closed = htpClosedCensuses(
      supplier(completed.length),
      state.opening,
      state.closing,
    );
    parsed = { ...state, completed, ...closed };
    requests += 1 + closed.opening.length + closed.closing.length;
  } else {
    parsed = { ...state, completed };
    if (
      state.phase === "ready" || state.phase === "complete"
        ? completed.length !== HTP_SUPPLIERS.length
        : completed.length >= HTP_SUPPLIERS.length
    )
      throw new Error("HTP terminal evidence lost a supplier");
  }
  if (
    requests !== state.requests ||
    (requests === 0
      ? state.bytes !== 0 || state.startedAt !== 0
      : state.bytes < requests ||
        state.bytes > requests * 2 * 1024 * 1024 ||
        state.startedAt <= 0)
  )
    throw new Error("HTP checkpoint request/byte accounting changed");
  const result = { ...parsed, checksum: hash(parsed) };
  if (
    new TextEncoder().encode(JSON.stringify(result)).byteLength >
    HTP_MAX_CURSOR_BYTES
  )
    throw new Error("HTP checkpoint exceeds 8 MiB");
  return result;
}
function parse(input: unknown): HtpCursor {
  const { checksum, ...state } = z
    .object({ checksum: z.string() })
    .passthrough()
    .parse(input);
  const checked = checkpoint(state);
  if (checksum !== checked.checksum)
    throw new Error("HTP checkpoint checksum changed; retain prior inventory");
  return checked;
}
export const HeavytruckpartsCursor = {
  initial: (previousAcceptedCount: number | null = null): HtpCursor =>
    checkpoint({
      source: "heavytruckparts",
      version: 1,
      scope,
      startedAt: 0,
      requests: 0,
      bytes: 0,
      previousAcceptedCount,
      completed: [],
      phase: "store-opening",
    }),
  checkpoint,
  parse,
  fromWire(raw: string): HtpCursor {
    if (new TextEncoder().encode(raw).byteLength > HTP_MAX_CURSOR_BYTES)
      throw new Error("HTP wire checkpoint exceeds 8 MiB");
    return parse(JSON.parse(raw));
  },
  serialize: (cursor: HtpCursor) => JSON.stringify(parse(cursor)),
  nextUrl(cursor: HtpCursor): string {
    const s = supplier(cursor.completed.length);
    if (cursor.phase === "census" || cursor.phase === "closing") {
      const next = htpNextTarget(s, cursor.pages);
      if (!next) throw new Error("HTP census frontier exhausted");
      return HtpStoreCensus.url(htpStoreSource(s), next);
    }
    if (cursor.phase === "store-opening" || cursor.phase === "store-closing")
      return htpStoreUrl(s);
    throw new Error("HTP terminal checkpoint cannot fetch");
  },
} as const;
