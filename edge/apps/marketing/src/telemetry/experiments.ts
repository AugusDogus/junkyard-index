import { Option, Schema } from "effect";

export const ExperimentId = Schema.Literals(["inline_alert_cta_v1"]);

export type ExperimentId = typeof ExperimentId.Type;

export const ExperimentVariant = Schema.Literals(["control", "contextual_trial"]);

export type ExperimentVariant = typeof ExperimentVariant.Type;

export const ExperimentAssignments = Schema.Struct({
  inline_alert_cta_v1: ExperimentVariant,
});

export type ExperimentAssignments = typeof ExperimentAssignments.Type;

const GeoCountry = Schema.String.check(Schema.isPattern(/^[A-Z]{2}$/u));
const GeoRegion = Schema.String.check(Schema.isPattern(/^[A-Z0-9]{1,4}$/u));

const EdgeGeoEnvelope = Schema.Struct({
  cf: Schema.Struct({
    country: Schema.optionalKey(GeoCountry),
    regionCode: Schema.optionalKey(GeoRegion),
  }),
});

export interface EdgeGeo {
  readonly country?: string;
  readonly region?: string;
}

export interface ExperimentGeoRule {
  readonly countries?: readonly string[];
  readonly regions?: readonly string[];
  readonly geoHoldoutRegions?: readonly string[];
}

export interface ExperimentDefinition {
  readonly id: ExperimentId;
  readonly variants: readonly ExperimentVariant[];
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
  readonly inline_alert_cta_v1?: ExperimentVariant;
}

const COOKIE_NAME = "jyi_exp";
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;
const SEED_PATTERN = /^[a-f0-9]{32}$/u;
const DENIED_CONSENT = new Set(["0", "false", "no", '"0"', '"false"', '"no"']);

const DEFAULT_ASSIGNMENTS: ExperimentAssignments = {
  inline_alert_cta_v1: "control",
};

const definitions: readonly ExperimentDefinition[] = [
  {
    id: "inline_alert_cta_v1",
    variants: ["control", "contextual_trial"],
    weights: [5000, 5000],
  },
];

const decodeAssignmentsJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(ExperimentAssignments),
);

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

function assignVariant(
  seed: string,
  definition: ExperimentDefinition,
  geo: EdgeGeo,
): ExperimentVariant {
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

  let inlineAlert: ExperimentVariant | undefined;

  for (const entry of raw.split(",")) {
    const [id, variant] = entry.split(":");

    if (id === "inline_alert_cta_v1" && Schema.is(ExperimentVariant)(variant)) {
      inlineAlert = variant;
    }
  }

  return inlineAlert ? { inline_alert_cta_v1: inlineAlert } : {};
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
      },
      setCookie: null,
    };
  }

  const existingSeed = readSeedFromCookie(input.cookie);

  const seed =
    existingSeed ??
    (input.generateSeed ? input.generateSeed() : crypto.randomUUID().replaceAll("-", ""));

  const definition = definitions[0];

  const assigned = definition
    ? assignVariant(seed, definition, input.geo)
    : DEFAULT_ASSIGNMENTS.inline_alert_cta_v1;

  return {
    assignments: {
      inline_alert_cta_v1: overrides.inline_alert_cta_v1 ?? assigned,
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

    return Option.isSome(decoded) ? decoded.value : DEFAULT_ASSIGNMENTS;
  } catch {
    return DEFAULT_ASSIGNMENTS;
  }
}

function readDocumentAssignments(): ExperimentAssignments {
  if (!("document" in globalThis)) return DEFAULT_ASSIGNMENTS;

  const raw = document.getElementById("jyi-experiments")?.textContent;

  if (!raw) return DEFAULT_ASSIGNMENTS;

  const decoded = decodeAssignmentsJson(raw);

  return Option.isSome(decoded) ? decoded.value : DEFAULT_ASSIGNMENTS;
}

function primaryExperiment(assignments: ExperimentAssignments): PrimaryExperiment {
  return {
    experiment_id: "inline_alert_cta_v1",
    variant: assignments.inline_alert_cta_v1,
  };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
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
      '<h2 class="text-section leading-[1.02] font-medium lg:col-span-5">' +
      escapeHtml(heading) +
      "</h2>" +
      '<div class="lg:col-span-7">' +
      '<p class="text-ink-2 max-w-[60ch] text-base leading-relaxed text-pretty">' +
      escapeHtml(copy) +
      "</p>" +
      '<div class="mt-6 flex flex-wrap gap-3">' +
      '<a href="' +
      escapeHtml(trialHref) +
      '" class="board-step border-signal-fill bg-signal-fill text-signal-ink inline-flex min-h-12 items-center gap-2 border px-4 font-medium" data-cro-action="start_trial" data-cro-surface="model_page" data-pricing-source="model_page" data-pricing-location="inline_alert" data-pricing-tier="full">Start 7-day free trial</a>' +
      '<a href="' +
      escapeHtml(safeSearchHref) +
      '" class="board-step border-rule-strong inline-flex min-h-12 items-center border px-4 font-medium">' +
      escapeHtml(secondaryLabel) +
      "</a>" +
      "</div>" +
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
    '<h2 class="text-section leading-[1.02] font-medium lg:col-span-5">' +
    escapeHtml(heading) +
    "</h2>" +
    '<div class="lg:col-span-7">' +
    '<p class="text-ink-2 max-w-[60ch] text-base leading-relaxed">' +
    escapeHtml(copy) +
    "</p>" +
    '<div class="mt-6 flex flex-wrap gap-3">' +
    '<a href="' +
    escapeHtml(trialHref) +
    '" class="board-step border-rule-strong bg-ink text-paper inline-flex min-h-11 items-center justify-center gap-2 border px-4 font-medium" data-cro-action="start_trial" data-cro-surface="yard_page" data-pricing-source="yard_page" data-pricing-location="inline_alert" data-pricing-tier="full">Start 7-day free trial</a>' +
    '<a href="' +
    escapeHtml(safeSearchHref) +
    '" class="board-step border-rule-strong inline-flex min-h-11 items-center justify-center gap-2 border px-4 font-medium">' +
    escapeHtml(secondaryLabel) +
    "</a>" +
    "</div>" +
    "</div>"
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
  extractEdgeGeo,
  resolveRequest,
  encodeHeader,
  decodeHeader,
  readDocumentAssignments,
  primaryExperiment,
  indefiniteArticle,
  trialSignupHref,
  renderContextualAlertAsideHtml,
} as const;
