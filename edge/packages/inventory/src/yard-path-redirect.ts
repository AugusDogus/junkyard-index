import type { YardDetailRoute } from "./yard-detail-route.ts";

type Route = NonNullable<ReturnType<typeof YardDetailRoute.parse>>;

type YardPathBinding = {
  readonly path: string;
  readonly source: string;
  readonly code: string;
};

/**
 * Historical yard URLs whose slugs changed when upstream providers renamed locations.
 * Dynamic renames are also recorded automatically in `inventory.yard_path_redirect`.
 */
const HISTORICAL_YARD_REDIRECTS = new Map<string, string>([
  [
    "/junkyards/maryland/pick-your-part-erdman-baltimore",
    "/junkyards/maryland/pick-your-part-baltimore-erdman-ave",
  ],
  [
    "/junkyards/illinois/pick-your-part-chicago-north",
    "/junkyards/illinois/pick-your-part-chicago",
  ],
  [
    "/junkyards/maryland/pick-your-part-hawkins-point-baltimore",
    "/junkyards/maryland/pick-your-part-baltimore-hawkins-point-rd",
  ],
  [
    "/junkyards/south-carolina/pick-your-part-charleston-north-charleston",
    "/junkyards/south-carolina/pick-your-part-charleston",
  ],
  [
    "/junkyards/illinois/pick-your-part-east-st-louis-washington-park",
    "/junkyards/illinois/pick-your-part-washington-park",
  ],
  [
    "/junkyards/colorado/pick-your-part-denver-52nd-ave",
    "/junkyards/colorado/pick-your-part-denver",
  ],
  [
    "/junkyards/california/pick-your-part-help-yourself-wilmington",
    "/junkyards/california/pick-your-part-wilmington",
  ],
  [
    "/junkyards/california/pick-your-part-wilmington-help-yourself",
    "/junkyards/california/pick-your-part-wilmington",
  ],
  [
    "/junkyards/florida/pick-your-part-daytona-daytona-beach",
    "/junkyards/florida/pick-your-part-daytona-beach",
  ],
  [
    "/junkyards/illinois/pick-your-part-blue-island-il-dixmoor",
    "/junkyards/illinois/pick-your-part-blue-island-dixmoor",
  ],
]);

function target(oldYardHref: string): string | null {
  return HISTORICAL_YARD_REDIRECTS.get(oldYardHref) ?? null;
}

function rewrite(route: Route, targetYardHref: string): Route {
  const suffix = route.path.startsWith(route.yard) ? route.path.slice(route.yard.length) : "";

  return {
    ...route,
    yard: targetYardHref,
    path: targetYardHref + suffix,
  };
}

function moved(
  previous: readonly YardPathBinding[],
  next: readonly YardPathBinding[],
): YardPathBinding[] {
  const nextByYard = new Map(next.map((row) => [`${row.source}:${row.code}`, row.path]));
  const livePaths = new Set(next.map((row) => row.path));

  return previous.flatMap((row) => {
    const current = nextByYard.get(`${row.source}:${row.code}`);

    return current && current !== row.path && !livePaths.has(row.path) ? [row] : [];
  });
}

export const YardPathRedirect = {
  historical: HISTORICAL_YARD_REDIRECTS,
  target,
  rewrite,
  moved,
} as const;
