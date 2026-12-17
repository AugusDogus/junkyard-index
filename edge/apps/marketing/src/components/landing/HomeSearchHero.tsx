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
  { label: "Civic", query: "Honda Civic" },
  { label: "F-150", query: "Ford F-150" },
  { label: "Tacoma", query: "Toyota Tacoma" },
  { label: "BMW E46", query: "BMW 3 Series" },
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
        <div className="border-rule-strong bg-paper-3 shadow-card has-[input:focus-visible]:border-signal flex items-center gap-1.5 rounded-2xl border p-1.5 transition-colors">
          <div className="flex min-w-0 flex-1 items-center gap-2.5 pl-2.5 sm:pl-3.5">
            <Search className="text-ink-3 size-5 shrink-0" aria-hidden="true" />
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
              placeholder="Make, model, year, or VIN..."
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="placeholder:text-ink-3 text-ink h-11 min-w-0 flex-1 border-0 bg-transparent text-base outline-none [&::-webkit-search-cancel-button]:hidden"
            />
          </div>
          <button
            type="submit"
            className={primary + " h-11 rounded-xl px-5 text-sm font-semibold sm:px-7 sm:text-base"}
          >
            Search
          </button>
        </div>
      </form>
      <div className="mt-3.5 flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-sm">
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
          className="text-signal inline-flex items-center font-semibold underline decoration-1 underline-offset-4 hover:decoration-2"
        >
          New near me
        </a>
        <span className="text-ink-3 hidden sm:inline" aria-hidden="true">
          ·
        </span>
        <div className="text-ink-3 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs sm:text-sm">
          <span>Try:</span>
          {QUICK_SEARCHES.map((item) => (
            <a
              key={item.query}
              href={"/search?q=" + encodeURIComponent(item.query)}
              className="text-ink-2 hover:text-ink font-medium underline decoration-transparent underline-offset-4 hover:decoration-current"
            >
              {item.label}
            </a>
          ))}
        </div>
      </div>
    </div>
  );
}
