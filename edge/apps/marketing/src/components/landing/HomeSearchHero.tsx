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
          window.dispatchEvent(
            new CustomEvent("analytics:capture", {
              detail: {
                event: "landing_search_submitted",
                properties: {
                  source_page: "home",
                  query: value,
                  query_length: value.length,
                  submit_source: "typed",
                },
              },
            }),
          );
          window.location.assign(value ? "/search?q=" + encodeURIComponent(value) : "/search");
        }}
      >
        <label htmlFor="home-search" className="sr-only">
          Search by year, make, model, or VIN
        </label>
        <div className="has-[input:focus-visible]:outline-focus flex h-12 min-w-0 items-stretch has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-3 has-[input:focus-visible]:outline-solid">
          <div className="border-rule-strong bg-paper-3 flex min-w-0 flex-1 items-center gap-1 border border-r-0 px-1">
            <Search
              className="text-ink-2 ml-2 hidden size-5 shrink-0 sm:block"
              aria-hidden="true"
            />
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
              placeholder="Year, make, model or VIN"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="placeholder:text-ink-3 h-10 min-w-0 flex-1 border-0 bg-transparent px-2 text-base outline-none [&::-webkit-search-cancel-button]:hidden"
            />
          </div>
          <button type="submit" className={primary + " h-auto px-3 sm:px-6"}>
            Search
          </button>
        </div>
      </form>
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1">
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
          className="text-signal inline-flex min-h-11 items-center font-medium underline underline-offset-4"
        >
          New near me
        </a>
        <span className="text-ink-2 text-sm text-pretty">
          This week’s arrivals within 50 miles. Choose a ZIP or use your saved location.
        </span>
      </div>
    </div>
  );
}
