import { recordBuyerEvent } from "../../telemetry/record-buyer-event.ts";
import { MapPin, Search } from "lucide-react";
import { useState } from "react";
import {
  hasFiniteCoordinates,
  LOCATION_PREFERENCE_STORAGE_KEY,
  parseStoredLocationPreference,
} from "../map/map-location.ts";
import { SearchUrl } from "@junkyard-index/search/url";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";

const nearby = "/search?arrivalWindow%5B%5D=7d&radius=50";

const QUICK_SEARCHES = [
  { label: "Civic", query: "Honda Civic" },
  { label: "F-150", query: "Ford F-150" },
  { label: "Tacoma", query: "Toyota Tacoma" },
  { label: "E46", query: "BMW 3 Series" },
] as const;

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
    <div className="flex w-full min-w-0 flex-col gap-3">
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
        className="flex w-full items-center gap-2"
      >
        <label htmlFor="home-search" className="sr-only">
          Search by year, make, model, or VIN
        </label>
        <div className="relative min-w-0 flex-1">
          <Search
            className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2"
            aria-hidden="true"
          />
          <Input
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
            className="h-11 bg-card pl-9 text-base shadow-xs md:text-sm [&::-webkit-search-cancel-button]:hidden"
          />
        </div>
        <Button type="submit" size="lg" className="h-11 px-5">
          Search
        </Button>
      </form>
      <div className="text-muted-foreground flex flex-wrap items-center justify-center gap-1.5 text-xs">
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
          className="bg-card text-foreground hover:bg-muted inline-flex h-7 items-center gap-1.5 rounded-full border px-3 font-medium shadow-xs transition-colors"
        >
          <MapPin aria-hidden="true" className="size-3.5" />
          New near me
        </a>
        <span className="ml-1.5">Try</span>
        {QUICK_SEARCHES.map((item) => (
          <a
            key={item.query}
            href={"/search?q=" + encodeURIComponent(item.query)}
            className="bg-secondary text-secondary-foreground hover:bg-secondary/70 inline-flex h-7 items-center rounded-full px-3 font-medium transition-colors"
          >
            {item.label}
          </a>
        ))}
      </div>
    </div>
  );
}
