import { recordBuyerEvent } from "../../telemetry/record-buyer-event.ts";
import { Search } from "lucide-react";
import { useState } from "react";
import {
  hasFiniteCoordinates,
  LOCATION_PREFERENCE_STORAGE_KEY,
  parseStoredLocationPreference,
} from "../map/map-location.ts";
import { SearchUrl } from "@junkyard-index/search/url";
import { primary } from "./buttons.ts";

const nearby = "/search?arrivalWindow%5B%5D=7d&radius=50";

function savedNearby() {
  try {
    const saved = parseStoredLocationPreference(
      window.localStorage.getItem(LOCATION_PREFERENCE_STORAGE_KEY) ?? "",
    );

    if (saved?.mode === "zip" && hasFiniteCoordinates(saved)) {
      return SearchUrl.format("/search", {
        arrivalWindow: "7d",
        radius: 50,
        area: saved,
        yardTypes: ["self_service"],
      });
    }
  } catch {
    // Storage may be disabled. The default link keeps the search location picker available.
  }

  return nearby;
}

const QUICK_SEARCHES = [
  "Honda Civic",
  "Ford F-150",
  "Toyota Tacoma",
  "BMW 3 Series",
  "Jeep Cherokee",
] as const;

export function HomeSearchHero() {
  const [query, setQuery] = useState("");

  return (
    <div className="w-full min-w-0">
      <form
        action="/search"
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          const value = query.trim();
          recordBuyerEvent({
            event: "landing_search_submitted",
            properties: { source_page: "home", query_length: value.length, submit_source: "typed" },
          });
          window.location.assign(value ? "/search?q=" + encodeURIComponent(value) : "/search");
        }}
      >
        <label htmlFor="home-search" className="sr-only">
          Search by year, make, model, or VIN
        </label>
        <div className="has-[input:focus-visible]:outline-focus flex h-14 min-w-0 items-stretch has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-3 has-[input:focus-visible]:outline-solid">
          <div className="border-rule-strong bg-paper-3 flex min-w-0 flex-1 items-center gap-2 border border-r-0 px-3">
            <Search className="text-ink-3 hidden size-5 shrink-0 sm:block" aria-hidden="true" />
            <input
              id="home-search"
              name="q"
              type="search"
              role="searchbox"
              inputMode="search"
              enterKeyHint="search"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="Try “2008 Honda Civic”, “F-150”, or a 17-digit VIN"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="placeholder:text-ink-3 text-ink h-full min-w-0 flex-1 border-0 bg-transparent px-1 text-base outline-none [&::-webkit-search-cancel-button]:hidden"
            />
          </div>
          <button
            type="submit"
            className={primary + " h-auto px-5 text-base font-semibold sm:px-8"}
          >
            Search
          </button>
        </div>
      </form>
      <div className="mt-3.5 flex flex-wrap items-center gap-2">
        <a
          href={nearby}
          onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            const href = savedNearby();

            if (href !== nearby) {
              event.preventDefault();
              window.location.assign(href);
            }
          }}
          className="board-step border-signal text-signal hover:bg-paper-2 inline-flex min-h-9 items-center border px-3 py-1.5 text-sm font-semibold"
        >
          New near me
        </a>
        <span className="text-ink-3 hidden text-xs sm:inline" aria-hidden="true">
          Popular:
        </span>
        {QUICK_SEARCHES.map((term) => (
          <a
            key={term}
            href={"/search?q=" + encodeURIComponent(term)}
            className="board-step border-rule bg-paper-2 text-ink-2 hover:border-rule-strong hover:text-ink inline-flex min-h-9 items-center border px-3 py-1.5 text-sm font-medium"
          >
            {term}
          </a>
        ))}
      </div>
    </div>
  );
}
