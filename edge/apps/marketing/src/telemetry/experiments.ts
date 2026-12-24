import { Option, Schema } from "effect";

export const ExperimentId = Schema.Literals([
  "inline_alert_cta_v1",
  "trial_proof_geo_v1",
  "yard_puller_cta_v1",
]);

export type ExperimentId = typeof ExperimentId.Type;

export const InlineAlertVariant = Schema.Literals(["control", "contextual_trial"]);

export type InlineAlertVariant = typeof InlineAlertVariant.Type;

export const TrialProofVariant = Schema.Literals(["control", "geo_proof_trial"]);

export type TrialProofVariant = typeof TrialProofVariant.Type;

export const YardPullerVariant = Schema.Literals(["control", "contact_row"]);

export type YardPullerVariant = typeof YardPullerVariant.Type;

export const ExperimentVariant = Schema.Literals([
  "control",
  "contextual_trial",
  "geo_proof_trial",
  "contact_row",
]);

export type ExperimentVariant = typeof ExperimentVariant.Type;

export const ExperimentAssignments = Schema.Struct({
  inline_alert_cta_v1: InlineAlertVariant,
  trial_proof_geo_v1: TrialProofVariant,
  yard_puller_cta_v1: YardPullerVariant,
});

export type ExperimentAssignments = typeof ExperimentAssignments.Type;

const ExperimentAssignmentsWire = Schema.Struct({
  inline_alert_cta_v1: InlineAlertVariant,
  trial_proof_geo_v1: TrialProofVariant,
  yard_puller_cta_v1: Schema.optionalKey(YardPullerVariant),
});

const GeoCountry = Schema.String.check(Schema.isPattern(/^[A-Z]{2}$/u));
const GeoRegion = Schema.String.check(Schema.isPattern(/^[A-Z0-9]{1,4}$/u));

const EdgeGeoEnvelope = Schema.Struct({
  cf: Schema.Struct({
    country: Schema.optionalKey(GeoCountry),
    regionCode: Schema.optionalKey(GeoRegion),
  }),
});

export const GeoProofRegion = Schema.Struct({
  code: GeoRegion,
  name: Schema.NonEmptyString,
  yards: Schema.Natural,
  vehicles: Schema.Natural,
  weekly: Schema.Natural,
});

export const GeoProofCatalog = Schema.Struct({
  totalYards: Schema.Natural,
  totalVehicles: Schema.Natural,
  totalWeekly: Schema.Natural,
  regions: Schema.Array(GeoProofRegion),
});

export type GeoProofCatalog = typeof GeoProofCatalog.Type;

export interface EdgeGeo {
  readonly country?: string;
  readonly region?: string;
}

export interface ExperimentGeoRule {
  readonly countries?: readonly string[];
  readonly regions?: readonly string[];
  readonly geoHoldoutRegions?: readonly string[];
}

export interface ExperimentDefinition<V extends ExperimentVariant = ExperimentVariant> {
  readonly id: ExperimentId;
  readonly variants: readonly V[];
  readonly weights: readonly number[];
  readonly geo?: ExperimentGeoRule;
}

export interface ResolvedExperiments {
  readonly assignments: ExperimentAssignments;
  readonly setCookie: string | null;
}

export interface PrimaryExperiment {
  readonly experiment_id: ExperimentId;
  readonly variant: ExperimentVariant;
}

interface PreviewOverrides {
  readonly inline_alert_cta_v1?: InlineAlertVariant;
  readonly trial_proof_geo_v1?: TrialProofVariant;
  readonly yard_puller_cta_v1?: YardPullerVariant;
}

const COOKIE_NAME = "jyi_exp";
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;
const SEED_PATTERN = /^[a-f0-9]{32}$/u;
const DENIED_CONSENT = new Set(["0", "false", "no", '"0"', '"false"', '"no"']);
const HIGH_DENSITY_MIN_YARDS = 3;

const DEFAULT_ASSIGNMENTS: ExperimentAssignments = {
  inline_alert_cta_v1: "control",
  trial_proof_geo_v1: "control",
  yard_puller_cta_v1: "control",
};

