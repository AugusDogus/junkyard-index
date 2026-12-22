import { renderToStaticMarkup } from "react-dom/server";
import { YardPage } from "@junkyard-index/inventory/yard-page";
import { VehicleRow } from "./VehicleRow.tsx";
import { yardPhoneHref } from "./phone.ts";

type Page = NonNullable<ReturnType<typeof YardPage.document>>;

export interface LocalYardBounty {
  readonly id: string;
  readonly partName: string;
  readonly yearMin: number;
  readonly yearMax: number;
  readonly make: string;
  readonly model: string;
  readonly bountyCents: number;
  readonly shippingCents: number;
  readonly matchKind: "on_lot" | "nearby";
  readonly matchingVehiclesCount: number;
  readonly distanceMiles: number | null;
}

function formatBountyUsd(cents: number): string {
  const dollars = cents / 100;

  return Number.isInteger(dollars)
    ? `$${dollars.toLocaleString("en-US")}`
    : `$${dollars.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function LocalBountiesStrip({ bounties }: { readonly bounties: readonly LocalYardBounty[] }) {
  if (bounties.length === 0) return null;

  const topBountyCents = Math.max(...bounties.map((item) => item.bountyCents));

  const heading =
    bounties.length === 1
      ? `Earn ${formatBountyUsd(topBountyCents)} pulling a part here`
      : `Earn up to ${formatBountyUsd(topBountyCents)} pulling parts here`;

  return (
    <aside
      aria-labelledby="yard-bounties-title"
      className="border-rule-strong bg-paper-3 mt-6 border p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2
          id="yard-bounties-title"
          className="text-ink text-base font-medium leading-snug tabular-nums sm:text-lg"
        >
          {heading}
        </h2>
        <a href="/bounties?action=become-puller" className={link + " text-sm"}>
          Become a puller
        </a>
      </div>
      <ul className="divide-rule mt-3 divide-y border-t border-rule">
        {bounties.map((bounty) => {
          const yearLabel =
            bounty.yearMin === bounty.yearMax
              ? String(bounty.yearMin)
              : `${bounty.yearMin}-${bounty.yearMax}`;

          const matchNote =
            bounty.matchKind === "on_lot"
              ? `${bounty.matchingVehiclesCount} matching ${bounty.matchingVehiclesCount === 1 ? "car" : "cars"} on this lot`
              : bounty.distanceMiles !== null
                ? `${bounty.distanceMiles} mi from buyer`
                : "Local buyer request";

          return (
            <li
              key={bounty.id}
              className="flex flex-col gap-3 py-3 first:pt-3 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0">
                <p className="text-ink text-sm font-medium leading-snug">
                  {yearLabel} {bounty.make} {bounty.model} · {bounty.partName}
                </p>
                <p className="text-ink-2 mt-0.5 text-xs tabular-nums sm:text-sm">
                  <span className="text-ink font-medium">
                    {formatBountyUsd(bounty.bountyCents)}
                  </span>
                  {bounty.shippingCents > 0
                    ? ` + ${formatBountyUsd(bounty.shippingCents)} shipping`
                    : ""}
                  {" · "}
                  {matchNote}
                </p>
              </div>
              <a
                href={`/bounties?bounty=${encodeURIComponent(bounty.id)}`}
                className={
                  contactButton +
                  " h-10 self-start border-signal-fill bg-signal-fill text-signal-ink hover:border-signal-fill-hover hover:bg-signal-fill-hover sm:self-auto"
                }
              >
                Claim this pull
              </a>
            </li>
          );
        })}
      </ul>
    </aside>
  );
}

const link = "board-step text-ink hover:text-signal underline underline-offset-4";

const button =
  "board-step border-rule-strong inline-flex min-h-11 items-center justify-center gap-2 border px-4 font-medium";

const contactButton =
  "board-step inline-flex h-12 shrink-0 items-center justify-center gap-2 border px-4 text-sm font-medium whitespace-nowrap outline-none active:translate-y-px focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-solid focus-visible:outline-focus";

const contactOutline =
  contactButton + " border-rule-strong text-ink hover:border-ink active:bg-paper-2";

const makeChip =
  "board-step border-rule-strong -mt-px -ml-px flex h-11 items-center gap-2 border px-3 text-sm whitespace-nowrap tabular-nums outline-none focus-visible:relative focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-focus sm:h-10";

const serviceLabels = new Map([
  ["Self-service", "Self-service, bring tools"],
  ["Full-service", "Full-service, call first"],
]);

function MapPin() {
  return (
    <svg
      aria-hidden="true"
      className="mt-0.5 size-4 shrink-0"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0" />
      <circle cx="12" cy="10" r="3" />
    </svg>
  );
}

function ExternalArrow() {
  return (
    <svg
      aria-hidden="true"
      className="pointer-events-none size-4 shrink-0"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M7 7h10v10M7 17 17 7" />
    </svg>
  );
}

function Contact({ model: p }: { model: Page }) {
  const y = p.yard,
    phone = yardPhoneHref(y.phone);

  return (
    <div className="sm:border-rule-strong sm:bg-paper-3 sm:border sm:p-6 lg:col-span-5 xl:col-span-4">
      <address className="text-ink flex items-start gap-2.5 text-[0.9375rem] leading-snug not-italic">
        <MapPin />
        {[y.address, y.city + ", " + y.state, y.postalCode].filter(Boolean).join(", ")}
      </address>
      {phone && (
        <a
          href={phone}
          className={
            link + " mt-3 inline-flex min-h-6 items-center gap-2.5 text-[0.9375rem] tabular-nums"
          }
        >
          {y.phone}
        </a>
      )}
      <div className="mt-3 flex flex-wrap gap-3 sm:mt-5">
        <a
          href={y.mapsUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={
            contactButton +
            " border-signal-fill bg-signal-fill text-signal-ink hover:border-signal-fill-hover hover:bg-signal-fill-hover"
          }
        >
          Directions
          <ExternalArrow />
        </a>
        <a
          href={y.appleMapsUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={contactOutline}
        >
          Apple Maps
          <ExternalArrow />
        </a>
        {y.website && (
          <a
            href={y.website.href}
            target="_blank"
            rel="noopener noreferrer"
            className={contactOutline}
          >
            {y.website.kind === "provider" ? "Chain website" : "Yard website"}
            <ExternalArrow />
          </a>
        )}
      </div>
      {p.context.chain && (
        <p className="border-rule text-ink-2 mt-3 border-t pt-3 text-sm">
          <a href={p.context.chain.href} className={link}>
            {p.context.chain.name}, {YardPage.count(p.context.chain.yards)} yards we track
          </a>
        </p>
      )}
    </div>
  );
}

function YardView({
  model: p,
  localBounties,
}: {
  model: Page;
  localBounties: readonly LocalYardBounty[];
}) {
  const y = p.yard,
    v = p.page;

  const heading = p.name ? p.name + " at " + y.headline : y.headline;

  const dormant =
    y.dormant &&
    (y.dormant.kind === "unconfirmed"
      ? "We couldn't confirm this yard's inventory after " +
        YardPage.date(y.dormant.since) +
        ", so none is shown."
      : "The yard has listed no vehicles since " + YardPage.date(y.dormant.since) + ".");

  const activeMake = p.scope.kind === "yard" ? null : p.scope.makeKey;
  const makeSlug = p.base.split("/")[5];
  const updated = y.check?.at ?? (p.stale === null ? p.context.checkedAt : null);

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(p.graph).replaceAll("<", "\\u003c") }}
      />
      <nav aria-label="Breadcrumb" className="mb-6 sm:mb-8">
        <ol className="text-ink-2 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm">
          {p.crumbs.map((c, i) => (
            <li key={c.href} className="flex min-w-0 items-center gap-1.5">
              {i > 0 && (
                <svg
                  aria-hidden="true"
                  className="text-ink-3 size-3.5 shrink-0"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                >
                  <path d="m9 18 6-6-6-6" />
                </svg>
              )}
              {i === p.crumbs.length - 1 ? (
                <span aria-current="page" className="font-medium">
                  {c.name}
                </span>
              ) : (
                <a className={link} href={c.href}>
                  {c.name}
                </a>
              )}
            </li>
          ))}
        </ol>
      </nav>
      <header className="grid gap-x-8 gap-y-8 lg:grid-cols-12 lg:items-start">
        <div className="lg:col-span-7 xl:col-span-8">
          <h1 className="text-display-s leading-[1.02] font-medium text-pretty">{heading}</h1>
          <p className="border-rule-strong bg-paper-2 text-ink mt-3 inline-block border px-2.5 py-1 text-sm font-medium">
            {serviceLabels.get(y.service ?? "") ?? y.service ?? "Yard type unknown"}
          </p>
          <p className="text-lead text-ink-2 mt-5 max-w-[48ch] leading-[1.45]">
            {dormant || (
              <>
                <span className="text-ink font-medium tabular-nums">{p.totalLabel}</span> in the
                yard in {y.city}, {y.state}
                {p.headerCount !== null && (
                  <>
                    ,{" "}
                    <a
                      href={p.weeklyUrl}
                      rel="nofollow"
                      className="text-signal font-medium tabular-nums underline underline-offset-4"
                    >
                      {YardPage.count(p.headerCount)} new this week
                    </a>
                  </>
                )}
                .
              </>
            )}
          </p>
          {p.name && !dormant && (
            <p className="mt-3 text-sm">
              <a href={y.path.href} className={link}>
                Browse all {YardPage.count(y.count)} vehicles at {y.headline}
              </a>
            </p>
          )}
          {!dormant && (
            <span data-exp-yard-header="inline_alert_cta_v1" data-exp-subject={p.name ?? ""} />
          )}
        </div>
        <Contact model={p} />
      </header>
      {v.page === 1 && !dormant && <LocalBountiesStrip bounties={localBounties} />}
      <section aria-labelledby="vehicles-title" className="mt-(--space-2xl) lg:mt-(--space-3xl)">
        <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-3">
          <h2 id="vehicles-title" className="text-section leading-[1.02] font-medium">
            {v.page === 1 ? "Newest first" : `Page ${v.page}, newest first`}
          </h2>
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
            {!dormant &&
              (updated == null ? (
                <p className="text-ink-2 text-sm">Update time unknown</p>
              ) : p.stale ? (
                <p className="border-warning text-warning inline-block border px-2.5 py-1 text-sm font-medium text-pretty">
                  {p.stale}, so some listings may be gone.
                </p>
              ) : (
                <p className="text-ink-2 flex items-center gap-x-2.5 text-sm">
                  <span className="size-2.5 shrink-0 bg-signal" aria-hidden="true" />
                  <span>
                    Updated{" "}
                    <time className="text-ink" dateTime={new Date(updated).toISOString()}>
                      {YardPage.date(updated)}
                    </time>
                  </span>
                </p>
              ))}
            {p.noArrivals && <p className="text-ink-2 text-sm">{p.noArrivals}</p>}
            {v.total > 0 && (
              <p className="text-ink text-sm font-medium tabular-nums">
                {YardPage.count(v.firstIndex + 1)} to{" "}
                {YardPage.count(v.firstIndex + v.vehicles.length)} of {YardPage.count(v.total)}
              </p>
            )}
          </div>
        </div>
        {v.page === 1 && p.makes.length > 1 && (
          <nav aria-label="Narrow by make" className="mt-5">
            <ul className="-mx-4 flex overflow-x-auto px-4 pt-1.5 pb-1 pl-[calc(1rem+1px)] [scrollbar-width:thin] sm:mx-0 sm:flex-wrap sm:overflow-visible sm:py-0 sm:pt-px sm:pr-0 sm:pl-px">
              {[{ slug: null, key: null, name: "All makes", count: null }, ...p.makes].map((m) => (
                <li className="shrink-0" key={m.slug ?? "all"}>
                  <a
                    href={y.path.href + (m.slug ? "/make/" + m.slug : "")}
                    aria-current={m.key === activeMake ? "page" : undefined}
                    className={
                      makeChip +
                      (m.key === activeMake
                        ? " bg-ink text-paper font-medium"
                        : " text-ink hover:bg-paper-2 active:bg-paper-2")
                    }
                  >
                    {m.name}
                    {m.count !== null && (
                      <span className={m.key === activeMake ? "font-medium" : "text-ink-3"}>
                        {m.count}
                      </span>
                    )}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        )}
        {v.total === 0 ? (
          <p className="border-rule-strong text-ink-2 mt-6 border-t pt-6 text-base">
            {dormant
              ? dormant + " Check with the yard before you go."
              : updated == null
                ? "We couldn't confirm this yard's current inventory, so none is shown. Check the yard's website."
                : "The yard lists no vehicles right now."}
          </p>
        ) : (
          <ul className="border-t-rule-strong border-b-rule divide-rule mt-6 divide-y border-t border-b">
            {v.vehicles.map((row) => (
              <VehicleRow
                key={row.vin}
                source={y.source}
                vehicle={row}
                stale={p.stale}
                badgesUntil={p.badgesUntil}
              />
            ))}
          </ul>
        )}
        {v.pageCount > 1 && (
          <nav aria-label="Inventory pages" className="mt-8">
            <ul className="flex flex-wrap pt-px pl-px">
              {Array.from({ length: v.pageCount }, (_, i) => i + 1).map((n) => (
                <li key={n}>
                  {v.page === n ? (
                    <span aria-current="page" className={button + " bg-ink text-paper"}>
                      {n}
                    </span>
                  ) : (
                    <a
                      href={p.base + (n === 1 ? "" : "/page/" + n)}
                      rel={n === 1 ? undefined : "nofollow"}
                      className={button}
                    >
                      <span className="sr-only">Page </span>
                      {n}
                    </a>
                  )}
                </li>
              ))}
            </ul>
          </nav>
        )}
        <div className="mt-8 grid gap-y-4 lg:grid-cols-12 lg:gap-x-8">
          <p className="text-ink-2 max-w-[65ch] text-sm leading-relaxed lg:col-span-7">
            Listings come from the yard. Vehicles can be crushed or picked over between updates, so
            confirm with the yard before you go. We list whole vehicles, not individual parts.
          </p>
          {p.name && makeSlug && (
            <p className="flex flex-col items-start gap-y-2 lg:col-span-5 lg:items-end">
              <a href={y.path.href} className={link}>
                All {YardPage.count(y.count)} vehicles at this yard
              </a>
              <a href={"/cars/" + makeSlug} className={link}>
                {p.makeName} at every yard
              </a>
            </p>
          )}
        </div>
      </section>
      {v.page === 1 && (
        <aside
          className="border-rule-strong bg-paper-3 mt-(--section-gap-s) grid gap-x-8 gap-y-6 border p-6 sm:p-8 lg:grid-cols-12 lg:p-10"
          data-exp-cta="inline_alert_cta_v1"
          data-exp-surface="yard_page"
          data-exp-variant="control"
          data-exp-subject={p.name ?? ""}
          data-exp-place={y.headline}
          data-exp-city={y.city}
          data-exp-search-href={p.name ? "/search?q=" + encodeURIComponent(p.name) : "/search"}
        >
          <h2 className="text-section leading-[1.02] font-medium lg:col-span-5">
            Waiting on a specific car?
          </h2>
          <div className="lg:col-span-7">
            <p className="text-ink-2 max-w-[60ch] text-base leading-relaxed">
              Save a search and get an email or Discord alert when{" "}
              {p.name
                ? "a " + p.name + " you're after shows up here or at any other yard we track"
                : "a matching vehicle shows up at " + y.headline + " or any other yard we track"}
              . New vehicles usually appear here within a day or two of the yard listing them.
            </p>
            <div className="mt-6 flex flex-wrap gap-3">
              <a
                href="/pricing"
                className={button + " bg-ink text-paper"}
                data-cro-action="see_plans"
                data-cro-surface="yard_page"
              >
                See alert plans
              </a>
              <a
                href={p.name ? "/search?q=" + encodeURIComponent(p.name) : "/search"}
                className={button}
              >
                {p.name ? "Search every " + p.name : "Search every yard"}
              </a>
            </div>
          </div>
        </aside>
      )}
      {p.context.nearby.length > 0 && (
        <section
          aria-labelledby="nearby-title"
          className="bg-board text-board-ink border-rule-strong mt-(--section-gap-s) border px-4 py-8 sm:p-8 lg:p-10"
        >
          <h2 id="nearby-title" className="text-section leading-[1.02] font-medium">
            Other yards near {y.city}
          </h2>
          <ul className="border-board-rule mt-(--space-xl) gap-x-10 border-t md:columns-2">
            {p.context.nearby.map((n) => (
              <li key={n.href} className="border-board-rule break-inside-avoid border-b">
                <a
                  href={n.href}
                  className="board-step hover:bg-board-2 flex items-center justify-between gap-6 px-2 py-4"
                >
                  <span className="min-w-0">
                    <span className="block text-[0.9375rem] font-medium">{n.name}</span>
                    <span className="text-board-muted mt-0.5 block text-sm">
                      {n.city}, {n.state}
                    </span>
                  </span>
                  <span className="text-board-muted shrink-0 text-right text-sm tabular-nums">
                    <span className="whitespace-nowrap">
                      <span className="text-figure text-title leading-none font-medium">
                        {YardPage.count(Math.round(n.miles))}
                      </span>{" "}
                      mi
                    </span>
                    <span className="mt-1 block">
                      {YardPage.count(n.count)} {n.count === 1 ? "vehicle" : "vehicles"}
                    </span>
                  </span>
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

export function renderYardView(model: Page, localBounties: readonly LocalYardBounty[] = []) {
  return renderToStaticMarkup(<YardView model={model} localBounties={localBounties} />);
}
