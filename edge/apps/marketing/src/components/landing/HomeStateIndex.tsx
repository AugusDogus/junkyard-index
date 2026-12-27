import { count } from "../../content/inventory-format.ts";
import type { CommonModelLink } from "../../content/make-catalog.ts";
import { Card } from "../ui/card.tsx";

const inlineLinkClassName =
  "text-foreground font-medium underline underline-offset-4 hover:opacity-80";

/**
 * Every state hub and chain hub as a plain link. The yard directory above is
 * virtualized, so its server HTML holds only a few yards; these lists are how
 * crawlers get from the homepage to every state and chain and, from there,
 * every yard.
 */
export function HomeStateIndex({
  regions,
  chains,
  topYards = [],
  topModels = [],
}: {
  regions: readonly { name: string; href: string; yards: number }[];
  /** Brands with more than one yard, largest first. */
  chains: readonly { name: string; href: string; yards: number }[];
  /** Largest active yards by live inventory, for direct homepage crawl paths. */
  topYards?: readonly { name: string; place: string; href: string; vehicles: number }[];
  /** Most common indexable models in stock, for direct visitor and crawler access. */
  topModels?: readonly CommonModelLink[];
}) {
  return (
    <section
      aria-labelledby="home-states-title"
      className="shell border-border flex flex-col gap-10 border-t py-14 sm:py-20"
    >
      <div className="flex flex-col gap-5">
        <div className="flex flex-col gap-1.5">
          <h2 id="home-states-title" className="text-2xl font-semibold tracking-tight sm:text-3xl">
            Junkyards by state
          </h2>
          <p className="text-muted-foreground text-sm leading-relaxed sm:text-base">
            Every yard we track, with its full inventory. See{" "}
            <a href="/junkyards" className={inlineLinkClassName}>
              all junkyards
            </a>
            ,{" "}
            <a href="/chains" className={inlineLinkClassName}>
              yards by chain
            </a>
            , or{" "}
            <a href="/cars" className={inlineLinkClassName}>
              cars by make and model
            </a>
            .
          </p>
        </div>
        <Card className="gap-0 p-2">
          <ul className="grid grid-cols-2 gap-0.5 sm:grid-cols-3 lg:grid-cols-4">
            {regions.map(({ name, href, yards }) => (
              <li key={href}>
                <a
                  href={href}
                  className="hover:bg-muted flex items-center justify-between gap-2 rounded-lg px-3 py-2 transition-colors"
                >
                  <span className="truncate text-sm font-medium">{name}</span>
                  <span className="text-muted-foreground shrink-0 text-xs whitespace-nowrap tabular-nums">
                    {count(yards)}
                    {yards === 1 ? " yard" : " yards"}
                  </span>
                </a>
              </li>
            ))}
          </ul>
        </Card>
      </div>
      {chains.length > 0 && (
        <div className="flex flex-col gap-4">
          <h3 id="home-chains-title" className="text-lg font-semibold tracking-tight sm:text-xl">
            Junkyards by chain
          </h3>
          <Card className="gap-0 p-2">
            <ul
              aria-labelledby="home-chains-title"
              className="grid grid-cols-1 gap-0.5 sm:grid-cols-2 lg:grid-cols-3"
            >
              {chains.map((chain) => (
                <li key={chain.href}>
                  <a
                    href={chain.href}
                    className="hover:bg-muted flex items-center justify-between gap-3 rounded-lg px-3 py-2 transition-colors"
                  >
                    <span className="truncate text-sm font-medium">{chain.name} inventory</span>
                    <span className="text-muted-foreground shrink-0 text-xs whitespace-nowrap tabular-nums">
                      {count(chain.yards)} yards
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          </Card>
        </div>
      )}
      {topModels.length > 0 && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
            <h3
              id="home-top-models-title"
              className="text-lg font-semibold tracking-tight sm:text-xl"
            >
              Most common cars
            </h3>
            <a href="/cars" className={`text-sm ${inlineLinkClassName}`}>
              All makes and models
            </a>
          </div>
          <Card className="gap-0 p-2">
            <ul
              aria-labelledby="home-top-models-title"
              className="grid grid-cols-1 gap-0.5 sm:grid-cols-2 lg:grid-cols-3"
            >
              {topModels.map((model) => (
                <li key={model.href}>
                  <a
                    href={model.href}
                    className="hover:bg-muted flex items-center justify-between gap-3 rounded-lg px-3 py-2 transition-colors"
                  >
                    <span className="truncate text-sm font-medium">{model.title}</span>
                    <span className="text-muted-foreground shrink-0 text-xs whitespace-nowrap tabular-nums">
                      {count(model.count)} {model.count === 1 ? "vehicle" : "vehicles"}
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          </Card>
        </div>
      )}
      {topYards.length > 0 && (
        <div className="flex flex-col gap-4">
          <h3 id="home-top-yards-title" className="text-lg font-semibold tracking-tight sm:text-xl">
            Largest salvage yards
          </h3>
          <Card className="gap-0 p-2">
            <ul
              aria-labelledby="home-top-yards-title"
              className="grid grid-cols-1 gap-0.5 sm:grid-cols-2 lg:grid-cols-3"
            >
              {topYards.map((yard) => (
                <li key={yard.href}>
                  <a
                    href={yard.href}
                    className="hover:bg-muted flex items-center justify-between gap-3 rounded-lg px-3 py-2 transition-colors"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium">{yard.name}</span>
                      <span className="text-muted-foreground block truncate text-xs">
                        {yard.place}
                      </span>
                    </span>
                    <span className="text-muted-foreground shrink-0 text-xs whitespace-nowrap tabular-nums">
                      {count(yard.vehicles)} {yard.vehicles === 1 ? "vehicle" : "vehicles"}
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          </Card>
        </div>
      )}
    </section>
  );
}