const inlineAlertDefinition: ExperimentDefinition<InlineAlertVariant> = {
  id: "inline_alert_cta_v1",
  variants: ["control", "contextual_trial"],
  weights: [5000, 5000],
};

const trialProofDefinition: ExperimentDefinition<TrialProofVariant> = {
  id: "trial_proof_geo_v1",
  variants: ["control", "geo_proof_trial"],
  weights: [5000, 5000],
};

const yardPullerDefinition: ExperimentDefinition<YardPullerVariant> = {
  id: "yard_puller_cta_v1",
  variants: ["control", "contact_row"],
  weights: [5000, 5000],
};

const definitions: readonly ExperimentDefinition[] = [
  inlineAlertDefinition,
  trialProofDefinition,
  yardPullerDefinition,
];

const decodeAssignmentsJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(ExperimentAssignmentsWire),
);

function normalizeAssignments(wire: typeof ExperimentAssignmentsWire.Type): ExperimentAssignments {
  return {
    inline_alert_cta_v1: wire.inline_alert_cta_v1,
    trial_proof_geo_v1: wire.trial_proof_geo_v1,
    yard_puller_cta_v1: wire.yard_puller_cta_v1 ?? DEFAULT_ASSIGNMENTS.yard_puller_cta_v1,
  };
}

const decodeGeoProofJson = Schema.decodeUnknownOption(Schema.fromJsonString(GeoProofCatalog));

const decodeEdgeGeoEnvelope = Schema.decodeUnknownOption(EdgeGeoEnvelope);

function fnv1a(input: string): number {
  let hash = 0x811c9dc5;

  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }

  return hash >>> 0;
}

function bucketFor(seed: string, experimentId: ExperimentId): number {
  return fnv1a(seed + ":" + experimentId) % 10000;
}

function assignVariant<V extends ExperimentVariant>(
  seed: string,
  definition: ExperimentDefinition<V>,
  geo: EdgeGeo,
): V | "control" {
  if (definition.geo) {
    const { countries, regions, geoHoldoutRegions } = definition.geo;

    if (countries && (!geo.country || !countries.includes(geo.country))) return "control";

    if (regions && (!geo.region || !regions.includes(geo.region))) return "control";

    if (geoHoldoutRegions && geo.region && geoHoldoutRegions.includes(geo.region)) return "control";
  }

  const slot = bucketFor(seed, definition.id);
  let cursor = 0;

  for (let index = 0; index < definition.variants.length; index += 1) {
    cursor += definition.weights[index] ?? 0;

    if (slot < cursor) return definition.variants[index] ?? "control";
  }

  return "control";
}

function parseCookieHeader(cookieHeader: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();

  if (!cookieHeader) return cookies;

  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const equals = trimmed.indexOf("=");

    if (equals <= 0) continue;

    const name = trimmed.slice(0, equals).trim();
    const value = trimmed.slice(equals + 1).trim();

    if (name) cookies.set(name, value);
  }

  return cookies;
}

function hasPrivacyOptOut(headers: {
  readonly dnt?: string | undefined;
  readonly secGpc?: string | undefined;
  readonly cookie?: string | undefined;
}): boolean {
  if (headers.dnt === "1" || headers.secGpc === "1") return true;

  const cookies = parseCookieHeader(headers.cookie);

  for (const [name, rawValue] of cookies) {
    if (!name.startsWith("__ph_opt_in_out_")) continue;

    try {
      if (DENIED_CONSENT.has(decodeURIComponent(rawValue))) return true;
    } catch {
      return true;
    }
  }

  return false;
}

function readSeedFromCookie(cookieHeader: string | undefined): string | null {
  const raw = parseCookieHeader(cookieHeader).get(COOKIE_NAME);

  return raw && SEED_PATTERN.test(raw) ? raw : null;
}

