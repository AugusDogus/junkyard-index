import type { ChainPages } from "@junkyard-index/inventory/chain-directory";
import { CityDirectory } from "@junkyard-index/inventory/city-directory";
import type { RegionPages } from "@junkyard-index/inventory/region-directory";
import { cn } from "cn";
import { buttonVariants } from "../components/ui/button-variants.ts";
import { describeRegion, describeRegionDirectory } from "./directory-metadata.ts";
import { count, date, plural } from "./inventory-format.ts";
import { siteOrigin } from "./site-origin.ts";

type RegionPageData = (typeof RegionPages.Type)["regions"][number];

type ListedYard = (typeof ChainPages.Type)[number]["yards"][number];

interface BreadcrumbItem {
  readonly name: string;
  readonly href: string;
}

interface ItemListNode {
  readonly "@type": "ItemList";
  readonly name: string;
  readonly numberOfItems: number;
  readonly itemListElement: readonly {
    readonly "@type": "ListItem";
    readonly position: number;
    readonly name: string;
    readonly url: string;
  }[];
}

export interface DirectoryDocumentModel {
  readonly title: string;
  readonly description: string;
  readonly canonical: string;
  readonly html: string;
}

function escapeAttr(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function escapeText(text: string): string {
  return escapeAttr(text).replaceAll("'", "&#39;");
}

function renderKeepHyphenated(text: string): string {
  return text
    .split(/(\s+)/u)
    .map((part) =>
      part.includes("-")
        ? `<span class="whitespace-nowrap">${escapeText(part)}</span>`
        : escapeText(part),
    )
    .join("");
}

function renderFreshnessBadge(
  label: string,
  options?: { readonly wrap?: boolean; readonly className?: string },
): string {
  const wrap = options?.wrap ?? false;

  const badgeClass = cn(
    "inline-flex items-center rounded-full border border-[oklch(0.666_0.179_58.318/32%)] bg-[oklch(0.962_0.059_95.617)] text-xs font-medium text-[oklch(0.473_0.137_46.201)] dark:border-[oklch(0.769_0.188_70.08/32%)] dark:bg-[oklch(0.769_0.188_70.08/15%)] dark:text-[oklch(0.879_0.169_91.605)]",
    wrap
      ? "min-h-5.5 gap-1.5 px-2.5 py-0.5 leading-snug text-pretty"
      : "h-5.5 gap-1 px-2 leading-none whitespace-nowrap",
    options?.className,
  );

  return `<span class="${escapeAttr(badgeClass)}"><svg aria-hidden="true" class="size-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg><span>${escapeText(label)}</span></span>`;
}

function renderDirectoryFreshness(
  group: Pick<typeof RegionPages.Type, "latest" | "current" | "stale">,
  total: number,
): string {
  const partial = group.current < total;

  if (group.latest === null) {
    return `<p class="text-muted-foreground text-sm">Update time unknown</p>`;
  }

  if (group.stale) {
    return `<p>${renderFreshnessBadge(`${group.stale}, so some listings may be gone.`, { wrap: true })}</p>`;
  }

  const dotClass = partial
    ? "size-2 shrink-0 rounded-full border border-emerald-500"
    : "size-2 shrink-0 rounded-full bg-emerald-500";

  const partialSuffix = partial
    ? escapeText(` (${count(group.current)} of ${count(total)} yards current)`)
    : "";

  return `<p class="text-muted-foreground flex items-center gap-x-2 text-sm"><span class="${dotClass}" aria-hidden="true"></span><span>Updated <time datetime="${escapeAttr(new Date(group.latest).toISOString())}" class="text-foreground font-medium">${escapeText(date(group.latest))}</time>${partialSuffix}</span></p>`;
}

function renderYardList(yards: readonly ListedYard[], tone: "paper" | "board" = "paper"): string {
  const wrapperAttr =
    tone === "paper" ? ' class="border-border bg-card rounded-xl border p-2 sm:p-3"' : "";

  const rows = yards
    .map((yard) => {
      const serviceHtml =
        yard.service !== null
          ? `<span class="yard-list-service text-muted-foreground">${escapeText(yard.service)}</span>`
          : "";

      const badgeHtml = yard.checkedLabel
        ? renderFreshnessBadge(yard.checkedLabel, { className: "mt-1" })
        : "";

      const unit = yard.count === 1 ? "vehicle" : "vehicles";

      return `<li><a href="${escapeAttr(yard.href)}" class="group/row yard-list-link hover:bg-muted active:bg-muted focus-visible:outline-ring"><span class="yard-list-name text-foreground">${escapeText(yard.name)}${serviceHtml}${badgeHtml}</span><span class="yard-list-place text-muted-foreground">${escapeText(yard.city)}, ${escapeText(yard.state)}</span><span class="yard-list-figure text-foreground">${escapeText(count(yard.count))}<span class="yard-list-unit text-muted-foreground"> ${unit}</span></span></a></li>`;
    })
    .join("");

  return `<div${wrapperAttr}><div aria-hidden="true" class="yard-list-tracks border-border text-muted-foreground hidden gap-x-6 border-b px-3 pb-2.5 text-xs font-medium sm:grid"><span>Yard</span><span>City</span><span class="text-right">Vehicles</span></div><ul class="divide-border divide-y">${rows}</ul></div>`;
}

function renderInventoryFrame(
  crumbs: readonly BreadcrumbItem[],
  nodes: readonly ItemListNode[],
  bodyHtml: string,
): string {
  const graph = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "BreadcrumbList",
        itemListElement: crumbs.map((crumb, index) => ({
          "@type": "ListItem",
          position: index + 1,
          name: crumb.name,
          item: new URL(crumb.href, siteOrigin).href,
        })),
      },
      ...nodes,
    ],
  };

  const jsonLd = JSON.stringify(graph).replaceAll("<", "\\u003c");

  const crumbItems = crumbs
    .map((crumb, index) => {
      const chevron =
        index > 0
          ? `<svg class="text-muted-foreground/60 size-3.5 shrink-0" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"></path></svg>`
          : "";

      const label =
        index === crumbs.length - 1
          ? `<span aria-current="page" class="text-foreground font-medium">${escapeText(crumb.name)}</span>`
          : `<a href="${escapeAttr(crumb.href)}" class="hover:text-foreground transition-colors">${escapeText(crumb.name)}</a>`;

      return `<li class="flex min-w-0 items-center gap-1.5">${chevron}${label}</li>`;
    })
    .join("");

  return `<script type="application/ld+json">${jsonLd}</script><nav aria-label="Breadcrumb" class="mb-5 sm:mb-7"><ol class="text-muted-foreground flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm">${crumbItems}</ol></nav>${bodyHtml}`;
}

