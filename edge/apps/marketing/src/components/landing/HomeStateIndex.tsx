import { count } from "../../content/inventory-format.ts";

const inlineLinkClassName =
  "text-ink hover:text-signal underline decoration-1 underline-offset-[0.3em] hover:decoration-2 focus-visible:outline-focus focus-visible:outline-2 focus-visible:outline-solid";

/**
 * Every state hub and chain hub as a plain link. The yard directory above is
 * virtualized, so its server HTML holds only a few yards; these lists are how
 * crawlers get from the homepage to every state and chain and, from there,
 * every yard.
 */
export function HomeStateIndex({
  regions,
  chains,
}: {
  regions: readonly { name: string; href: string; yards: number }[];
  /** Brands with more than one yard, largest first. */
  chains: readonly { name: string; href: string; yards: number }[];
}) {
  return (
    <section aria-labelledby="home-states-title" className="shell py-14 sm:py-18">
      <div className="grid gap-y-2 lg:grid-cols-12 lg:items-end lg:gap-x-8">
        <h2
          id="home-states-title"
          className="text-section leading-[1.06] font-semibold lg:col-span-5"
        >
          Junkyards by state
        </h2>
        <p className="text-ink-2 text-base leading-relaxed lg:col-span-7">
          Every yard we track, with its full inventory. See{" "}
          <a href="/junkyards" className={inlineLinkClassName}>
            all junkyards
          </a>{" "}
          or{" "}
          <a href="/chains" className={inlineLinkClassName}>
            yards by chain
          </a>
          .
        </p>
      </div>
      <ul className="border-rule-strong mt-8 grid grid-cols-2 border-t border-l sm:grid-cols-3 lg:grid-cols-4">
        {regions.map(({ name, href, yards }) => (
          <li key={href} className="border-rule border-r border-b">
            <a
              href={href}
              className="group board-step hover:bg-paper-2 active:bg-paper-2 focus-visible:outline-focus flex items-center justify-between gap-2 px-3 py-2.5 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid"
            >
              <span className="board-step group-hover:text-signal truncate text-sm font-medium sm:text-[0.9375rem]">
                {name}
              </span>
              <span className="text-ink-3 font-mono shrink-0 text-xs whitespace-nowrap tabular-nums">
                {count(yards)}
                {yards === 1 ? " yard" : " yards"}
              </span>
            </a>
          </li>
        ))}
      </ul>
      {chains.length > 0 && (
        <>
          <h3
            id="home-chains-title"
            className="text-title mt-12 leading-[1.1] font-semibold sm:mt-14"
          >
            Junkyards by chain
          </h3>
          <ul
            aria-labelledby="home-chains-title"
            className="border-rule-strong mt-5 grid grid-cols-1 border-t border-l sm:grid-cols-2 lg:grid-cols-3"
          >
            {chains.map((chain) => (
              <li key={chain.href} className="border-rule border-r border-b">
                <a
                  href={chain.href}
                  className="group board-step hover:bg-paper-2 active:bg-paper-2 focus-visible:outline-focus flex items-center justify-between gap-3 px-3.5 py-2.5 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid"
                >
                  <span className="board-step group-hover:text-signal truncate text-sm font-medium sm:text-[0.9375rem]">
                    {chain.name} inventory
                  </span>
                  <span className="text-ink-3 font-mono shrink-0 text-xs whitespace-nowrap tabular-nums">
                    {count(chain.yards)} yards
                  </span>
                </a>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