function buildSeedCookie(seed: string, secure: boolean): string {
  return (
    COOKIE_NAME +
    "=" +
    seed +
    "; Path=/; Max-Age=" +
    COOKIE_MAX_AGE_SECONDS +
    "; SameSite=Lax" +
    (secure ? "; Secure" : "")
  );
}

function parsePreviewOverride(searchParams: URLSearchParams): PreviewOverrides {
  const raw = searchParams.get(COOKIE_NAME);

  if (!raw) return {};

  let inlineAlert: InlineAlertVariant | undefined;
  let trialProof: TrialProofVariant | undefined;
  let yardPuller: YardPullerVariant | undefined;

  for (const entry of raw.split(",")) {
    const [id, variant] = entry.split(":");

    if (id === "inline_alert_cta_v1" && Schema.is(InlineAlertVariant)(variant)) {
      inlineAlert = variant;
    }

    if (id === "trial_proof_geo_v1" && Schema.is(TrialProofVariant)(variant)) {
      trialProof = variant;
    }

    if (id === "yard_puller_cta_v1" && Schema.is(YardPullerVariant)(variant)) {
      yardPuller = variant;
    }
  }

  return {
    ...(inlineAlert ? { inline_alert_cta_v1: inlineAlert } : undefined),
    ...(trialProof ? { trial_proof_geo_v1: trialProof } : undefined),
    ...(yardPuller ? { yard_puller_cta_v1: yardPuller } : undefined),
  };
}

function extractEdgeGeo(envelope: Option.Option<typeof EdgeGeoEnvelope.Type>): EdgeGeo {
  if (Option.isNone(envelope)) return {};

  return {
    ...(envelope.value.cf.country ? { country: envelope.value.cf.country } : undefined),
    ...(envelope.value.cf.regionCode ? { region: envelope.value.cf.regionCode } : undefined),
  };
}

function resolveRequest(input: {
  readonly cookie?: string | undefined;
  readonly dnt?: string | undefined;
  readonly secGpc?: string | undefined;
  readonly crawler: boolean;
  readonly secure: boolean;
  readonly allowOverride: boolean;
  readonly searchParams: URLSearchParams;
  readonly geo: EdgeGeo;
  readonly generateSeed?: () => string;
}): ResolvedExperiments {
  const overrides = input.allowOverride ? parsePreviewOverride(input.searchParams) : {};

  if (input.crawler || hasPrivacyOptOut(input)) {
    return {
      assignments: {
        inline_alert_cta_v1:
          overrides.inline_alert_cta_v1 ?? DEFAULT_ASSIGNMENTS.inline_alert_cta_v1,
        trial_proof_geo_v1: overrides.trial_proof_geo_v1 ?? DEFAULT_ASSIGNMENTS.trial_proof_geo_v1,
        yard_puller_cta_v1: overrides.yard_puller_cta_v1 ?? DEFAULT_ASSIGNMENTS.yard_puller_cta_v1,
      },
      setCookie: null,
    };
  }

  const existingSeed = readSeedFromCookie(input.cookie);

  const seed =
    existingSeed ??
    (input.generateSeed ? input.generateSeed() : crypto.randomUUID().replaceAll("-", ""));

  const inlineAssigned = assignVariant(seed, inlineAlertDefinition, input.geo);
  const trialAssigned = assignVariant(seed, trialProofDefinition, input.geo);
  const yardPullerAssigned = assignVariant(seed, yardPullerDefinition, input.geo);

  return {
    assignments: {
      inline_alert_cta_v1: overrides.inline_alert_cta_v1 ?? inlineAssigned,
      trial_proof_geo_v1: overrides.trial_proof_geo_v1 ?? trialAssigned,
      yard_puller_cta_v1: overrides.yard_puller_cta_v1 ?? yardPullerAssigned,
    },
    setCookie: existingSeed ? null : buildSeedCookie(seed, input.secure),
  };
}

function encodeHeader(assignments: ExperimentAssignments): string {
  return encodeURIComponent(JSON.stringify(assignments));
}