const REGION_TRACKS = "grid-cols-[minmax(0,1fr)_3.5rem_5.5rem] gap-x-3";

export function buildDirectoryHubDocument(data: {
  readonly pages: typeof RegionPages.Type;
  readonly chains: typeof ChainPages.Type;
}): DirectoryDocumentModel {
  const { pages, chains } = data;
  const { title, description, regionRows, totalYards, vehicles } = describeRegionDirectory(pages);

  const largestYards = pages.regions
    .flatMap((region) => region.yards)
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, 24);

  const crumbs: readonly BreadcrumbItem[] = [
    { name: "Home", href: "/" },
    { name: "Junkyards", href: "/junkyards" },
  ];

  const nodes: readonly ItemListNode[] = [
    {
      "@type": "ItemList",
      name: "Junkyards by state and province",
      numberOfItems: regionRows.length,
      itemListElement: regionRows.map(({ region }, index) => ({
        "@type": "ListItem",
        position: index + 1,
        name: "Junkyards in " + region.name,
        url: new URL("/junkyards/" + region.slug, siteOrigin).href,
      })),
    },
  ];

  const stateColumns = (["", " hidden sm:grid", " hidden lg:grid"] as const)
    .map(
      (extra) =>
        `<span class="${REGION_TRACKS} grid px-3${extra}"><span>State</span><span class="text-right">Yards</span><span class="text-right">Vehicles</span></span>`,
    )
    .join("");

  const stateRowsHtml = regionRows
    .map(({ region, vehicles: regionVehicles }) => {
      const yardUnit = region.yards.length === 1 ? " yard" : " yards";

      return `<li class="break-inside-avoid"><a href="${escapeAttr("/junkyards/" + region.slug)}" class="${REGION_TRACKS} group hover:bg-muted active:bg-muted focus-visible:outline-ring grid items-baseline rounded-lg px-3 py-2.5 transition-colors outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid"><span class="text-foreground text-sm leading-snug font-medium">${escapeText(region.name)}</span><span class="text-muted-foreground text-right text-xs tabular-nums">${escapeText(count(region.yards.length))}<span class="sr-only">${yardUnit},</span></span><span class="text-foreground text-right font-mono text-sm font-medium tabular-nums">${escapeText(count(regionVehicles))}<span class="sr-only"> vehicles</span></span></a></li>`;
    })
    .join("");

  const largestSectionHtml =
    largestYards.length > 0
      ? `<section aria-labelledby="largest-yards-title" class="mt-12 sm:mt-16"><div class="flex flex-col gap-1.5"><h2 id="largest-yards-title" class="text-xl leading-tight font-semibold tracking-tight sm:text-2xl">Largest salvage yards</h2><p class="text-muted-foreground text-sm leading-relaxed sm:text-base">Yards with the most live donor vehicles in stock right now.</p></div><div class="mt-5">${renderYardList(largestYards)}</div></section>`
      : "";

  const chainRowsHtml = chains
    .map((chain) => {
      const unit = chain.yards.length === 1 ? "yard" : "yards";

      return `<li><a href="${escapeAttr("/chains/" + chain.slug)}" class="hover:bg-muted active:bg-muted focus-visible:outline-ring flex items-baseline justify-between gap-4 rounded-lg px-3 py-2.5 transition-colors outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid"><span class="text-foreground min-w-0 text-sm leading-snug font-medium">${renderKeepHyphenated(chain.name)}</span><span class="text-muted-foreground shrink-0 text-xs whitespace-nowrap tabular-nums"><span class="text-foreground font-mono text-sm font-medium">${escapeText(count(chain.yards.length))}</span> ${unit}</span></a></li>`;
    })
    .join("");

  const everyYardHtml = pages.regions
    .map(
      (region) =>
        `<details class="group border-border break-inside-avoid border-b last:border-b-0"><summary class="hover:bg-muted active:bg-muted focus-visible:outline-ring flex cursor-pointer list-none items-center justify-between gap-4 rounded-lg px-3 py-3 transition-colors outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid [&amp;::-webkit-details-marker]:hidden"><span class="text-foreground text-sm font-medium">${escapeText(region.name)}</span><span class="flex items-center gap-3"><span class="text-muted-foreground text-xs tabular-nums">${escapeText(plural(region.yards.length, "yard", "yards"))}</span><span class="border-border bg-muted/60 text-muted-foreground group-open:text-foreground grid size-7 shrink-0 place-items-center rounded-md border" aria-hidden="true"><svg class="size-3.5 group-open:hidden" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14 M5 12h14"></path></svg><svg class="hidden size-3.5 group-open:block" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 12h14"></path></svg></span></span></summary><div class="pt-1 pb-4">${renderYardList(region.yards, "board")}</div></details>`,
    )
    .join("");

  const bodyHtml = `<header><h1 class="text-display-s leading-[1.06] font-semibold tracking-tight text-balance">Junkyards with live inventory</h1><p class="text-lead text-muted-foreground mt-4 max-w-[56ch] leading-relaxed text-pretty"><span class="text-foreground font-semibold tabular-nums">${escapeText(count(totalYards))}</span> salvage yards in <span class="text-foreground font-semibold tabular-nums">${escapeText(count(pages.regions.length))}</span> states and provinces, listing <span class="text-foreground font-semibold tabular-nums">${escapeText(count(vehicles))}</span> vehicles.</p></header><div class="mt-4">${renderDirectoryFreshness(pages, totalYards)}</div><section aria-labelledby="states-title" class="mt-10 sm:mt-12"><div class="flex flex-col gap-1.5"><h2 id="states-title" class="text-xl leading-tight font-semibold tracking-tight sm:text-2xl">By state</h2><p class="text-muted-foreground text-sm leading-relaxed sm:text-base">Pick your state, then a yard, to see everything it has.</p></div><div class="border-border bg-card mt-5 rounded-xl border p-2 sm:p-4"><div aria-hidden="true" class="border-border text-muted-foreground grid grid-cols-1 gap-x-8 border-b pb-2.5 text-xs font-medium sm:grid-cols-2 lg:grid-cols-3">${stateColumns}</div><ul class="mt-1 gap-x-8 sm:columns-2 lg:columns-3">${stateRowsHtml}</ul></div></section>${largestSectionHtml}<section aria-labelledby="chains-title" class="border-border bg-card mt-12 rounded-xl border p-5 sm:mt-16 sm:p-6 lg:p-8"><div class="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2"><h2 id="chains-title" class="text-xl leading-tight font-semibold tracking-tight sm:text-2xl">By chain</h2><a href="/chains" class="text-foreground decoration-border hover:decoration-foreground text-sm font-medium underline underline-offset-4 transition-colors">All chains</a></div><ul class="mt-4 grid gap-1 sm:grid-cols-2 lg:grid-cols-3">${chainRowsHtml}</ul></section><section aria-labelledby="all-title" class="mt-12 sm:mt-16"><div class="flex flex-col gap-1.5"><h2 id="all-title" class="text-xl leading-tight font-semibold tracking-tight sm:text-2xl">Every yard</h2><p class="text-muted-foreground text-sm leading-relaxed sm:text-base">Open a state to list its yards with their city and vehicle count.</p></div><div class="border-border bg-card mt-5 rounded-xl border p-2 sm:p-4"><div class="gap-x-8 lg:columns-2">${everyYardHtml}</div></div></section>`;

  return {
    title,
    description,
    canonical: "/junkyards",
    html: renderInventoryFrame(crumbs, nodes, bodyHtml),
  };
}

