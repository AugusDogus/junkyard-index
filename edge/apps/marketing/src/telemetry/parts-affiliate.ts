import { Option, Schema } from "effect";

const CampaignId = Schema.String.check(Schema.isPattern(/^\d{6,14}$/u));

const AffiliateConfigSchema = Schema.Struct({
  ebayCampaignId: Schema.NullOr(CampaignId),
});

export type PartsAffiliateConfig = typeof AffiliateConfigSchema.Type;

export type AffiliateSurface = "search_zero" | "search_thin" | "model_page" | "yard_page";

export interface AffiliateLinkModel {
  readonly href: string;
  readonly vehicleLabel: string | null;
  readonly hasVehicleContext: boolean;
}

const PREVIEW_CAMPAIGN_ID = "5330000000";
const VIN_PATTERN = /^[A-HJ-NPR-Z0-9]{11,17}$/iu;
const DEFAULT_CONFIG: PartsAffiliateConfig = { ebayCampaignId: null };

const decodeConfigJson = Schema.decodeUnknownOption(Schema.fromJsonString(AffiliateConfigSchema));

function parseCampaignId(raw: string | undefined): string | null {
  const trimmed = raw?.trim();

  if (!trimmed) return null;

  return Schema.is(CampaignId)(trimmed) ? trimmed : null;
}

function resolveConfig(input: {
  readonly envCampaignId?: string | undefined;
  readonly allowPreviewOverride: boolean;
  readonly searchParams: URLSearchParams;
}): PartsAffiliateConfig {
  const fromEnv = parseCampaignId(input.envCampaignId);

  if (fromEnv) return { ebayCampaignId: fromEnv };

  if (input.allowPreviewOverride && input.searchParams.get("jyi_affiliate") === "preview") {
    return { ebayCampaignId: PREVIEW_CAMPAIGN_ID };
  }

  return DEFAULT_CONFIG;
}

function encodeHeader(config: PartsAffiliateConfig): string {
  return encodeURIComponent(JSON.stringify(config));
}

function decodeHeader(raw: string | undefined): PartsAffiliateConfig {
  if (!raw) return DEFAULT_CONFIG;

  try {
    const decoded = decodeConfigJson(decodeURIComponent(raw));

    return Option.isSome(decoded) ? decoded.value : DEFAULT_CONFIG;
  } catch {
    return DEFAULT_CONFIG;
  }
}

function readDocumentConfig(): PartsAffiliateConfig {
  if (!("document" in globalThis)) return DEFAULT_CONFIG;

  const raw = document.getElementById("jyi-affiliate")?.textContent;

  if (!raw) return DEFAULT_CONFIG;

  const decoded = decodeConfigJson(raw);

  return Option.isSome(decoded) ? decoded.value : DEFAULT_CONFIG;
}

function cleanVehicleQuery(raw: string | null | undefined): string | null {
  if (!raw) return null;

  const collapsed = raw
    .replace(/[^a-zA-Z0-9\s-]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();

  if (!collapsed || collapsed.length > 56 || VIN_PATTERN.test(collapsed)) return null;

  return collapsed;
}

function buildEbayMotorsLink(input: {
  readonly campaignId: string;
  readonly surface: AffiliateSurface;
  readonly vehicleQuery?: string | null | undefined;
}): AffiliateLinkModel | null {
  if (!Schema.is(CampaignId)(input.campaignId)) return null;

  const vehicleLabel = cleanVehicleQuery(input.vehicleQuery);
  const keywords = vehicleLabel ? vehicleLabel + " parts" : "OEM auto parts";

  const params = new URLSearchParams({
    _nkw: keywords,
    mkcid: "1",
    mkrid: "711-53200-19255-0",
    siteid: "0",
    campid: input.campaignId,
    customid: "jyi_" + input.surface,
    toolid: "10001",
    mkevt: "1",
  });

  return {
    href: "https://www.ebay.com/sch/6028/i.html?" + params.toString(),
    vehicleLabel,
    hasVehicleContext: vehicleLabel !== null,
  };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function renderModelAffiliateHtml(input: {
  readonly campaignId: string;
  readonly surface: AffiliateSurface;
  readonly subject: string;
}): string | null {
  const link = buildEbayMotorsLink({
    campaignId: input.campaignId,
    surface: input.surface,
    vehicleQuery: input.subject,
  });

  if (!link) return null;

  const heading = link.vehicleLabel
    ? "Need " + link.vehicleLabel + " parts shipped today?"
    : "Need the part shipped today?";

  const copy = link.vehicleLabel
    ? "If local yards are picked over, search eBay Motors for " +
      link.vehicleLabel +
      " parts shipped directly to your door."
    : "If local yards are picked over, search eBay Motors for OEM replacement parts shipped directly.";

  const ctaLabel = link.vehicleLabel
    ? "Search eBay Motors for " + link.vehicleLabel + " parts"
    : "Search eBay Motors parts";

  return (
    '<aside class="border-rule bg-paper-2 mt-6 flex flex-wrap items-center justify-between gap-x-8 gap-y-4 border p-5 sm:p-6" aria-label="Parts shipping fallback">' +
    '<div class="max-w-[58ch]">' +
    '<h2 class="text-base font-medium leading-snug">' +
    escapeHtml(heading) +
    "</h2>" +
    '<p class="text-ink-2 mt-1.5 text-sm leading-relaxed">' +
    escapeHtml(copy) +
    "</p>" +
    '<p class="text-ink-3 mt-1.5 text-xs">Affiliate link. Junkyard Index may earn a commission at no extra cost to you.</p>' +
    "</div>" +
    '<a href="' +
    escapeHtml(link.href) +
    '" target="_blank" rel="noopener noreferrer sponsored" class="board-step border-rule-strong inline-flex min-h-11 shrink-0 items-center gap-2 border px-4 text-sm font-medium" data-affiliate-partner="ebay_motors" data-affiliate-surface="' +
    escapeHtml(input.surface) +
    '" data-affiliate-has-vehicle="' +
    (link.hasVehicleContext ? "true" : "false") +
    '">' +
    escapeHtml(ctaLabel) +
    "</a>" +
    "</aside>"
  );
}

export const PartsAffiliate = {
  defaults: DEFAULT_CONFIG,
  parseCampaignId,
  resolveConfig,
  encodeHeader,
  decodeHeader,
  readDocumentConfig,
  cleanVehicleQuery,
  buildEbayMotorsLink,
  renderModelAffiliateHtml,
} as const;