function decodeHeader(raw: string | undefined): ExperimentAssignments {
  if (!raw) return DEFAULT_ASSIGNMENTS;

  try {
    const decoded = decodeAssignmentsJson(decodeURIComponent(raw));

    return Option.isSome(decoded) ? normalizeAssignments(decoded.value) : DEFAULT_ASSIGNMENTS;
  } catch {
    return DEFAULT_ASSIGNMENTS;
  }
}

function readDocumentAssignments(): ExperimentAssignments {
  if (!("document" in globalThis)) return DEFAULT_ASSIGNMENTS;

  const raw = document.getElementById("jyi-experiments")?.textContent;

  if (!raw) return DEFAULT_ASSIGNMENTS;

  const decoded = decodeAssignmentsJson(raw);

  return Option.isSome(decoded) ? normalizeAssignments(decoded.value) : DEFAULT_ASSIGNMENTS;
}

function primaryExperiment(
  assignments: ExperimentAssignments,
  id: ExperimentId = "inline_alert_cta_v1",
): PrimaryExperiment {
  if (id === "trial_proof_geo_v1") {
    return { experiment_id: "trial_proof_geo_v1", variant: assignments.trial_proof_geo_v1 };
  }

  if (id === "yard_puller_cta_v1") {
    return { experiment_id: "yard_puller_cta_v1", variant: assignments.yard_puller_cta_v1 };
  }

  return { experiment_id: "inline_alert_cta_v1", variant: assignments.inline_alert_cta_v1 };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

const HTML_NAMED_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
]);

/**
 * Decodes HTML character references returned raw by Cloudflare's HTMLRewriter
 * `element.getAttribute(...)` so downstream URL builders and HTML renderers do
 * not double-escape entities like `&#x27;` or `&amp;`.
 */
function decodeHtmlAttribute(raw: string): string {
  if (!raw.includes("&")) return raw;

  return raw.replace(
    /&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(amp|lt|gt|quot|apos));/gu,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (named !== undefined) return HTML_NAMED_ENTITIES.get(named) ?? match;

      const codePoint =
        hex !== undefined
          ? Number.parseInt(hex, 16)
          : dec !== undefined
            ? Number.parseInt(dec, 10)
            : Number.NaN;

      if (
        !Number.isInteger(codePoint) ||
        codePoint <= 0 ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        return match;
      }

      return String.fromCodePoint(codePoint);
    },
  );
}

function indefiniteArticle(phrase: string): "a" | "an" {
  return /^[aeiou]/iu.test(phrase.trim()) ? "an" : "a";
}

function trialSignupHref(hasSession: boolean): string {
  const subscribe = "/subscribe?tier=full&interval=annual";

  return hasSession ? subscribe : "/auth/sign-up?returnTo=" + encodeURIComponent(subscribe);
}

