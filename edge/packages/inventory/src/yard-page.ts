import { VehicleCardDetails } from "./vehicle-card-details.ts";
import { YardContext } from "./yard-context.ts";
import { YardDetailRoute } from "./yard-detail-route.ts";
import { YardFreshness } from "./yard-freshness.ts";
import { YardListing, type YardListingRow } from "./yard-listing.ts";
import { VehicleName } from "./vehicle-name.ts";

type Context = ReturnType<typeof YardContext.contexts>[number];

type Route = NonNullable<ReturnType<typeof YardDetailRoute.parse>>;

type Catalog = Parameters<typeof YardDetailRoute.resolve>[1];

const dateFormat = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

const count = (n: number) => n.toLocaleString("en-US");
const date = (at: number | string) => dateFormat.format(new Date(at));
const week = 7 * 86400000;

function document(
  context: Context,
  route: Route,
  catalog: Catalog,
  rows: readonly (typeof YardListingRow.Type)[],
  now: number,
  origin: string,
) {
  const { yard } = context;
  const resolved = YardDetailRoute.resolve(route, catalog);

  if (!resolved || yard.path.href !== route.yard) return null;
  const { canonical, name, scope } = resolved;
  const listed = rows.filter((v) => v.missing_since_at === null);

  const held =
    yard.dormant?.kind === "unconfirmed" &&
    scope.kind === "make" &&
    route.page === 1 &&
    listed.some((v) => VehicleName.makeKey(VehicleName.makeName(v.make)) === scope.makeKey);

  const page = held
    ? YardListing.page([], { kind: "yard" }, 1)
    : YardListing.page(yard.dormant ? [] : listed, scope, route.page);

  if (!page) return null;
  const { total } = page;
  const place = yard.city + ", " + yard.state;

  const stale = context.checkUnknown
    ? "Last check unknown"
    : YardFreshness.staleLabel(context.checkedAt, now);

  const timeZone = VehicleCardDetails.yardTimeZone({ state: yard.state, lng: yard.lng });

  const { makes, weekly } = YardListing.display(
    yard.dormant ? [] : listed,
    scope,
    now,
    catalog,
    timeZone,
  );

  const badgesUntil = stale === null && weekly !== null ? now : null;
  const headerCount = badgesUntil !== null && weekly !== null && weekly > 0 ? weekly : null;

  const cityTrimmed = yard.city.trim();

  const includesCity =
    cityTrimmed.length > 0 && yard.headline.toLowerCase().includes(cityTrimmed.toLowerCase());

  const locationSuffix = includesCity ? "" : " | " + place;
  const subject = name ? name + " at " + yard.headline : yard.headline + " Inventory";

  const countBadge =
    !yard.dormant && route.page === 1 && total > 0
      ? name
        ? ` (${count(total)} in Stock)`
        : ` (${count(total)} ${total === 1 ? "Vehicle" : "Vehicles"})`
      : "";

  const title =
    subject + countBadge + (route.page === 1 ? "" : ", Page " + route.page) + locationSuffix;

  const range =
    route.page === 1
      ? ""
      : ` Page ${route.page}, vehicles ${count(page.firstIndex + 1)} to ${count(page.firstIndex + page.vehicles.length)} of ${count(total)}.`;

  const updated = yard.check?.at;
  const updatedLabel = updated == null ? "" : " Updated " + date(updated) + ".";

  const totalLabel =
    count(total) + " " + (name ? name + " " : "") + (total === 1 ? "vehicle" : "vehicles");

  const weeklyNote =
    headerCount !== null && route.page === 1 ? ` (${count(headerCount)} new this week)` : "";

  const dormantText =
    yard.dormant &&
    (yard.dormant.kind === "unconfirmed"
      ? `We couldn't confirm the inventory at ${yard.headline} in ${place} after ${date(yard.dormant.since)}.`
      : `${yard.headline} in ${place} has listed no vehicles since ${date(yard.dormant.since)}.`);

  const description = dormantText
    ? dormantText + " Its address, directions and the yards near it."
    : totalLabel +
      " at " +
      yard.headline +
      " in " +
      place +
      weeklyNote +
      (name
        ? ", with model years, VIN, date added, and yard row."
        : ", with year, make, model, VIN, arrival date, and yard row.") +
      range +
      updatedLabel;

  const crumbs = [
    { name: "Home", href: "/" },
    { name: "Junkyards", href: "/junkyards" },
    { name: yard.path.region.name, href: "/junkyards/" + yard.path.region.slug },
    { name: yard.headline, href: yard.path.href },
  ];

  if (name) crumbs.push({ name, href: canonical.replace(/\/page\/\d+$/u, "") });
  const url = new URL(yard.path.href, origin).href;

  const graph = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "BreadcrumbList",
        itemListElement: crumbs.map((c, index) => ({
          "@type": "ListItem",
          position: index + 1,
          name: c.name,
          item: new URL(c.href, origin).href,
        })),
      },
      {
        "@type": "AutoPartsStore",
        "@id": url + "#yard",
        name: yard.headline,
        mainEntityOfPage: url,
        ...(yard.website?.kind === "yard" && { url: yard.website.href }),
        ...(yard.operator && {
          parentOrganization: { "@type": "Organization", name: yard.operator },
        }),
        ...(yard.phone && { telephone: yard.phone }),
        address: {
          "@type": "PostalAddress",
          ...(yard.address && { streetAddress: yard.address }),
          addressLocality: yard.city,
          addressRegion: yard.state,
          ...(yard.postalCode && { postalCode: yard.postalCode }),
          addressCountry: yard.path.region.country,
        },
        geo: { "@type": "GeoCoordinates", latitude: yard.lat, longitude: yard.lng },
      },
      {
        "@type": "ItemList",
        name: name ? name + " at " + yard.headline : yard.headline + " inventory",
        numberOfItems: total,
        itemListOrder: "https://schema.org/ItemListOrderDescending",
        itemListElement: page.vehicles.map((v, i) => ({
          "@type": "ListItem",
          position: page.firstIndex + i + 1,
          name: [v.year, v.make, v.model, v.trim].filter(Boolean).join(" "),
        })),
      },
    ],
  };

  const lastArrival = yard.check?.lastArrivalAt;

  const noArrivals =
    !stale && !yard.dormant && lastArrival != null && now - lastArrival > week
      ? "No new vehicles on the yard's list since " + date(lastArrival)
      : null;

  const alertSearchParams = new URLSearchParams();

  if (name) alertSearchParams.set("q", name);
  alertSearchParams.set("yards[]", yard.name);
  alertSearchParams.set("sources[]", yard.source);
  alertSearchParams.set("yardTypes[]", "all");

  const weeklySearchParams = new URLSearchParams({ "arrivalWindow[]": "7d" });

  for (const [key, value] of alertSearchParams) weeklySearchParams.append(key, value);

  return {
    now,
    timeZone,
    makeName:
      scope.kind === "yard" ? null : (catalog.find((m) => m.key === scope.makeKey)?.name ?? null),
    makes,
    badgesUntil,
    headerCount,
    alertSearchUrl: "/search?" + alertSearchParams,
    weeklyUrl: "/search?" + weeklySearchParams,
    yard,
    context,
    scope,
    name,
    canonical,
    base: canonical.replace(/\/page\/\d+$/u, ""),
    title,
    description,
    crumbs,
    graph,
    stale,
    noArrivals,
    noIndexFollow: scope.kind === "model" || (scope.kind === "make" && total < 5),
    totalLabel,
    page: {
      ...page,
      vehicles: page.vehicles.map((v) => ({
        ...v,
        staleLabel:
          stale === null && v.lastSeenAt !== null
            ? YardFreshness.staleLabel(
                YardFreshness.vehicleConfirmedAt(context.checkedAt, v.lastSeenAt),
                now,
              )
            : null,
      })),
    },
  };
}

export const YardPage = { document, date, count } as const;
