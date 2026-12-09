import { z } from "zod";
import { heavyTruckPartsHash } from "./heavytruckparts-html";
import { HtpStoreCensus } from "./heavytruckparts-store-census";
import {
  CSTRUCK_SOURCE,
  CstruckPageSchema,
  parseCstruckPage,
  parseCstruckStore,
  type CstruckPage,
} from "./cstruck-parser";
import { cstruckSnapshot } from "./cstruck-snapshot";
import {
  CSTRUCK_MAX_BYTES,
  CSTRUCK_MAX_CURSOR_BYTES,
  CSTRUCK_MAX_REQUESTS,
  CSTRUCK_STORE,
  CSTRUCK_YARD,
} from "./cstruck-yard-metadata";

const scope = heavyTruckPartsHash([
  CSTRUCK_YARD,
  // v3: unsorted listing plus year slices, since SortBy truncates (2026-12-05).
  "salvage-yard-complete-vehicle-policy-v3-unsorted-listing-year-slices-open-close",
]);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const common = {
  source: z.literal("cstruck"),
  version: z.literal(1),
  scope: z.literal(scope),
  requests: z.number().int().min(0).max(CSTRUCK_MAX_REQUESTS),
  bytes: z
    .number()
    .int()
    .min(0)
    .max(CSTRUCK_MAX_REQUESTS * CSTRUCK_MAX_BYTES),
  startedAt: z.number().int().nonnegative(),
  previousAcceptedCount: z.number().int().nonnegative().nullable(),
};
// An opening and a closing census plus two store reads fit the request bound.
const pages = z.array(CstruckPageSchema).max((CSTRUCK_MAX_REQUESTS - 2) / 2);
const total = z.number().int().min(1).max(375);
const closed = { ...common, total, opening: pages, closing: pages };
const schema = z.discriminatedUnion("phase", [
  z.object({ ...common, phase: z.literal("store-opening") }).strict(),
  z.object({ ...common, total, pages, phase: z.literal("opening") }).strict(),
  z
    .object({
      ...common,
      total,
      opening: pages,
      pages,
      phase: z.literal("closing"),
    })
    .strict(),
  z.object({ ...closed, phase: z.literal("store-closing") }).strict(),
  z.object({ ...closed, phase: z.literal("ready") }).strict(),
  z.object({ ...closed, phase: z.literal("complete") }).strict(),
]);
type State = z.infer<typeof schema>;
export type CstruckCursor = State & { checksum: string };
/** The next native page of a census, or null once it is complete. */
export function cstruckNextTarget(pages: readonly CstruckPage[]) {
  return HtpStoreCensus.next(pages, CSTRUCK_SOURCE);
}
/**
 * The reconciled roster of a complete census (see `HtpStoreCensus`), plus a
 * warning when the store counter lags the listing. The unsorted listing is
 * the authority; the shared heavytruckparts.net counter is a cross-check
 * within `HtpListing.storeTolerance`.
 */