function renderContextualAlertAsideHtml(input: {
  readonly surface: "model_page" | "yard_page";
  readonly subject: string;
  readonly place?: string | undefined;
  readonly city?: string | undefined;
  readonly searchHref: string;
  readonly hasSession: boolean;
  readonly affiliateFooterHtml?: string | null | undefined;
}): string {
  const subject = input.subject.trim();
  const safeSearchHref = input.searchHref.startsWith("/") ? input.searchHref : "/search";
  const trialHref = trialSignupHref(input.hasSession);

  if (input.surface === "model_page") {
    const vehiclePhrase = subject
      ? indefiniteArticle(subject) + " " + subject
      : "a matching vehicle";

    const heading = "Notify me when " + vehiclePhrase + " arrives nearby";

    const copy =
      "Get email or Discord alerts the day " +
      vehiclePhrase +
      " hits a yard we track. Start a 7-day free trial on Full.";

    const secondaryLabel = subject ? "Search every " + subject : "Search inventory";

    return (
      '<h2 class="text-section leading-tight font-semibold lg:col-span-5">' +
      escapeHtml(heading) +
      "</h2>" +
      '<div class="lg:col-span-7">' +
      '<p class="text-muted-foreground max-w-[60ch] text-sm leading-relaxed text-pretty sm:text-base">' +
      escapeHtml(copy) +
      "</p>" +
      '<div class="mt-5 flex flex-col gap-2.5 sm:flex-row sm:justify-end">' +
      '<a href="' +
      escapeHtml(safeSearchHref) +
      '" class="inline-flex h-10 shrink-0 items-center justify-center rounded-lg border border-border bg-background px-4 text-sm font-medium whitespace-nowrap transition-colors hover:bg-muted hover:text-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50">' +
      escapeHtml(secondaryLabel) +
      "</a>" +
      '<a href="' +
      escapeHtml(trialHref) +
      '" class="inline-flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-transparent bg-primary px-4 text-sm font-medium text-primary-foreground whitespace-nowrap transition-colors hover:bg-primary/85" data-cro-action="start_trial" data-cro-surface="model_page" data-pricing-source="model_page" data-pricing-location="inline_alert" data-pricing-tier="full">Start 7-day free trial</a>' +
      "</div>" +
      (input.affiliateFooterHtml ?? "") +
      "</div>"
    );
  }

  const place = (input.place ?? "").trim() || "this yard";
  const city = (input.city ?? "").trim();

  const vehiclePhrase = subject ? indefiniteArticle(subject) + " " + subject : "a matching car";

  const heading = "Notify me when " + vehiclePhrase + " arrives at " + place;

  const nearbyPhrase = city ? " or nearby " + city + " yards" : " or any other yard we track";

  const copy =
    "Get email or Discord alerts when new " +
    (subject ? subject + " " : "") +
    "arrivals hit " +
    place +
    nearbyPhrase +
    ". Start a 7-day free trial on Full.";

  const secondaryLabel = subject ? "Search every " + subject : "Search every yard";

  return (
    '<h2 class="text-section leading-tight font-semibold lg:col-span-5">' +
    escapeHtml(heading) +
    "</h2>" +
    '<div class="lg:col-span-7">' +
    '<p class="text-muted-foreground max-w-[60ch] text-sm leading-relaxed text-pretty sm:text-base">' +
    escapeHtml(copy) +
    "</p>" +
    '<div class="mt-5 flex flex-col gap-2.5 sm:flex-row sm:justify-end">' +
    '<a href="' +
    escapeHtml(safeSearchHref) +
    '" class="inline-flex h-10 shrink-0 items-center justify-center rounded-lg border border-border bg-background px-4 text-sm font-medium whitespace-nowrap transition-colors hover:bg-muted hover:text-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50">' +
    escapeHtml(secondaryLabel) +
    "</a>" +
    '<a href="' +
    escapeHtml(trialHref) +
    '" class="inline-flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-transparent bg-primary px-4 text-sm font-medium text-primary-foreground whitespace-nowrap transition-colors hover:bg-primary/85" data-cro-action="start_trial" data-cro-surface="yard_page" data-pricing-source="yard_page" data-pricing-location="inline_alert" data-pricing-tier="full">Start 7-day free trial</a>' +
    "</div>" +
    "</div>"
  );
}

function renderYardHeaderAlertHtml(input: {
  readonly subject: string;
  readonly hasSession: boolean;
}): string {
  const subject = input.subject.trim();
  const trialHref = trialSignupHref(input.hasSession);

  const label = subject
    ? `Get ${subject} arrival alerts for this yard (7-day free trial)`
    : "Get arrival alerts for this yard (7-day free trial)";

  return (
    '<p class="mt-2 text-sm">' +
    '<a href="' +
    escapeHtml(trialHref) +
    '" class="board-step text-ink hover:text-signal inline-flex min-h-11 items-center font-medium underline underline-offset-4" data-exp-cta="inline_alert_cta_v1" data-exp-surface="yard_header" data-cro-action="start_trial" data-cro-surface="yard_header" data-pricing-source="yard_header" data-pricing-location="inline_alert" data-pricing-tier="full">' +
    escapeHtml(label) +
    "</a>" +
    "</p>"
  );
}