const INLINE_LINK_CLASS =
  "text-foreground decoration-border hover:decoration-foreground font-medium underline underline-offset-4 transition-colors";

export function buildDirectoryRegionDocument(region: RegionPageData): DirectoryDocumentModel {
  const { yards } = region;
  const { title, description, vehicles, ranked } = describeRegion(region);
  const cities = CityDirectory.group(region.slug, yards, (yard) => yard.count);

  const crumbs: readonly BreadcrumbItem[] = [
    { name: "Home", href: "/" },
    { name: "Junkyards", href: "/junkyards" },
    { name: region.name, href: "/junkyards/" + region.slug },
  ];

  const nodes: readonly ItemListNode[] = [
    {
      "@type": "ItemList",
      name: "Junkyards in " + region.name,
      numberOfItems: yards.length,
      itemListElement: ranked.map((yard, index) => ({
        "@type": "ListItem",
        position: index + 1,
        name: yard.name,
        url: new URL(yard.href, siteOrigin).href,
      })),
    },
  ];

  const searchRegionUrl =
    "/search?" +
    new URLSearchParams({
      "states[]": region.name,
      "yardTypes[]": "all",
    });

  const weeklyUrl =
    "/search?" +
    new URLSearchParams({
      "arrivalWindow[]": "7d",
      "states[]": region.name,
      "yardTypes[]": "all",
    });

  const outlineLg = cn(buttonVariants({ variant: "outline", size: "lg" }));
  const outlineLgTabular = cn(buttonVariants({ variant: "outline", size: "lg" }), "tabular-nums");
  const defaultLg = cn(buttonVariants({ variant: "default", size: "lg" }));

  const citiesSectionHtml =
    cities.length > 0
      ? `<section aria-labelledby="cities-title" class="mt-12 sm:mt-16"><div class="flex flex-col gap-1.5"><h2 id="cities-title" class="text-xl leading-tight font-semibold tracking-tight sm:text-2xl">Cities with multiple yards</h2><p class="text-muted-foreground text-sm leading-relaxed text-pretty sm:text-base">Compare live inventory across salvage yards in the same metro area.</p></div><div class="border-border bg-card mt-5 rounded-xl border p-2 sm:p-3"><ul class="grid gap-0.5 sm:grid-cols-2 lg:grid-cols-3">${cities
          .map(
            (city) =>
              `<li><a href="${escapeAttr(city.href)}" class="hover:bg-muted flex items-baseline justify-between gap-4 rounded-lg px-3 py-2.5 text-sm transition-colors"><span class="text-foreground min-w-0 font-medium text-pretty break-words">Junkyards in ${escapeText(city.name)}</span><span class="text-muted-foreground shrink-0 text-xs whitespace-nowrap tabular-nums">${escapeText(plural(city.yards.length, "yard", "yards"))}, ${escapeText(count(city.vehicles))}</span></a></li>`,
          )
          .join("")}</ul></div></section>`
      : "";

  const bodyHtml = `<header class="flex flex-col gap-4 md:flex-row md:items-end md:justify-between"><div class="min-w-0"><h1 class="text-display-s leading-[1.06] font-semibold tracking-tight text-balance">Junkyards in ${escapeText(region.name)}</h1><p class="text-lead text-muted-foreground mt-4 max-w-[56ch] leading-relaxed text-pretty"><span class="text-foreground font-semibold tabular-nums">${escapeText(plural(yards.length, "yard", "yards"))}</span> listing <span class="text-foreground font-semibold tabular-nums">${escapeText(count(vehicles))}</span> vehicles.</p><div class="mt-3">${renderDirectoryFreshness(region, yards.length)}</div></div><div class="flex flex-col gap-2.5 sm:flex-row sm:justify-end md:shrink-0"><a class="${escapeAttr(outlineLgTabular)}" rel="nofollow" href="${escapeAttr(weeklyUrl)}">${escapeText(count(region.weekly))} new this week</a><a href="${escapeAttr(searchRegionUrl)}" rel="nofollow" class="${escapeAttr(defaultLg)}"><svg aria-hidden="true" class="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="8"></circle><path d="m21 21-4.3-4.3"></path></svg><span class="truncate">Search ${escapeText(region.name)} yards</span></a></div></header><section aria-labelledby="yards-title" class="mt-10 sm:mt-12"><div class="flex flex-col gap-1.5"><h2 id="yards-title" class="text-xl leading-tight font-semibold tracking-tight sm:text-2xl">Yards by size</h2><p class="text-muted-foreground text-sm leading-relaxed text-pretty sm:text-base">Each yard&apos;s page lists every vehicle, newest first, with where it sits in the yard when the yard says.</p></div><div class="mt-5">${renderYardList(ranked)}</div></section>${citiesSectionHtml}<aside class="border-border bg-card mt-12 grid gap-x-8 gap-y-6 rounded-xl border p-6 sm:mt-16 sm:p-8 lg:grid-cols-12 lg:items-center"><h2 class="text-section leading-tight font-semibold lg:col-span-5">Waiting on a specific car?</h2><div class="lg:col-span-7"><p class="text-muted-foreground max-w-[60ch] text-sm leading-relaxed text-pretty sm:text-base">Save a search and get an email or Discord alert when a matching vehicle arrives at any yard in ${escapeText(region.name)} or nationwide. New vehicles usually appear here within a day or two of the yard listing them.</p><p class="text-muted-foreground mt-3 text-sm leading-relaxed text-pretty">Or browse <a href="/cars" class="${INLINE_LINK_CLASS}">inventory by make and model</a> and the <a href="/map" class="${INLINE_LINK_CLASS}">interactive salvage yard map</a>.</p><div class="mt-5 flex flex-col gap-2.5 sm:flex-row sm:justify-end"><a href="/search" class="${escapeAttr(outlineLg)}">Search every yard</a><a href="/pricing" class="${escapeAttr(defaultLg)}" data-pricing-source="region_page" data-pricing-location="inline_alert" data-pricing-tier="full">See alert plans</a></div></div></aside>`;

  return {
    title,
    description,
    canonical: "/junkyards/" + region.slug,
    html: renderInventoryFrame(crumbs, nodes, bodyHtml),
  };
}

