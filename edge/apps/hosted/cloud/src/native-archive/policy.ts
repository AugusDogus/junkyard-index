import { singleCatalogSources } from "@junkyard-index/crawlers/single-catalog-source";
import {
  pickapartvaDocumentYards,
  PICKAPARTVA_DOCUMENT_BYTES,
} from "@junkyard-index/crawlers/pickapartva-yard";
import { hollanderCardPolicy } from "./hollander.ts";
import { urgiisReceiptTenant } from "../urgiis/route.ts";
import type { NativeAttempt } from "./contract.ts";

const jsonLimit = 8 * 1024 * 1024;
const row52Directory = "/odata/Locations/Row52.Search(postalCode='null',%20distance=0)";
const positive = /^[1-9]\d*$/;

function row52(a: NativeAttempt, u: URL) {
  if (a.method !== "GET" || u.origin !== "https://api.row52.com") return false;
  const q = u.searchParams;
  const skip = q.get("$skip") ?? "0";
  const count = q.get("$count");
  const directory = u.pathname === row52Directory;
  const size = directory ? 100 : 1000;

  const keys = [
    "$filter",
    "$orderby",
    "$top",
    "$skip",
    "$count",
    ...(directory ? [] : ["$expand"]),
  ];

  if (
    [...q.keys()].some((k) => !keys.includes(k) || q.getAll(k).length !== 1) ||
    q.get("$top") !== String(size) ||
    !/^(0|[1-9]\d*)$/.test(skip) ||
    !Number.isSafeInteger(Number(skip)) ||
    Number(skip) % size !== 0 ||
    (count !== null && count !== "true")
  )
    return false;

  if (directory)
    return (
      a.localYards.length === 0 &&
      q.get("$filter") === "isPublishable eq true" &&
      q.get("$orderby") === "name asc"
    );

  if (
    u.pathname !== "/odata/Vehicles" ||
    q.get("$orderby") !== "dateAdded desc" ||
    q.get("$expand") !== "model($expand=make),location($expand=state),images" ||
    !q.has("$skip") ||
    a.localYards.length < 1 ||
    a.localYards.length > 19 ||
    a.localYards.some((id) => !positive.test(id))
  )
    return false;
  const filter = q.get("$filter") ?? "";

  const clauses =
    /^isActive eq true and \(locationId eq ([1-9]\d*(?: or locationId eq [1-9]\d*)*)\)$/.exec(
      filter,
    )?.[1];

  const ids = clauses?.split(" or locationId eq ").sort();

  return (
    ids !== undefined &&
    ids.length === a.localYards.length &&
    ids.every((id, i) => id === a.localYards[i])
  );
}

function pullapart(a: NativeAttempt, u: URL) {
  if (a.localYards.length === 0 && a.method === "GET") {
    return u.href === "https://externalinterchangeservice.pullapart.com/interchange/GetLocations" ||
      /^https:\/\/api\.zippopotam\.us\/us\/\d{5}$/.test(u.href)
      ? "required"
      : null;
  }

  if (a.localYards.length !== 1) return null;
  const yard = a.localYards[0];

  if (!yard || !positive.test(yard)) return null;

  if (u.origin === "https://inventoryservice.pullapart.com") {
    if (a.method === "POST" && u.pathname === "/Vehicle/Search" && !u.search) return "required";

    if (a.method !== "GET") return null;

    if (u.pathname === "/Make/OnYard" && u.search === "?locations=" + yard) return "required";
    const detail = /^\/VehicleExtendedInfo\/([1-9]\d*)\/[1-9]\d*\/[1-9]\d*$/.exec(u.pathname);

    return detail?.[1] === yard && !u.search ? "optional" : null;
  }

  const image =
    /^\?locID=([1-9]\d*)&ticketID=[1-9]\d*&lineID=[1-9]\d*&programID=35&imageIndex=1$/.exec(
      u.search,
    );

  return a.method === "GET" &&
    u.origin === "https://imageservice.pullapart.com" &&
    u.pathname === "/img/retrieveimage/" &&
    image?.[1] === yard
    ? "optional"
    : null;
}