function renderPricingGeoProofHtml(catalog: GeoProofCatalog | null, geo: EdgeGeo): string {
  const local =
    catalog && geo.region
      ? catalog.regions.find(
          (entry) => entry.code === geo.region && entry.yards >= HIGH_DENSITY_MIN_YARDS,
        )
      : undefined;

  const headline = local
    ? local.weekly > 0
      ? `Tracking ${local.yards.toLocaleString("en-US")} yards and ${local.weekly.toLocaleString("en-US")} new donor arrivals this week in ${local.name}.`
      : `Tracking ${local.yards.toLocaleString("en-US")} yards and ${local.vehicles.toLocaleString("en-US")} live vehicles in ${local.name}.`
    : catalog && catalog.totalYards > 0
      ? catalog.totalWeekly > 0
        ? `Tracking ${catalog.totalYards.toLocaleString("en-US")} yards and ${catalog.totalWeekly.toLocaleString("en-US")} new donor arrivals this week across North America.`
        : `Tracking ${catalog.totalYards.toLocaleString("en-US")} yards and ${catalog.totalVehicles.toLocaleString("en-US")} live donor vehicles, rechecked daily.`
      : "Live donor inventory across self-service and regional salvage yards, rechecked daily.";

  return (
    '<div class="bg-card border-border mt-6 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 rounded-xl border px-4 py-3 text-sm" data-exp-rendered="trial_proof_geo_v1" data-exp-geo="' +
    escapeHtml(local ? local.code : "national") +
    '">' +
    '<p class="text-foreground font-medium text-pretty">' +
    escapeHtml(headline) +
    "</p>" +
    '<p class="text-muted-foreground text-xs sm:text-sm">Full includes a 7-day free trial ($0 today, cancel anytime).</p>' +
    "</div>"
  );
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

function renderYardPullerContactRowHtml(input: {
  readonly yardName: string;
  readonly city: string;
  readonly state: string;
  readonly hasChain: boolean;
}): string {
  const href = pullerSignupHref({
    yard: input.yardName,
    city: input.city,
    state: input.state,
  });

  const hasChainAttr = input.hasChain ? "true" : "false";

  const containerClass = input.hasChain
    ? "mt-2.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm"
    : "border-border mt-4 flex flex-wrap items-center gap-x-1.5 gap-y-1 border-t pt-3 text-sm";

  return (
    '<p class="' +
    containerClass +
    '" data-puller-cta="yard_puller_cta_v1" data-puller-surface="contact_row" data-puller-has-chain="' +
    hasChainAttr +
    '">' +
    '<svg aria-hidden="true" class="text-muted-foreground size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.106-3.105c.32-.322.863-.22.983.218a6 6 0 0 1-8.259 7.057l-7.91 7.91a1 1 0 0 1-2.999-3l7.91-7.91a6 6 0 0 1 7.057-8.259c.438.12.54.662.219.984z"/></svg>' +
    '<span class="text-muted-foreground">Here often?</span>' +
    '<a href="' +
    escapeHtml(href) +
    '" rel="nofollow" class="text-foreground decoration-border hover:decoration-foreground inline-flex items-center gap-1 font-medium underline underline-offset-4 transition-colors" data-puller-click="yard_puller_cta_v1" data-puller-has-chain="' +
    hasChainAttr +
    '">Get paid to pull parts<svg aria-hidden="true" class="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg></a>' +
    "</p>"
  );
}

export const Experiments = {
  cookieName: COOKIE_NAME,
  defaults: DEFAULT_ASSIGNMENTS,
  definitions,
  bucketFor,
  assignVariant,
  hasPrivacyOptOut,
  decodeEdgeGeoEnvelope,
  decodeGeoProofJson,
  extractEdgeGeo,
  resolveRequest,
  encodeHeader,
  decodeHeader,
  readDocumentAssignments,
  primaryExperiment,
  decodeHtmlAttribute,
  indefiniteArticle,
  trialSignupHref,
  pullerSignupHref,
  renderContextualAlertAsideHtml,
  renderYardHeaderAlertHtml,
  renderYardPullerContactRowHtml,
  renderPricingGeoProofHtml,
} as const;
