import { z } from "zod";
import { dutchersHash } from "./dutchers-html";
import {
  DUTCHERS_SOURCE,
  DutchersPageSchema,
  type DutchersPage,
} from "./dutchers-parser";
import { DutchersScopeSchema } from "./dutchers-scope";
import { dutchersRoster, dutchersSnapshot } from "./dutchers-snapshot";
import { HtpStoreCensus } from "./heavytruckparts-store-census";
import {
  DUTCHERS_MAX_PAGES,
  DUTCHERS_PAGE_SIZE,
  DUTCHERS_SCOPE,
  DUTCHERS_STORE,
  DUTCHERS_YARD,
} from "./dutchers-yard-metadata";

const scopeKey = dutchersHash({
  version: 1,
  yard: DUTCHERS_YARD,
  native: DUTCHERS_SCOPE,
  store: DUTCHERS_STORE,
  // Unsorted listing plus year slices, since SortBy truncates (2026-12-05).
  protocol: "unsorted-listing-year-slices-open-close-scope-quarantine",
});
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const base = {
  source: z.literal("dutchers"),
  version: z.literal(1),
  scopeKey: z.literal(scopeKey),
  startedAt: z.number().int().min(0),
};
const owned = { ...base, scope: DutchersScopeSchema };
const roster = {
  ...owned,
  total: z
    .number()
    .int()
    .min(1)
    .max(DUTCHERS_MAX_PAGES * DUTCHERS_PAGE_SIZE),
};
const pages = z.array(DutchersPageSchema).max(DUTCHERS_MAX_PAGES * 2);
const closed = { ...roster, opening: pages, closing: pages };
const schema = z.discriminatedUnion("phase", [
  z.object({ ...base, phase: z.literal("scope-opening") }).strict(),
  z.object({ ...owned, phase: z.literal("store-opening") }).strict(),
  z.object({ ...roster, phase: z.literal("opening"), pages }).strict(),
  z
    .object({ ...roster, phase: z.literal("closing"), opening: pages, pages })
    .strict(),
  z.object({ ...closed, phase: z.literal("store-closing") }).strict(),
  z.object({ ...closed, phase: z.literal("scope-closing") }).strict(),
  z.object({ ...base, phase: z.literal("complete") }).strict(),
]);
export type DutchersState = z.infer<typeof schema>;
export type DutchersCursor = DutchersState & { checksum: string };

/** The next native page of a census, from its pages' own pagination. */
export function dutchersPageControl(pages: readonly DutchersPage[]) {
  const control = HtpStoreCensus.next(pages, DUTCHERS_SOURCE);
  if (!control)
    throw new Error("Dutcher checkpoint has no next native catalog control");
  return control;
}
function prefix(values: readonly DutchersPage[]) {
  dutchersPageControl(values);
}
function checkpoint(input: DutchersState): DutchersCursor {
  const { checksum: _prior, ...rest } = z
    .object({ checksum: hash.optional() })
    .passthrough()
    .parse(input);
  void _prior;
  const state = schema.parse(rest);
  if (state.phase === "opening" || state.phase === "closing")
    prefix(state.pages);
  if (
    state.phase === "closing" ||
    state.phase === "store-closing" ||
    state.phase === "scope-closing"
  ) {
    const opening = dutchersRoster(state.opening);
    dutchersSnapshot(opening, state.scope);
    if (state.phase !== "closing") {
      const closing = dutchersRoster(state.closing);
      if (dutchersHash(opening) !== dutchersHash(closing))
        throw new Error(
          "Dutcher closing roster changed item membership or native metadata; no vehicles emitted",
        );
    }
  }
  return { ...state, checksum: dutchersHash(state) };
}
export const DutchersCursor = {
  initial: (): DutchersCursor =>
    checkpoint({
      source: "dutchers",
      version: 1,
      scopeKey,
      startedAt: 0,
      phase: "scope-opening",
    }),
  checkpoint,
  parse(input: unknown): DutchersCursor {
    if (Buffer.byteLength(JSON.stringify(input) ?? "") > 8 * 1024 * 1024)
      throw new Error("Dutcher checkpoint exceeds 8 MiB");
    const { checksum, ...rest } = z
      .object({ checksum: hash })
      .passthrough()
      .parse(input);
    const cursor = checkpoint(schema.parse(rest));
    if (checksum !== cursor.checksum)
      throw new Error(
        "Dutcher checkpoint checksum changed; preserve the last validated checkpoint",
      );
    return cursor;
  },
} as const;
export const DutchersCursorSchema = z
  .unknown()
  .transform((input, context): DutchersCursor => {
    try {
      return DutchersCursor.parse(input);
    } catch (cause) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          cause instanceof Error ? cause.message : "Invalid Dutcher checkpoint",
      });
      return z.NEVER;
    }
  });