type Policy = {
  media: readonly string[];
  optional404: boolean;
  limit: number;
  retain: boolean;
};

const json = (limit: number, optional404 = false): Policy => ({
  media: ["application/json"],
  optional404,
  limit,
  retain: true,
});

function autoRecycler(a: NativeAttempt, u: URL): Policy | null {
  const limit = 16 * 1024 * 1024;
  const api = "https://zqfzqcyteuemzbnwtmcr.supabase.co";

  const directory =
    api +
    "/rest/v1/yards?select=id,slug,display_name,organization_id,address,city,state,website_url,phone,data&customer_facing_visible=eq.true";

  const legacyId = /^1348695171700984260__LOOKUP__\d+x\d+$/;
  const arioId = /^ario:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

  if (a.method === "GET" && !a.localYards.length) {
    if (u.href === directory) return json(limit);
    const html = u.href === "https://ario.autorecycler.io/";

    if (html || /^https:\/\/ario\.autorecycler\.io\/assets\/index-[\w-]+\.js$/.test(u.href))
      return {
        limit,
        optional404: false,
        retain: false,
        media: html ? ["text/html"] : ["application/javascript", "text/javascript"],
      };
  }

  if (a.method !== "POST") return null;

  if (u.href === "https://app.autorecycler.io/elasticsearch/msearch" && !a.localYards.length)
    return json(limit);

  if (!a.localYards.length) return null;

  if (
    u.href === "https://app.autorecycler.io/elasticsearch/mget" &&
    a.localYards.every((id) => legacyId.test(id))
  )
    return json(limit);

  return u.href === api + "/functions/v1/search-inventory" &&
    a.localYards.every((id) => legacyId.test(id) || arioId.test(id))
    ? json(limit)
    : null;
}

const chesterfieldCatalog = "https://chesterfieldauto.com/search-our-inventory-by-location";
const selectedMake = /^\?SelectedMake\.Id=[1-9][0-9]{0,5}$/;

export function isChesterfieldCatalog(a: NativeAttempt) {
  return (
    a.source === "chesterfield" &&
    !a.localYards.length &&
    a.url.startsWith(chesterfieldCatalog) &&
    selectedMake.test(a.url.slice(chesterfieldCatalog.length))
  );
}

export function archivePolicy(
  a: NativeAttempt,
  operation: "upload" | "replay" = "upload",
): Policy | null {
  const u = new URL(a.url);

  if (a.source === "hollanderstores") return hollanderCardPolicy(a);

  if (a.source === "urgiis")
    return urgiisReceiptTenant(a)
      ? { media: ["text/html"], limit: 4 * 1024 * 1024, retain: true, optional404: false }
      : null;

  if (a.source === "autorecycler") return autoRecycler(a, u);

  if (a.source === "row52") return row52(a, u) ? json(jsonLimit) : null;

  if (a.source === "army" || a.source === "partsgalore") {
    const catalog = singleCatalogSources[a.source];

    return a.stack === "cloudflare" &&
      a.method === "GET" &&
      a.url === catalog.url &&
      a.localYards.length === 1 &&
      a.localYards[0] === catalog.yard.code
      ? { media: ["text/html"], limit: catalog.maximumBytes, retain: true, optional404: false }
      : null;
  }

  if (a.source === "pickapartva") {
    const yards = pickapartvaDocumentYards(a.url);

    return a.method === "GET" &&
      yards?.length === a.localYards.length &&
      yards.every((code, index) => a.localYards[index] === code)
      ? {
          media: ["text/html"],
          limit: PICKAPARTVA_DOCUMENT_BYTES,
          retain: true,
          optional404: false,
        }
      : null;
  }

  if (
    a.source === "chesterfield" &&
    !a.localYards.length &&
    (isChesterfieldCatalog(a) ||
      (operation === "replay" && a.url === chesterfieldCatalog) ||
      (a.method === "GET" && u.href === "https://chesterfieldauto.com/newest-cars"))
  ) {
    return { media: ["text/html"], limit: 8_000_000, retain: true, optional404: false };
  }

  if (a.source !== "pullapart") return null;
  const role = pullapart(a, u);

  return role ? json(jsonLimit, role === "optional") : null;
}
