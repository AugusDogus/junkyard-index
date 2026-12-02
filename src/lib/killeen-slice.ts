import { getSessionCookie } from "better-auth/cookies";
import { InventoryStaleness } from "./inventory-staleness";

export const KILLEEN_PATH = "/junkyards/texas/195-used-auto-parts-killeen";
const routerHeaders = [
  "rsc",
  "next-router-prefetch",
  "next-router-segment-prefetch",
  "next-router-state-tree",
  "next-url",
  "next-action",
  "x-nextjs-data",
];

export type KilleenDocument = {
  page: "first" | "second";
  method: "GET" | "HEAD";
};

export function killeenDocument(request: Request): KilleenDocument | null {
  const { pathname, search } = new URL(request.url);
  const page =
    pathname === KILLEEN_PATH
      ? "first"
      : pathname === `${KILLEEN_PATH}/page/2`
        ? "second"
        : null;
  const { method, headers } = request;
  if (!page || search || (method !== "GET" && method !== "HEAD")) return null;
  if (
    routerHeaders.some((header) => headers.has(header)) ||
    getSessionCookie(request)
  )
    return null;
  const accept = headers.get("accept");
  if (accept && !accept.includes("text/html") && !accept.includes("*/*"))
    return null;
  return { page, method };
}

export type KilleenPublication = {
  count: number;
  yardPublishedAt: number;
  sourcePublishedAt: number;
  checkedAt: number;
  summaryHash: string;
};

export function matchesKilleenPublication(
  expected: KilleenPublication,
  current: KilleenPublication | null,
  now: number,
  arrivalWindowEndsAt: number,
): boolean {
  return (
    current !== null &&
    current.count === expected.count &&
    current.yardPublishedAt === expected.yardPublishedAt &&
    current.sourcePublishedAt === expected.sourcePublishedAt &&
    current.checkedAt === expected.checkedAt &&
    current.summaryHash === expected.summaryHash &&
    now < arrivalWindowEndsAt &&
    current.sourcePublishedAt <= now &&
    current.checkedAt <= now &&
    InventoryStaleness.isCurrent(current.checkedAt, now)
  );
}

export type KilleenNeighbor = {
  href: string;
  name: string;
  city: string;
  state: string;
  count: number;
  miles: number;
};

export function matchesKilleenNearby(
  expected: readonly KilleenNeighbor[],
  current: readonly KilleenNeighbor[] | null,
): boolean {
  return (
    current !== null &&
    current.length === expected.length &&
    current.every((yard, index) => {
      const match = expected[index];
      return (
        match !== undefined &&
        yard.href === match.href &&
        yard.name === match.name &&
        yard.city === match.city &&
        yard.state === match.state &&
        yard.count === match.count &&
        Math.round(yard.miles) === Math.round(match.miles)
      );
    })
  );
}