export function cstruckRoster(
  pages: readonly CstruckPage[],
  total: number,
): { records: CstruckPage["records"]; warning: string | null } {
  const { records } = HtpStoreCensus.census(pages, CSTRUCK_SOURCE);
  const { warning } = HtpStoreCensus.extent(pages, total, CSTRUCK_SOURCE);
  return { records, warning };
}
function checkpoint(
  input: unknown,
  previousAcceptedCount?: number | null,
): CstruckCursor {
  const state = schema.parse(input);
  let expected = 0;
  if (state.phase === "opening" || state.phase === "closing") {
    if (!cstruckNextTarget(state.pages))
      throw new Error("C&S checkpoint census already exhausted its frontier");
    expected = 1 + state.pages.length;
  }
  if (state.phase !== "store-opening" && state.phase !== "opening") {
    const { records } = cstruckRoster(state.opening, state.total);
    cstruckSnapshot(records, state.previousAcceptedCount);
    expected += state.phase === "closing" ? state.opening.length : 0;
    if (state.phase !== "closing") {
      // Two complete censuses must hold the same items, compared as sorted
      // sets, never in native page order.
      const closing = cstruckRoster(state.closing, state.total).records;
      if (heavyTruckPartsHash(records) !== heavyTruckPartsHash(closing))
        throw new Error(
          "C&S closing census changed native identity, membership or metadata; no vehicles emitted",
        );
      expected =
        1 +
        state.opening.length +
        state.closing.length +
        (state.phase === "store-closing" ? 0 : 1);
    }
  }
  if (
    state.requests !== expected ||
    (state.requests
      ? state.bytes < state.requests ||
        state.bytes > state.requests * CSTRUCK_MAX_BYTES
      : state.bytes !== 0) ||
    (previousAcceptedCount !== undefined &&
      state.previousAcceptedCount !== previousAcceptedCount)
  )
    throw new Error(
      "C&S checkpoint lost request accounting or prior-count binding",
    );
  const result = { ...state, checksum: heavyTruckPartsHash(state) };
  if (Buffer.byteLength(JSON.stringify(result)) > CSTRUCK_MAX_CURSOR_BYTES)
    throw new Error("C&S checkpoint exceeds 4 MiB");
  return result;
}
function parse(
  input: unknown,
  previousAcceptedCount?: number | null,
): CstruckCursor {
  const raw = JSON.stringify(input);
  if (raw === undefined || Buffer.byteLength(raw) > CSTRUCK_MAX_CURSOR_BYTES)
    throw new Error("C&S checkpoint is absent or exceeds 4 MiB");
  const { checksum, ...state } = z
    .object({ checksum: digest })
    .passthrough()
    .parse(input);
  const checked = checkpoint(state, previousAcceptedCount);
  if (checksum !== checked.checksum)
    throw new Error(
      "C&S checkpoint checksum changed; retain the last validated checkpoint",
    );
  return checked;
}
export function cstruckNextUrl(cursor: CstruckCursor): string {
  if (cursor.phase === "store-opening" || cursor.phase === "store-closing")
    return CSTRUCK_STORE;
  if (cursor.phase === "opening" || cursor.phase === "closing") {
    const next = cstruckNextTarget(cursor.pages);
    if (next) return HtpStoreCensus.url(CSTRUCK_SOURCE, next);
  }
  throw new Error("C&S checkpoint has no next native request");
}
export function cstruckAdvance(
  cursor: CstruckCursor,
  raw: string,
): CstruckCursor {
  const bytes = Buffer.byteLength(raw);
  if (
    !bytes ||
    bytes > CSTRUCK_MAX_BYTES ||
    cursor.requests >= CSTRUCK_MAX_REQUESTS
  )
    throw new Error("C&S physical response or 40-request bound exceeded");
  const { checksum: _checksum, ...state } = cursor;
  void _checksum;
  const next = {
    ...state,
    requests: cursor.requests + 1,
    bytes: cursor.bytes + bytes,
    startedAt: cursor.startedAt || Date.now(),
  };
  switch (next.phase) {
    case "store-opening":
      return checkpoint({
        ...next,
        phase: "opening",
        total: parseCstruckStore(raw),
        pages: [],
      });
    case "opening":
    case "closing": {
      const target = cstruckNextTarget(next.pages);
      if (!target) throw new Error("C&S census frontier is exhausted");
      const pages = [...next.pages, parseCstruckPage(raw, target)];
      if (cstruckNextTarget(pages)) return checkpoint({ ...next, pages });
      const { pages: _pages, ...rest } = next;
      void _pages;
      return checkpoint(
        rest.phase === "opening"
          ? { ...rest, phase: "closing", opening: pages, pages: [] }
          : { ...rest, phase: "store-closing", closing: pages },
      );
    }
    case "store-closing":
      if (parseCstruckStore(raw) !== next.total)
        throw new Error("C&S independent store count changed during census");
      return checkpoint({ ...next, phase: "ready" });
    default:
      throw new Error(
        "C&S ready/complete checkpoints cannot request more pages",
      );
  }
}
export const CstruckCursor = {
  initial: (previousAcceptedCount: number | null = null): CstruckCursor =>
    checkpoint({
      source: "cstruck",
      version: 1,
      scope,
      requests: 0,
      bytes: 0,
      startedAt: 0,
      previousAcceptedCount,
      phase: "store-opening",
    }),
  checkpoint,
  parse,
  fromWire(raw: string): CstruckCursor {
    if (Buffer.byteLength(raw) > CSTRUCK_MAX_CURSOR_BYTES)
      throw new Error("C&S serialized checkpoint exceeds 4 MiB");
    const value: unknown = JSON.parse(raw);
    return parse(value);
  },
  serialize: (cursor: CstruckCursor) => JSON.stringify(parse(cursor)),
  complete(cursor: CstruckCursor): CstruckCursor {
    if (cursor.phase !== "ready")
      throw new Error(
        "C&S completion requires actual opening and closing proofs",
      );
    const { checksum: _checksum, ...state } = cursor;
    void _checksum;
    return checkpoint({ ...state, phase: "complete" });
  },
} as const;
