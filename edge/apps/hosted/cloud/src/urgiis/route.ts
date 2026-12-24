import { URGIIS_TENANTS } from "@junkyard-index/crawlers/urgiis-tenant";
import type { NativeAttempt } from "../native-archive/contract.ts";

// This is the response archive boundary. Admission separately matches the exact
// wire target against an independently provisioned route in crawl_budget.
export function urgiisReceiptTenant(
  a: Pick<NativeAttempt, "source" | "method" | "localYards" | "url">,
) {
  if (a.source !== "urgiis" || a.method !== "GET" || a.localYards.length !== 1) return null;
  const tenant = Object.values(URGIIS_TENANTS).find((site) => site.yard.code === a.localYards[0]);
  const u = URL.parse(a.url);

  if (
    !tenant ||
    !u ||
    u.origin !== tenant.origin ||
    u.href !== a.url ||
    u.username ||
    u.password ||
    u.hash ||
    /[%]2f|[%]5c|[%]00/i.test(u.pathname)
  )
    return null;

  if (u.search && (!tenant.cookie || !/^\?cb=[0-9a-f]{16}$/.test(u.search))) return null;

  if (
    u.pathname === tenant.ownerPath ||
    u.pathname === tenant.arrivalsPath ||
    u.pathname === tenant.makesPath
  )
    return tenant;
  const parts = u.pathname.replace(/\/$/, "").split("/");

  return parts[1] === tenant.pathStyle &&
    [3, 4, 6].includes(parts.length) &&
    parts.slice(2).every(Boolean)
    ? tenant
    : null;
}

// December 1 ordinary Vercel provider sends. Each is an observed upper bound
// for this rollout. The 33 private Blob calls never enter the yard budgets.
export const urgiisCeiling = {
  eagle: 3,
  linders: 215,
  chuckran: 162,
  "ace-st-paul": 141,
  chucks: 157,
  higgins: 123,
  lambert: 200,
  norbs: 291,
  stroud: 172,
  tilghmans: 170,
  fitz: 120,
  united: 240,
  "ace-iowa": 200,
  lentini: 220,
  dings: 160,
  premier: 160,
  "junior-sinn": 190,
  az: 120,
} as const;
