import { CloudOff, SearchX } from "lucide-react";
import { useEffect, useRef } from "react";
import { recordBuyerEvent } from "@junkyard-index/marketing/record-buyer-event";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { Cause, Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { guestPageAtom, type BuyerPage } from "./guest-page.ts";
import { PaidCards } from "./paid-cards.tsx";
import { VehicleCard } from "./vehicle-card.tsx";

function ResultsSkeleton() {
  return (
    <div
      className="guest-cards guest-cards-skeleton"
      aria-busy="true"
      aria-label="Loading vehicles"
    >
      {Array.from({ length: 6 }, (_, index) => (
        <div key={index} className="guest-card">
          <div className="guest-photo">
            <span aria-hidden="true" className="guest-photo-shimmer" />
          </div>
          <div className="guest-card-body">
            <div className="bg-muted h-5 w-3/4 animate-pulse rounded-md" />
            <div className="bg-muted h-3.5 w-1/2 animate-pulse rounded-md" />
            <div className="bg-muted h-24 w-full animate-pulse rounded-md" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function GuestResults({
  queryString,
  initialPage,
  allYards,
  origin,
  includeAll,
  includeFullService,
  clear,
  signup,
  save,
}: {
  queryString: string;
  initialPage?: BuyerPage | null;
  allYards: boolean;
  origin: { lat: number; lng: number } | null;
  includeAll(): void;
  includeFullService(): void;
  clear(): void;
  signup: string;
  save: string;
}) {
  const atom = guestPageAtom(queryString);
  const result = useAtomValue(atom);
  const retry = useAtomRefresh(atom);
  const lastTracked = useRef("");
  const lastPageRef = useRef<BuyerPage | null>(initialPage ?? null);
  const terms = new URLSearchParams(queryString).get("q")?.trim() ?? "";

  if (AsyncResult.isSuccess(result)) {
    lastPageRef.current = result.value;
  } else if (initialPage) {
    lastPageRef.current = initialPage;
  }

  const resolvedPage = AsyncResult.isSuccess(result)
    ? result.value
    : (initialPage ?? (AsyncResult.isInitial(result) ? lastPageRef.current : null));

  const updating = AsyncResult.isInitial(result) && !initialPage && lastPageRef.current !== null;

  const reportedCount =
    AsyncResult.isSuccess(result) && !result.waiting ? result.value.nbHits : undefined;

  useEffect(() => {
    if (!terms || reportedCount === undefined || lastTracked.current === terms) return;
    lastTracked.current = terms;
    recordBuyerEvent(
      reportedCount === 0
        ? { event: "search_empty", properties: { query_length: terms.length, result_count: 0 } }
        : {
            event: "search_completed",
            properties: { query_length: terms.length, result_count: reportedCount },
          },
    );
  }, [terms, reportedCount]);

  if (AsyncResult.isFailure(result)) {
    const problem = Option.getOrUndefined(Cause.findErrorOption(result.cause));
    const reason = problem?.reason;

    return (
      <section role="alert" className="guest-results-empty">
        <span className="guest-empty-icon" aria-hidden="true">
          <CloudOff />
        </span>
        <h2>
          {reason === "parameters"
            ? "This search could not be run"
            : "Search is temporarily unavailable"}
        </h2>
        <p>
          {reason === "parameters"
            ? (problem?.detail ?? "Check the search terms and filters, then try again.")
            : "Your filters are preserved. Try the search again in a moment."}
        </p>
        <div className="guest-empty-actions">
          {reason !== "parameters" && (
            <button type="button" onClick={retry}>
              Try again
            </button>
          )}
          <a href="/junkyards">Browse yards</a>
        </div>
      </section>
    );
  }

  if (!resolvedPage) return <ResultsSkeleton />;

  const page = resolvedPage;

  const extra = page.extraFullServiceCount ?? 0;

  const fallback =
    extra > 0 && page.nbHits < 3 ? (
      <section className="guest-results-fallback">
        <h2>{page.nbHits === 0 ? "No self-service matches" : "Only a few self-service matches"}</h2>
        <p>
          +{extra.toLocaleString("en-US")} more {extra === 1 ? "vehicle" : "vehicles"} at
          full-service yards. They pull the parts for you, so call first.
        </p>
        <div className="guest-empty-actions">
          <button type="button" onClick={includeFullService}>
            Show full-service results
          </button>
        </div>
      </section>
    ) : null;

  if (!page.nbHits && fallback) return fallback;

  if (!page.nbHits)
    return (
      <section className="guest-results-empty">
        <span className="guest-empty-icon" aria-hidden="true">
          <SearchX />
        </span>
        <h2>No vehicles found</h2>
        <p>No vehicles match this search. Try nearby years or remove a search term.</p>
        <div className="guest-empty-actions">
          <button type="button" onClick={clear}>
            Clear filters
          </button>
          {!allYards && (
            <button type="button" onClick={includeAll}>
              Include all yards
            </button>
          )}
        </div>
        <p className="guest-empty-links">
          <a href={save}>Save this search</a>
          <a href="/pricing">Get alerts</a>
          <span>
            Missing a salvage yard? <a href="/request-yard">Request it</a>
          </span>
        </p>
      </section>
    );

  const paid = page.viewer === "lite" || page.viewer === "full" ? page.viewer : null;
  const capped = !paid && page.nbHits > page.hits.length;
  const count = page.nbHits.toLocaleString("en-US");
  const visible = page.hits.length;
  const remaining = Math.max(0, page.nbHits - visible);
  const vehicles = page.nbHits === 1 ? "vehicle" : "vehicles";

  return (
    <section
      aria-label="Search results"
      aria-busy={updating || undefined}
      className={updating ? "guest-results-updating" : undefined}
    >
      {fallback ?? (
        <div className="guest-results-header">
          <h2>
            {capped && visible + " of "}
            {count} {vehicles}
          </h2>
          {extra > 0 && (
            <p className="guest-results-extra">
              Also {extra.toLocaleString("en-US")} at full-service yards.{" "}
              <button type="button" onClick={includeFullService}>
                Show them
              </button>
            </p>
          )}
        </div>
      )}
      {paid ? (
        <PaidCards
          key={page.viewer + queryString}
          first={page}
          viewer={paid}
          query={queryString}
          origin={origin}
        />
      ) : (
        <>
          <div className="guest-cards">
            {page.hits.map((card, index) => (
              <VehicleCard key={card.objectID} card={card} priority={index < 3} origin={origin} />
            ))}
          </div>
          <p className="guest-summary">
            {capped && "Showing " + visible + " of "}
            {count} vehicles
          </p>
        </>
      )}
      {capped && page.viewer === "unconfirmed" && (
        <aside className="guest-upgrade">
          <h3>Your plan could not be confirmed.</h3>
          <p>
            Showing the first {visible} results until it is. Refresh this page to retry and see
            every result on your plan.
          </p>
        </aside>
      )}
      {capped && page.viewer !== "unconfirmed" && (
        <aside className="guest-upgrade">
          <p className="guest-upgrade-eyebrow">
            {remaining.toLocaleString("en-US")} more {remaining === 1 ? "vehicle" : "vehicles"} not
            shown
          </p>
          <h3>Upgrade to Lite to see every result.</h3>
          <p>
            Free search shows the first {visible} results. Lite is $3/mo for every result, state,
            yard and power filters and saved searches. Full is $7/mo and adds email and Discord
            alerts when new matches arrive.
          </p>
          <div className="guest-upgrade-actions">
            <a className="guest-btn-primary" href="/pricing">
              See Pricing
            </a>
            {page.viewer === "guest" && <a href={signup}>Create Free Account</a>}
          </div>
        </aside>
      )}
    </section>
  );
}
