import type { SearchBrowse } from "./browse.ts";

function BrowseLinks({
  title,
  id,
  links,
}: {
  readonly title: string;
  readonly id: string;
  readonly links: SearchBrowse["regions"];
}) {
  return (
    <nav aria-labelledby={id}>
      <h3 id={id} className="text-ink-3 text-sm font-medium">
        {title}
      </h3>
      <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-2 text-[0.9375rem]">
        {links.map(({ name, href }) => (
          <li key={href}>
            <a
              href={href}
              className="text-ink hover:text-signal underline decoration-1 underline-offset-[0.3em] hover:decoration-2 focus-visible:outline-focus focus-visible:outline-2 focus-visible:outline-solid"
            >
              {name}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function BrowseIndex({ regions, makes }: SearchBrowse) {
  return (
    <section
      aria-labelledby="search-browse-title"
      className="shell border-rule mt-(--space-2xl) border-t py-12"
    >
      <h2 id="search-browse-title" className="text-section leading-[1.02] font-medium">
        Browse salvage yard inventory
      </h2>
      <p className="text-lead text-ink-2 mt-3 max-w-[56ch] leading-[1.45]">
        Every yard page lists the vehicles it has now. Start from a state or a make.
      </p>
      <div className="mt-8 grid gap-8 lg:grid-cols-2 lg:gap-x-10">
        <BrowseLinks id="search-browse-states" title="By state" links={regions} />
        <BrowseLinks id="search-browse-makes" title="Popular makes" links={makes} />
      </div>
    </section>
  );
}
