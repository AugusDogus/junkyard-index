import { useEffect, useRef } from "react";
import { recordBuyerEvent } from "@junkyard-index/marketing/record-buyer-event";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { Cause, Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { guestPageAtom } from "./guest-page.ts";
import { PaidCards } from "./paid-cards.tsx";
import { VehicleCard } from "./vehicle-card.tsx";

export function GuestResults({
  queryString,
  allYards,
  origin,
  includeAll,
  includeFullService,
  clear,
  signup,
  save,
}: {
  queryString: string;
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
  const terms = new URLSearchParams(queryString).get("q")?.trim() ?? "";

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

  if (AsyncResult.isInitial(result)) return <p role="status">Searching inventory…</p>;

  if (AsyncResult.isFailure(result)) {
    const problem = Option.getOrUndefined(Cause.findErrorOption(result.cause));
    const reason = problem?.reason;

    return (
      <section role="alert">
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
        {reason !== "parameters" && <button onClick={retry}>Try again</button>}
        <a href="/junkyards">Browse yards</a>
      </section>
    );
  }

  const page = result.value;

  const extra = page.extraFullServiceCount ?? 0;

  const fallback =
    extra > 0 && page.nbHits < 3 ? (
      <section>
        <h2>{page.nbHits === 0 ? "No self-service matches" : "Only a few self-service matches"}</h2>
        <p>
          +{extra.toLocaleString("en-US")} more {extra === 1 ? "vehicle" : "vehicles"} at
          full-service yards. They pull the parts for you, so call first.
        </p>
        <button type="button" onClick={includeFullService}>
          Show full-service results
        </button>
      </section>
    ) : null;

  if (!page.nbHits && fallback) return fallback;

  if (!page.nbHits)
    return (
      <section>
        <h2>No vehicles found</h2>
        <p>No vehicles match this search. Try nearby years or remove a search term.</p>
        <button type="button" onClick={clear}>
          Clear filters
        </button>
        {!allYards && (
          <button type="button" onClick={includeAll}>
            Include all yards
          </button>
        )}
        <p>
          <a href={save}>Save this search</a> · <a href="/pricing">Get alerts</a>
        </p>
        <p>
          Missing a salvage yard? <a href="/request-yard">Request it</a>
        </p>
      </section>
    );

  const paid = page.viewer === "lite" || page.viewer === "full" ? page.viewer : null;
  const capped = !paid && page.nbHits > page.hits.length;
  const count = page.nbHits.toLocaleString("en-US");
  const visible = page.hits.length;
  const vehicles = page.nbHits === 1 ? "vehicle" : "vehicles";

  return (
    <section aria-label="Search results">
      {fallback ?? (
        <h2>
          {capped && visible + " of "}
          {count} {vehicles}
        </h2>
      )}
      {!fallback && extra > 0 && (
        <p>
          Also {extra.toLocaleString("en-US")} at full-service yards.{" "}
          <button type="button" onClick={includeFullService}>
            Show them
          </button>
        </p>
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
              <VehicleCard key={card.objectID} card={card} priority={index === 0} origin={origin} />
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
          <p>Want the rest of the results?</p>
          <h3>Upgrade to Lite to see every result.</h3>
          <p>
            Free search shows the first {visible} results. Lite is $3/mo for every result, state,
            yard and power filters and saved searches. Full is $7/mo and adds email and Discord
            alerts when new matches arrive.
          </p>
          {page.viewer === "guest" && <a href={signup}>Create Free Account</a>}{" "}
          <a href="/pricing">See Pricing</a>
        </aside>
      )}
    </section>
  );
}
