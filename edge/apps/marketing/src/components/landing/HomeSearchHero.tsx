import { MapPin, Search } from "lucide-react";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";

const nearby = "/search?arrivalWindow%5B%5D=7d&radius=50";

const QUICK_SEARCHES = [
  { label: "Civic", query: "Honda Civic" },
  { label: "F-150", query: "Ford F-150" },
  { label: "Tacoma", query: "Toyota Tacoma" },
  { label: "E46", query: "BMW 3 Series" },
] as const;

/** Static markup: a plain search form, which search-hero.ts adds telemetry to. */
export function HomeSearchHero() {
  return (
    <div className="flex w-full min-w-0 flex-col gap-3">
      <form action="/search" role="search" className="flex w-full items-center gap-2">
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
          data-nearby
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
