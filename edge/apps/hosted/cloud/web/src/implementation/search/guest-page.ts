import { SearchCard } from "@junkyard-index/inventory/search-card";
import { createIsomorphicFn, getGlobalStartContext } from "@tanstack/react-start";
import { Atom } from "effect/reactivity";
import { Effect, Option, Schema } from "effect";

const BadQuery = Schema.Struct({ message: Schema.NonEmptyString.check(Schema.isMaxLength(512)) });

const Viewer = Schema.Literals(["guest", "unconfirmed", "free", "lite", "full"]);

const FilterRecoveryKind = Schema.Literals([
  "radius",
  "arrivalWindow",
  "year",
  "yards",
  "states",
  "sources",
  "colors",
  "trims",
  "engines",
  "transmissions",
  "drivetrains",
  "makes",
  "all",
]);

export const FilterRecovery = Schema.Struct({
  kind: FilterRecoveryKind,
  count: Schema.Int.check(Schema.isGreaterThan(0)),
  clearedQuery: Schema.optionalKey(Schema.String),
});

export type FilterRecovery = typeof FilterRecovery.Type;

const BuyerPage = Schema.Struct({
  viewer: Schema.optionalKey(Viewer),
  nbHits: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  extraFullServiceCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  filterRecovery: Schema.optionalKey(FilterRecovery),
  hits: Schema.Array(SearchCard).check(Schema.isMaxLength(24)),
  /** The drawings this page needs, by name. */
  art: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

export type BuyerPage = Omit<typeof BuyerPage.Type, "viewer"> & {
  readonly viewer: typeof Viewer.Type;
};

export interface InitialSearchPayload {
  readonly queryString: string;
  readonly page: BuyerPage;
}

class GuestSearchUnavailable extends Schema.TaggedError<GuestSearchUnavailable>()(
  "GuestSearchUnavailable",
  {
    reason: Schema.Literals(["request", "parameters", "response"]),
    detail: Schema.optionalKey(Schema.String),
  },
) {}

// Matches the search route's staleTime, so Back and toggling a sort or filter reuse
// results instead of repeating the search.
const SEED_TTL_MS = 300_000;
const MAX_SEEDED_PAGES = 24;

const seededPages = new Map<string, { readonly page: BuyerPage; readonly at: number }>();

// The search page seeds its results again on every render, which must not renew them.
const arrivedAt = new WeakMap<BuyerPage, number>();

// Results from before signing in on this page do not fit the new access.
let accessSince = 0;

export function forgetGuestPages(): void {
  seededPages.clear();
  accessSince = Date.now();
}

const isBrowser = () => "document" in globalThis;

export function seedGuestPage(queryString: string, page: BuyerPage): void {
  if (!isBrowser()) return;

  const at = arrivedAt.get(page) ?? Date.now();
  arrivedAt.set(page, at);

  if (at < accessSince || (seededPages.get(queryString)?.at ?? 0) > at) return;

  const [oldest] = seededPages.entries();

  // Results from before a sign-in or a plan change do not fit the new access.
  if (oldest && oldest[1].page.viewer !== page.viewer) seededPages.clear();
  else if (oldest && seededPages.size >= MAX_SEEDED_PAGES) seededPages.delete(oldest[0]);

  seededPages.delete(queryString);
  seededPages.set(queryString, { page, at });
}

function readSeededPage(queryString: string): BuyerPage | null {
  if (!isBrowser()) return null;

  const entry = seededPages.get(queryString);

  if (!entry || Date.now() - entry.at > SEED_TTL_MS) return null;

  return entry.page;
}

function validateBuyerPage(search: string, result: typeof BuyerPage.Type): BuyerPage | null {
  const page = Number(new URLSearchParams(search).get("page") ?? 0);
  const viewer = result.viewer ?? "guest";

  if (
    (page && viewer !== "lite" && viewer !== "full") ||
    result.hits.length !== Math.min(24, Math.max(0, result.nbHits - 24 * page))
  )
    return null;

  return { ...result, viewer };
}

const searchFetch = createIsomorphicFn()
  .server(() => getGlobalStartContext()?.apiFetch)
  .client(() => globalThis.fetch);

export async function loadInitialSearch(
  queryString: string,
  signal: AbortSignal,
): Promise<InitialSearchPayload | null> {
  const warm = readSeededPage(queryString);

  if (warm) return { queryString, page: warm };

  const apiFetch = searchFetch();

  if (!apiFetch) return null;

  try {
    const response = await apiFetch("/api/dashboard/search" + queryString, {
      signal,
      redirect: "manual",
    });

    if (!response.ok) return null;

    const decoded = Schema.decodeUnknownOption(BuyerPage)(await response.json());

    if (Option.isNone(decoded)) return null;

    const page = validateBuyerPage(queryString, decoded.value);

    if (!page) return null;

    seedGuestPage(queryString, page);

    return { queryString, page };
  } catch {
    return null;
  }
}

export const guestPageAtom = Atom.family((search: string) =>
  Atom.make(
    Effect.gen(function* () {
      const seeded = readSeededPage(search);

      if (seeded) return seeded;

      const response = yield* Effect.tryPromise({
        try: (signal) => fetch("/api/dashboard/search" + search, { signal }),
        catch: () => new GuestSearchUnavailable({ reason: "request" }),
      });

      if (response.status === 400) {
        const text = yield* Effect.tryPromise({
          try: () => response.text(),
          catch: () => new GuestSearchUnavailable({ reason: "parameters" }),
        });

        const parsed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(BadQuery))(
          text,
        ).pipe(Effect.mapError(() => new GuestSearchUnavailable({ reason: "parameters" })));

        return yield* new GuestSearchUnavailable({ reason: "parameters", detail: parsed.message });
      }

      if (!response.ok) return yield* new GuestSearchUnavailable({ reason: "request" });

      const data: unknown = yield* Effect.tryPromise({
        try: () => response.json(),
        catch: () => new GuestSearchUnavailable({ reason: "response" }),
      });

      const decoded = yield* Schema.decodeUnknownEffect(BuyerPage)(data).pipe(
        Effect.mapError(() => new GuestSearchUnavailable({ reason: "response" })),
      );

      const page = validateBuyerPage(search, decoded);

      if (!page) return yield* new GuestSearchUnavailable({ reason: "response" });

      seedGuestPage(search, page);

      return page;
    }),
  ),
);