export function stampDirectoryDocument(shell: string, doc: DirectoryDocumentModel): string | null {
  const marker = "<div data-directory-content></div>";

  if (
    !shell.includes(marker) ||
    !shell.includes("DIRECTORY_DOCUMENT_TITLE") ||
    !shell.includes("DIRECTORY_DOCUMENT_DESCRIPTION") ||
    !shell.includes("/DIRECTORY_CANONICAL_PATH")
  ) {
    return null;
  }

  const values = new Map([
    ["DIRECTORY_DOCUMENT_TITLE", escapeAttr(doc.title)],
    ["DIRECTORY_DOCUMENT_DESCRIPTION", escapeAttr(doc.description)],
    ["/DIRECTORY_CANONICAL_PATH", doc.canonical],
    ["%2FDIRECTORY_CANONICAL_PATH", encodeURIComponent(doc.canonical)],
    [marker, doc.html],
  ]);

  const stamped = shell.replace(
    /DIRECTORY_DOCUMENT_TITLE|DIRECTORY_DOCUMENT_DESCRIPTION|\/DIRECTORY_CANONICAL_PATH|%2FDIRECTORY_CANONICAL_PATH|<div data-directory-content><\/div>/gu,
    (token) => values.get(token) ?? token,
  );

  if (doc.canonical === "/junkyards") {
    return stamped.replaceAll(
      'href="/junkyards" aria-current="true"',
      'href="/junkyards" aria-current="page"',
    );
  }

  return stamped;
}

export function renderDirectoryHubPage(
  shell: string,
  data: {
    readonly pages: typeof RegionPages.Type;
    readonly chains: typeof ChainPages.Type;
  },
): string | null {
  return stampDirectoryDocument(shell, buildDirectoryHubDocument(data));
}

export function renderDirectoryRegionPage(shell: string, region: RegionPageData): string | null {
  return stampDirectoryDocument(shell, buildDirectoryRegionDocument(region));
}
