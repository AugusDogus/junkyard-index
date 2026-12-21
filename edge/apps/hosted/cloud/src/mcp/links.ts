import { PartsAffiliate } from "@junkyard-index/marketing/parts-affiliate";

const MCP_SITE_ORIGIN = "https://junkyardindex.com";

export type McpToolName =
  | "search_salvage_vehicles"
  | "find_nearby_junkyards"
  | "get_yard_inventory"
  | "decode_salvage_vin";

function appendUtm(url: URL, campaign: McpToolName, content?: string): string {
  url.searchParams.set("utm_source", "chatgpt");
  url.searchParams.set("utm_medium", "mcp_plugin");
  url.searchParams.set("utm_campaign", campaign);

  if (content) {
    url.searchParams.set("utm_content", content);
  }

  return url.toString();
}

export function buildSearchLink(
  campaign: McpToolName,
  input: {
    readonly query?: string | null;
    readonly make?: string | null;
    readonly minYear?: number | null;
    readonly maxYear?: number | null;
    readonly state?: string | null;
    readonly yard?: string | null;
    readonly lat?: number | null;
    readonly lng?: number | null;
    readonly radiusMiles?: number | null;
  },
  content?: string,
): string {
  const url = new URL("/search", MCP_SITE_ORIGIN);

  if (input.query?.trim()) url.searchParams.set("q", input.query.trim());

  if (input.make?.trim()) url.searchParams.append("makes[]", input.make.trim());

  if (input.minYear !== null && input.minYear !== undefined) {
    url.searchParams.set("minYear", String(input.minYear));
  }

  if (input.maxYear !== null && input.maxYear !== undefined) {
    url.searchParams.set("maxYear", String(input.maxYear));
  }

  if (input.state?.trim()) url.searchParams.append("states[]", input.state.trim().toUpperCase());

  if (input.yard?.trim()) url.searchParams.append("yards[]", input.yard.trim());

  if (
    input.lat !== null &&
    input.lat !== undefined &&
    input.lng !== null &&
    input.lng !== undefined
  ) {
    url.searchParams.set("lat", String(input.lat));
    url.searchParams.set("lng", String(input.lng));

    if (input.radiusMiles !== null && input.radiusMiles !== undefined) {
      url.searchParams.set("radius", String(input.radiusMiles));
    }
  }

  return appendUtm(url, campaign, content);
}

export function buildYardLink(
  campaign: McpToolName,
  yardPath: string | null | undefined,
  content?: string,
): string {
  const safePath = yardPath && yardPath.startsWith("/") ? yardPath : "/junkyards";
  const url = new URL(safePath, MCP_SITE_ORIGIN);

  return appendUtm(url, campaign, content);
}

export function buildArrivalAlertLink(campaign: McpToolName): string {
  const url = new URL("/pricing", MCP_SITE_ORIGIN);

  return appendUtm(url, campaign, "arrival_alert");
}

export function buildPartBountyLink(campaign: McpToolName): string {
  const url = new URL("/parts-puller", MCP_SITE_ORIGIN);

  return appendUtm(url, campaign, "part_bounty");
}

export function buildEbayFallbackLink(
  vehicleQuery: string | null | undefined,
  ebayCampaignId: string | null | undefined,
): string {
  if (ebayCampaignId) {
    const affiliate = PartsAffiliate.buildEbayMotorsLink({
      campaignId: ebayCampaignId,
      surface: "search_zero",
      vehicleQuery,
    });

    if (affiliate) return affiliate.href;
  }

  const cleaned = PartsAffiliate.cleanVehicleQuery(vehicleQuery);
  const keywords = cleaned ? `${cleaned} parts` : "OEM auto parts";
  const params = new URLSearchParams({ _nkw: keywords });

  return `https://www.ebay.com/sch/6028/i.html?${params.toString()}`;
}

export function resolvePublicPhotoUrl(raw: string | null | undefined): string | null {
  const value = raw?.trim();

  if (!value) return null;

  if (value.startsWith("/")) {
    return `${MCP_SITE_ORIGIN}${value}`;
  }

  const parsed = URL.parse(value);

  if (!parsed || parsed.protocol !== "https:") return null;

  return parsed.toString();
}
