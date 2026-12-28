import { renderToStaticMarkup } from "react-dom/server";
import { YardPage } from "@junkyard-index/inventory/yard-page";
import { FullTrial } from "../pricing/plans.ts";
import { FreshnessBadge } from "../FreshnessBadge.tsx";
import type { StandInCar } from "../stand-in/picture.ts";
import { VehicleRow } from "./VehicleRow.tsx";
import { neededForList, type BodyTypes, standInFor } from "../stand-in/stand-in-for.ts";
import { yardPhoneHref } from "./phone.ts";

type Page = NonNullable<ReturnType<typeof YardPage.document>>;

const PRIMARY_MAKE_COUNT = 8;

export interface LocalYardBounty {
  readonly id: string;
  readonly partName: string;
  readonly yearMin: number;
  readonly yearMax: number;
  readonly make: string;
  readonly model: string;
  readonly bountyCents: number;
  readonly platformFeeCents?: number;
  readonly pullerPayoutCents?: number;
  readonly shippingCents: number;
  readonly matchKind: "on_lot" | "nearby";
  readonly matchingVehiclesCount: number;
  readonly distanceMiles: number | null;
}

const inlineLink =
  "text-foreground decoration-border hover:decoration-foreground underline underline-offset-4 transition-colors";

const btnBase =
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border bg-clip-padding text-sm font-medium whitespace-nowrap transition-all outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 active:translate-y-px";

const btnPrimary =
  btnBase + " border-transparent bg-primary text-primary-foreground hover:bg-primary/85";

const btnOutline =
  btnBase +
  " border-border bg-background text-foreground hover:bg-muted dark:border-input dark:bg-input/30 dark:hover:bg-input/50";

const serviceLabels = new Map([
  ["Self-service", "Self-service, bring tools"],
  ["Full-service", "Full-service, call first"],
]);

