import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import { DAY_MS, DORMANT_YARD_PAGE_DAYS } from "@junkyard-index/inventory/yard-freshness";
import { YardPage } from "@junkyard-index/inventory/yard-page";
import { YardPathRedirect } from "@junkyard-index/inventory/yard-path-redirect";
import { renderYardView, type LocalYardBounty } from "@junkyard-index/marketing/yard-view";
import { Clock, Effect, Option } from "effect";
import { HttpServerResponse } from "effect/http";
import { createRecentOpenBounties, matchOpenBountiesForYard } from "./bounties/yard-match.ts";
import { bodyTypesOf } from "./stand-ins.ts";
import type { StoredYardContext } from "./yard/stored-context.ts";
import { createYardSnapshots, type SnapshotReader } from "./yard-snapshots/reader.ts";

/** What an isolate keeps between requests: finished values, never a read in progress. */
export const createYardPageMemory = () => ({
  snapshots: createYardSnapshots(),
  recentOpenBounties: createRecentOpenBounties(),
});

const isolateMemory = createYardPageMemory();

/** A hidden yard's page keeps its address and loses its cars. Null once it is too old to show. */
function whileHidden(
  context: typeof StoredYardContext.Type,
  now: number,
): typeof StoredYardContext.Type | null {
  const { yard, checkedAt } = context;
  const sinceAt = checkedAt ?? yard.check?.at ?? yard.publishedAt;

  if (sinceAt === null || now - sinceAt > DORMANT_YARD_PAGE_DAYS * DAY_MS) return null;

  return {
    ...context,
    yard: {
      ...yard,
      count: 0,
      dormant: { kind: "unconfirmed", since: new Date(sinceAt).toISOString() },
    },
  };
}

/**
 * Renders a yard page from the current snapshot. The index is read once, and every other object
 * is one it names, so a publish that lands during the read cannot mix with it.
 */
export const readYardPage = Effect.fnUntraced(function* (
  reader: SnapshotReader,
  path: string,
  route: NonNullable<ReturnType<typeof YardDetailRoute.parse>>,
  mode: "canonical" | "redirect-metadata" = "canonical",
  { snapshots, recentOpenBounties }: ReturnType<typeof createYardPageMemory> = isolateMemory,
) {
  const index = yield* snapshots.readIndex(reader);
  const renamedTo = index.yards[route.yard] ? undefined : index.redirects[route.yard];
  const activeRoute = renamedTo ? YardPathRedirect.rewrite(route, renamedTo) : route;
  const entry = index.yards[activeRoute.yard];

  if (!entry) return HttpServerResponse.empty({ status: 404 });

  if (!entry.content) return HttpServerResponse.empty({ status: 503 });
  const readCars = snapshots.readCars(reader, entry.content.cars);

  // An unknown make costs no car list. Every other read starts at once.
  const [taxonomy, stored, listedCars] = yield* Effect.all(
    [
      snapshots.readTaxonomy(reader, index.taxonomy),
      snapshots.readContext(reader, entry.content.context),
      activeRoute.filter.kind === "yard" ? readCars : Effect.succeed(null),
    ],
    { concurrency: 3 },
  );

  const resolved = YardDetailRoute.resolve(activeRoute, taxonomy);

  if (renamedTo && mode === "canonical")
    return resolved
      ? HttpServerResponse.empty({ status: 308, headers: { location: resolved.canonical } })
      : HttpServerResponse.empty({ status: 404 });

  const now = yield* Clock.currentTimeMillis;

  const listed = entry.hidden ? whileHidden(stored, now) : stored;

  if (!listed) return HttpServerResponse.empty({ status: 404 });

  if (!resolved) return HttpServerResponse.empty({ status: 404 });

  const redirecting = path !== resolved.canonical;

  if (redirecting && mode !== "redirect-metadata")
    return HttpServerResponse.empty({ status: 308, headers: { location: resolved.canonical } });

  const { rows, bodyClasses } = listedCars ?? (yield* readCars);

  // Its context was written while it was hidden, and it is not any more.
  const context =
    !entry.hidden && listed.yard.dormant?.kind === "unconfirmed" && rows.length > 0
      ? { ...listed, yard: { ...listed.yard, count: rows.length, dormant: null } }
      : listed;

  const model = YardPage.document(
    context,
    activeRoute,
    taxonomy,
    rows,
    now,
    "https://junkyardindex.com",
  );

  if (redirecting) {
    // A known alias still redirects when its canonical page has no inventory.
    // The incumbent uses the site-wide head for that redirect.
    const metadata = model
      ? {
          title: model.title,
          description: model.description,
          canonical: model.canonical,
          noIndexFollow: model.noIndexFollow,
        }
      : null;

    return yield* HttpServerResponse.json(metadata, {
      status: 308,
      headers: { location: resolved.canonical, "cache-control": "private, no-store" },
    });
  }

  // A yard whose URL just changed and could not be stored yet still has its last version, written
  // for the former address. The page exists, so a 404 would drop it from Google.
  if (!model)
    return HttpServerResponse.empty({
      status: listed.yard.path.href === activeRoute.yard ? 404 : 503,
    });

  let localBounties: readonly LocalYardBounty[] = [];

  if (!context.yard.dormant) {
    const candidates = yield* recentOpenBounties(now);

    if (Option.isSome(candidates)) {
      localBounties = matchOpenBountiesForYard(
        { lat: context.yard.lat, lng: context.yard.lng },
        rows,
        candidates.value,
      );
    }
  }

  const bodyTypes = bodyTypesOf(model.page.vehicles, ({ vin }) => bodyClasses.get(vin));

  const { html, drawings } = yield* Effect.try(() =>
    renderYardView(model, localBounties, bodyTypes),
  );

  return yield* HttpServerResponse.json(
    {
      title: model.title,
      description: model.description,
      canonical: model.canonical,
      noIndexFollow: model.noIndexFollow,
      html,
      ...(drawings ? { drawings } : undefined),
    },
    { headers: { "cache-control": "private, no-store" } },
  );
});