function formatBountyUsd(cents: number): string {
  const dollars = cents / 100;

  return Number.isInteger(dollars)
    ? `$${dollars.toLocaleString("en-US")}`
    : `$${dollars.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function pullerSignupHref(input: {
  readonly yard?: string | undefined;
  readonly city?: string | undefined;
  readonly state?: string | undefined;
}): string {
  const params = new URLSearchParams({ action: "become-puller" });
  const yard = input.yard?.trim() ?? "";
  const city = input.city?.trim() ?? "";
  const state = input.state?.trim() ?? "";

  if (yard) params.set("yard", yard);

  if (city) params.set("city", city);

  if (state) params.set("state", state);

  return "/bounties?" + params.toString();
}

function BellIcon({
  className = "text-muted-foreground size-3.5 shrink-0",
}: {
  className?: string;
}) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </svg>
  );
}

function MapPinIcon() {
  return (
    <svg
      aria-hidden="true"
      className="text-muted-foreground mt-0.5 size-4 shrink-0"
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

function PhoneIcon() {
  return (
    <svg
      aria-hidden="true"
      className="text-muted-foreground size-4 shrink-0"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
    </svg>
  );
}

function ExternalArrow() {
  return (
    <svg
      aria-hidden="true"
      className="pointer-events-none size-3.5 shrink-0"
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

function ChevronDownIcon({ className }: { readonly className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className ? "size-3.5 shrink-0 " + className : "size-3.5 shrink-0"}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function LocalBountyRow({
  bounty,
  className,
}: {
  readonly bounty: LocalYardBounty;
  readonly className?: string;
}) {
  const yearLabel =
    bounty.yearMin === bounty.yearMax
      ? String(bounty.yearMin)
      : `${bounty.yearMin}-${bounty.yearMax}`;

  const pullerPayout = bounty.pullerPayoutCents ?? bounty.bountyCents;

  const matchNote =
    bounty.matchKind === "on_lot"
      ? `${bounty.matchingVehiclesCount} matching ${bounty.matchingVehiclesCount === 1 ? "car" : "cars"} on this lot`
      : bounty.distanceMiles !== null
        ? `About ${bounty.distanceMiles} mi from buyer`
        : "Local buyer request";

  return (
    <div
      className={
        "flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3 " +
        (className ?? "py-2.5 sm:py-3")
      }
    >
      <div className="min-w-0">
        <p className="text-foreground text-sm leading-snug font-medium">
          {yearLabel} {bounty.make} {bounty.model} · {bounty.partName}
        </p>
        <p className="text-muted-foreground mt-0.5 text-xs tabular-nums sm:text-sm">
          <span className="text-foreground font-medium">
            Puller gets {formatBountyUsd(pullerPayout)}
          </span>
          {bounty.shippingCents > 0 ? ` · +${formatBountyUsd(bounty.shippingCents)} shipping` : ""}
          {" · "}
          {matchNote}
        </p>
      </div>
      <a
        href={`/bounties?bounty=${encodeURIComponent(bounty.id)}`}
        className={btnPrimary + " h-9 w-full px-3.5 sm:w-auto sm:self-center"}
      >
        Claim this pull
      </a>
    </div>
  );
}

function LocalBountiesStrip({
  bounties,
  pullerSignupHref,
}: {
  readonly bounties: readonly LocalYardBounty[];
  readonly pullerSignupHref: string;
}) {
  const [first, ...remaining] = bounties;

  if (!first) return null;

  const maxRemainingPayout = remaining.reduce(
    (max, bounty) => Math.max(max, bounty.pullerPayoutCents ?? bounty.bountyCents),
    0,
  );

  const expandLabel =
    remaining.length === 1
      ? maxRemainingPayout > 0
        ? `1 more parts request, ${formatBountyUsd(maxRemainingPayout)}`
        : "1 more parts request"
      : maxRemainingPayout > 0
        ? `${remaining.length} more parts requests, up to ${formatBountyUsd(maxRemainingPayout)}`
        : `${remaining.length} more parts requests`;

  return (
    <aside
      aria-labelledby="yard-bounties-title"
      className={
        "border-border bg-card mt-4 rounded-xl border px-3.5 pt-3 sm:mt-5 sm:px-5 sm:pt-3.5 " +
        (remaining.length > 0 ? "pb-2 sm:pb-2.5" : "pb-3 sm:pb-3.5")
      }
    >
      <div className="flex items-baseline justify-between gap-x-3">
        <h2
          id="yard-bounties-title"
          className="text-foreground min-w-0 text-sm leading-snug font-semibold sm:text-base"
        >
          Parts requests near this yard
        </h2>
        <a
          href={pullerSignupHref}
          className="text-muted-foreground hover:text-foreground shrink-0 text-xs font-medium whitespace-nowrap underline underline-offset-4 transition-colors sm:text-sm"
        >
          Become a puller
        </a>
      </div>
      <div className="border-border mt-2.5 border-t sm:mt-3">
        <LocalBountyRow
          bounty={first}
          className={remaining.length === 0 ? "pt-2.5 pb-0 sm:pt-3" : "py-2.5 sm:py-3"}
        />
      </div>
      {remaining.length > 0 && (
        <details className="group border-border border-t pt-1 sm:pt-1.5">
          <summary className="text-muted-foreground hover:bg-muted/50 hover:text-foreground -mx-2 flex cursor-pointer list-none items-center justify-between gap-2 rounded-md px-2 py-1.5 text-xs font-medium transition-colors outline-none select-none focus-visible:ring-3 focus-visible:ring-ring/50 sm:text-sm [&::-webkit-details-marker]:hidden">
            <span className="tabular-nums">{expandLabel}</span>
            <ChevronDownIcon className="size-4 transition-transform duration-150 group-open:rotate-180" />
          </summary>
          <ul className="divide-border border-border mt-1.5 divide-y border-t sm:mt-2">
            {remaining.map((bounty) => (
              <li key={bounty.id}>
                <LocalBountyRow bounty={bounty} />
              </li>
            ))}
          </ul>
          <div className="border-border border-t pt-2.5 pb-1 sm:pt-3">
            <a
              href="/bounties"
              className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-xs font-medium underline underline-offset-4 transition-colors sm:text-sm"
            >
              See all parts requests
            </a>
          </div>
        </details>
      )}
    </aside>
  );
}

function Contact({ model: p }: { model: Page }) {
  const y = p.yard;
  const phone = yardPhoneHref(y.phone);

  return (
    <div className="border-border bg-card rounded-xl border p-4 sm:p-5 lg:col-span-5">
      <address className="text-foreground flex items-start gap-2.5 text-sm leading-snug not-italic sm:text-[0.9375rem]">
        <MapPinIcon />
        <span>{[y.address, y.city + ", " + y.state, y.postalCode].filter(Boolean).join(", ")}</span>
      </address>
      {phone && (
        <a
          href={phone}
          className="text-foreground hover:underline mt-2.5 inline-flex min-h-7 items-center gap-2.5 text-sm font-medium underline-offset-4 tabular-nums sm:text-[0.9375rem]"
        >
          <PhoneIcon />
          <span>{y.phone}</span>
        </a>
      )}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        {y.website && (
          <a
            href={y.website.href}
            target="_blank"
            rel="noopener noreferrer"
            className={btnOutline + " h-9 px-3"}
          >
            {y.website.kind === "provider" ? "Chain website" : "Yard website"}
            <ExternalArrow />
          </a>
        )}
        <a
          href={y.appleMapsUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={btnOutline + " h-9 px-3"}
        >
          Apple Maps
          <ExternalArrow />
        </a>
        <a
          href={y.mapsUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={btnPrimary + " h-9 px-3.5"}
        >
          Directions
          <ExternalArrow />
        </a>
      </div>
      {p.context.chain && (
        <p className="border-border text-muted-foreground mt-4 border-t pt-3 text-sm">
          <a href={p.context.chain.href} className={inlineLink}>
            {p.context.chain.name}, {YardPage.count(p.context.chain.yards)} yards we track
          </a>
        </p>
      )}
    </div>
  );
}

function MakePill({
  href,
  name,
  count,
  active,
}: {
  readonly href: string;
  readonly name: string;
  readonly count: number | null;
  readonly active: boolean;
}) {
  return (
    <a
      href={href}
      aria-current={active ? "page" : undefined}
      className={
        "inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium whitespace-nowrap tabular-nums transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 sm:text-sm " +
        (active
          ? "border-primary bg-primary text-primary-foreground"
          : "border-border bg-card text-foreground hover:bg-muted")
      }
    >
      <span>{name}</span>
      {count !== null && (
        <span
          className={
            "text-xs tabular-nums " +
            (active ? "text-primary-foreground/75" : "text-muted-foreground")
          }
        >
          {count}
        </span>
      )}
    </a>
  );
}

function YardView({
  model: p,
  localBounties,
  standIns,
}: {
  model: Page;
  localBounties: readonly LocalYardBounty[];
  standIns: ReadonlyMap<string, StandInCar>;
}) {
  const y = p.yard;
  const v = p.page;

  const bountyPullerHref = pullerSignupHref({
    yard: y.headline,
    city: y.city,
    state: y.state,
  });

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

  const topMakes = p.makes.slice(0, PRIMARY_MAKE_COUNT);

  const activeOutsideTop =
    activeMake !== null && !topMakes.some((m) => m.key === activeMake)
      ? p.makes.find((m) => m.key === activeMake)
      : undefined;

  const visibleMakes = activeOutsideTop ? [...topMakes, activeOutsideTop] : topMakes;
  const visibleMakeKeys = new Set(visibleMakes.map((m) => m.key));
  const overflowMakes = p.makes.filter((m) => !visibleMakeKeys.has(m.key));

  const searchHref = p.name ? "/search?q=" + encodeURIComponent(p.name) : "/search";
  const alertHref = FullTrial.signupHref(false, searchHref);
  // Keep one alert message per screen: short/empty yards show only the footer alert card.
  const showHeaderAlert = !dormant && v.page === 1 && v.total > 5;

  const vehiclePhrase = p.name
    ? FullTrial.indefiniteArticle(p.name) + " " + p.name
    : "a matching car";

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(p.graph).replaceAll("<", "\\u003c") }}
      />
      <nav aria-label="Breadcrumb" className="mb-5 sm:mb-7">
        <ol className="text-muted-foreground flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm">
          {p.crumbs.map((c, i) => (
            <li key={c.href} className="flex min-w-0 items-center gap-1.5">
              {i > 0 && (
                <svg
                  aria-hidden="true"
                  className="text-muted-foreground/60 size-3.5 shrink-0"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                >
                  <path d="m9 18 6-6-6-6" />
                </svg>
              )}
              {i === p.crumbs.length - 1 ? (
                <span aria-current="page" className="text-foreground font-medium">
                  {c.name}
                </span>
              ) : (
                <a className="hover:text-foreground transition-colors" href={c.href}>
                  {c.name}
                </a>
              )}
            </li>
          ))}
        </ol>
      </nav>
      <header className="grid gap-6 lg:grid-cols-12 lg:items-start lg:gap-8">
        <div className="min-w-0 lg:col-span-7">
          <h1 className="text-display-s leading-[1.06] font-semibold tracking-tight text-balance">
            {heading}
          </h1>
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <span className="border-border/60 bg-secondary text-secondary-foreground inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium">
              {serviceLabels.get(y.service ?? "") ?? y.service ?? "Yard type unknown"}
            </span>
            {showHeaderAlert && (
              <a
                href={alertHref}
                className="text-foreground decoration-border hover:decoration-foreground inline-flex items-center gap-1.5 text-xs font-medium underline underline-offset-4 transition-colors sm:text-sm"
                data-alert-cta="yard_header"
                data-cro-action="start_trial"
                data-cro-surface="yard_header"
                data-pricing-source="yard_header"
                data-pricing-location="inline_alert"
                data-pricing-tier="full"
              >
                <BellIcon />
                <span>{p.name ? `Get ${p.name} alerts` : "Get arrival alerts"}</span>
              </a>
            )}
          </div>
          <p className="text-lead text-muted-foreground mt-4 max-w-[48ch] leading-relaxed text-pretty">
            {dormant || (
              <>
                <span className="text-foreground font-semibold tabular-nums">{p.totalLabel}</span>{" "}
                in the yard in {y.city}, {y.state}
                {p.headerCount !== null && (
                  <>
                    ,{" "}
                    <a
                      href={p.weeklyUrl}
                      rel="nofollow"
                      className="text-foreground decoration-border hover:decoration-foreground font-medium tabular-nums underline underline-offset-4 transition-colors"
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
              <a href={y.path.href} className={inlineLink}>
                Browse all {YardPage.count(y.count)} vehicles at {y.headline}
              </a>
            </p>
          )}
        </div>
        <Contact model={p} />
      </header>
      {v.page === 1 && !dormant && (
        <LocalBountiesStrip bounties={localBounties} pullerSignupHref={bountyPullerHref} />
      )}
      <section aria-labelledby="vehicles-title" className="mt-10 sm:mt-12">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2.5">
          <h2
            id="vehicles-title"
            className="text-xl leading-tight font-semibold tracking-tight sm:text-2xl"
          >
            {v.page === 1 ? "Newest first" : `Page ${v.page}, newest first`}
          </h2>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
            {!dormant &&
              (updated == null ? (
                <p className="text-muted-foreground">Update time unknown</p>
              ) : p.stale ? (
                <p>
                  <FreshnessBadge label={`${p.stale}, so some listings may be gone.`} wrap />
                </p>
              ) : (
                <p className="text-muted-foreground flex items-center gap-x-2">
                  <span
                    className="size-2 shrink-0 rounded-full bg-emerald-500"
                    aria-hidden="true"
                  />
                  <span>
                    Updated{" "}
                    <time
                      className="text-foreground font-medium"
                      dateTime={new Date(updated).toISOString()}
                    >
                      {YardPage.date(updated)}
                    </time>
                  </span>
                </p>
              ))}
            {p.noArrivals && <p className="text-muted-foreground">{p.noArrivals}</p>}
            {v.total > 0 && (
              <p className="text-foreground font-medium tabular-nums">
                {YardPage.count(v.firstIndex + 1)} to{" "}
                {YardPage.count(v.firstIndex + v.vehicles.length)} of {YardPage.count(v.total)}
              </p>
            )}
          </div>
        </div>
        {v.page === 1 && p.makes.length > 1 && (
          <nav aria-label="Narrow by make" className="mt-4">
            <div className="flex flex-wrap items-center gap-1.5">
              <MakePill
                href={y.path.href}
                name="All makes"
                count={null}
                active={activeMake === null}
              />
              {visibleMakes.map((m) => (
                <MakePill
                  key={m.slug}
                  href={y.path.href + "/make/" + m.slug}
                  name={m.name}
                  count={m.count}
                  active={m.key === activeMake}
                />
              ))}
              {overflowMakes.length > 0 && (
                <details className="group contents [&:not([open])::details-content]:hidden [&[open]::details-content]:w-full [&[open]::details-content]:basis-full">
                  <summary className="border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground inline-flex h-8 cursor-pointer list-none items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium whitespace-nowrap transition-colors select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 sm:text-sm [&::-webkit-details-marker]:hidden">
                    <span>More makes (+{overflowMakes.length})</span>
                    <ChevronDownIcon className="transition-transform duration-150 group-open:rotate-180" />
                  </summary>
                  <ul className="border-border bg-card mt-1.5 flex w-full basis-full flex-wrap gap-1.5 rounded-xl border p-3">
                    {overflowMakes.map((m) => (
                      <li key={m.slug}>
                        <MakePill
                          href={y.path.href + "/make/" + m.slug}
                          name={m.name}
                          count={m.count}
                          active={m.key === activeMake}
                        />
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          </nav>
        )}
        {v.total === 0 ? (
          <div className="border-border bg-card text-muted-foreground mt-5 rounded-xl border p-6 text-sm leading-relaxed">
            {dormant
              ? dormant + " Check with the yard before you go."
              : updated == null
                ? "We couldn't confirm this yard's current inventory, so none is shown. Check the yard's website."
                : "The yard lists no vehicles right now."}
          </div>
        ) : (
          <>
            <ul
              data-yard-list-name={y.headline}
              data-yard-list-place={y.city && y.state ? `${y.city}, ${y.state}` : y.state}
              className="border-border bg-card divide-border mt-5 divide-y rounded-xl border px-4 sm:px-6"
            >
              {v.vehicles.map((row) => (
                <VehicleRow
                  key={row.id}
                  standIn={standIns.get(row.id)}
                  source={y.source}
                  vehicle={row}
                  stale={row.staleLabel}
                  badgesUntil={p.badgesUntil}
                  now={p.now}
                  timeZone={p.timeZone}
                />
              ))}
            </ul>
          </>
        )}
        {v.pageCount > 1 && (
          <nav aria-label="Inventory pages" className="mt-6">
            <ul className="flex flex-wrap items-center gap-1.5">
              {Array.from({ length: v.pageCount }, (_, i) => i + 1).map((n) => (
                <li key={n}>
                  {v.page === n ? (
                    <span
                      aria-current="page"
                      className={btnPrimary + " pointer-events-none h-9 min-w-9 px-3 tabular-nums"}
                    >
                      {n}
                    </span>
                  ) : (
                    <a
                      href={p.base + (n === 1 ? "" : "/page/" + n)}
                      rel={n === 1 ? undefined : "nofollow"}
                      className={btnOutline + " h-9 min-w-9 px-3 tabular-nums"}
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
        <div className="mt-6 grid gap-y-3 lg:grid-cols-12 lg:gap-x-8">
          <p className="text-muted-foreground max-w-[65ch] text-sm leading-relaxed lg:col-span-7">
            Listings come from the yard. Vehicles can be crushed or picked over between updates, so
            confirm with the yard before you go. We list whole vehicles, not individual parts.
          </p>
          {p.name && makeSlug && (
            <p className="flex flex-col items-start gap-y-2 text-sm lg:col-span-5 lg:items-end">
              <a href={y.path.href} className={inlineLink}>
                All {YardPage.count(y.count)} vehicles at this yard
              </a>
              <a href={"/cars/" + makeSlug} className={inlineLink}>
                {p.makeName} at every yard
              </a>
            </p>
          )}
        </div>
      </section>
      {v.page === 1 && (
        <aside
          className="border-border bg-card mt-12 grid gap-x-8 gap-y-6 rounded-xl border p-6 sm:p-8 lg:grid-cols-12 lg:items-center"
          data-alert-cta="yard_page"
        >
          <h2 className="text-section leading-tight font-semibold text-balance lg:col-span-5">
            Notify me when {vehiclePhrase} arrives at {y.headline}
          </h2>
          <div className="lg:col-span-7">
            <p className="text-muted-foreground max-w-[60ch] text-sm leading-relaxed text-pretty sm:text-base">
              Get email or Discord alerts when new {p.name ? p.name + " " : ""}arrivals hit{" "}
              {y.headline}
              {y.city ? " or nearby " + y.city + " yards" : " or any other yard we track"}.{" "}
              {FullTrial.alertNote}
            </p>
            <div className="mt-5 flex flex-col gap-2.5 sm:flex-row sm:justify-end">
              <a href={searchHref} className={btnOutline + " h-10 px-4"}>
                {p.name ? "Search every " + p.name : "Search every yard"}
              </a>
              <a
                href={alertHref}
                className={btnPrimary + " h-10 px-4"}
                data-cro-action="start_trial"
                data-cro-surface="yard_page"
                data-pricing-source="yard_page"
                data-pricing-location="inline_alert"
                data-pricing-tier="full"
              >
                {FullTrial.alertPrimaryCtaLabel}
              </a>
            </div>
          </div>
        </aside>
      )}
      {p.context.nearby.length > 0 && (
        <section
          aria-labelledby="nearby-title"
          className="border-border bg-card mt-10 rounded-xl border p-5 sm:p-6 lg:p-8"
        >
          <h2
            id="nearby-title"
            className="text-xl leading-tight font-semibold tracking-tight sm:text-2xl"
          >
            Other yards near {y.city}
          </h2>
          <ul className="mt-4 grid grid-cols-1 gap-1 sm:grid-cols-2">
            {p.context.nearby.map((n) => (
              <li key={n.href} className="min-w-0">
                <a
                  href={n.href}
                  className="hover:bg-muted flex items-center justify-between gap-4 rounded-lg px-3 py-3 transition-colors"
                >
                  <span className="min-w-0">
                    <span className="text-foreground block truncate text-sm font-medium sm:text-[0.9375rem]">
                      {n.name}
                    </span>
                    <span className="text-muted-foreground mt-0.5 block truncate text-xs sm:text-sm">
                      {n.city}, {n.state}
                    </span>
                  </span>
                  <span className="text-muted-foreground shrink-0 text-right text-xs tabular-nums sm:text-sm">
                    <span className="text-foreground font-mono font-medium whitespace-nowrap">
                      {YardPage.count(Math.round(n.miles))} mi
                    </span>
                    <span className="mt-0.5 block">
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

/**
 * The yard page's body, and the drawings it points at. Rows get drawings for the VINs in
 * `bodyTypes`.
 */
export function renderYardView(
  model: Page,
  localBounties: readonly LocalYardBounty[] = [],
  bodyTypes: BodyTypes = new Map(),
) {
  const { vehicles } = model.page;

  const standIns = new Map(
    vehicles.flatMap((row) => {
      const standIn = standInFor(row, model.yard, bodyTypes);

      return standIn ? [[row.id, standIn] as const] : [];
    }),
  );

  return {
    html: renderToStaticMarkup(
      <YardView model={model} localBounties={localBounties} standIns={standIns} />,
    ),
    drawings: neededForList(vehicles, standIns),
  };
}
