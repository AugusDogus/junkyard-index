import { mix, seedOf } from "../components/stand-in/seed.ts";
import { siteOrigin } from "./site-origin.ts";

export const socialCardAssetPath = "/social-card.png";
export const openGraphImagePath = "/opengraph-image";
export const socialCardPath = "/social-card-v2.png";
export const socialCardUrl = `${siteOrigin}${socialCardPath}`;

/** Version segment for dynamic OG images. Bump to bust social caches on visual changes. */
export const ogImageVersion = "v1";
export const ogImagePrefix = `/og/${ogImageVersion}`;

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const MAX_SLUG_LENGTH = 80;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const BOUNTY_TOKEN_RE = /^[0-9a-f]{12}$/u;
const YARD_CANONICAL_RE = /^\/junkyards\/([a-z0-9]+(?:-[a-z0-9]+)*)\/([a-z0-9]+(?:-[a-z0-9]+)*)$/u;

function isValidSlug(value: string): boolean {
  return value.length > 0 && value.length <= MAX_SLUG_LENGTH && SLUG_RE.test(value);
}

export function isValidBountyOgId(value: string): boolean {
  return UUID_V4_RE.test(value);
}

export function isOgImagePath(path: string): boolean {
  return path.startsWith(`${ogImagePrefix}/`) && path.endsWith(".png");
}

export function formatCityState(city: string | null, state: string | null): string | null {
  const cleanCity = city?.trim() ?? "";
  const cleanState = state?.trim().toUpperCase() ?? "";

  if (cleanCity && cleanState) return `${cleanCity}, ${cleanState}`;

  if (cleanCity) return cleanCity;

  if (cleanState) return cleanState;

  return null;
}

export interface BountyOgTokenInput {
  readonly status: string;
  readonly partName: string;
  readonly yearMin: number;
  readonly yearMax: number;
  readonly make: string;
  readonly model: string;
  readonly bountyCents: number;
  readonly destinationCity: string | null;
  readonly destinationState: string | null;
}

/**
 * Deterministic 12-hex-char terms token for bounty OG image paths so price, part,
 * vehicle, location, or status edits bust both Cloudflare edge and social app caches.
 */
export function bountyOgToken(bounty: BountyOgTokenInput): string {
  const canonical = [
    bounty.status.trim().toLowerCase(),
    String(bounty.bountyCents),
    bounty.partName.trim(),
    String(bounty.yearMin),
    String(bounty.yearMax),
    bounty.make.trim(),
    bounty.model.trim(),
    bounty.destinationCity?.trim() ?? "",
    bounty.destinationState?.trim().toUpperCase() ?? "",
  ].join("\u001f");

  const primary = seedOf(canonical);
  const secondary = mix(seedOf(`bounty-og:${canonical}`), primary);

  return primary.toString(16).padStart(8, "0") + (secondary >>> 16).toString(16).padStart(4, "0");
}

export function bountyOgImagePath(id: string, bounty: BountyOgTokenInput): string | null {
  return isValidBountyOgId(id)
    ? `${ogImagePrefix}/bounty/${id.toLowerCase()}/${bountyOgToken(bounty)}.png`
    : null;
}

export function bountyOgImageUrl(id: string, bounty: BountyOgTokenInput): string {
  const path = bountyOgImagePath(id, bounty);

  return path === null ? socialCardUrl : `${siteOrigin}${path}`;
}

export function yardOgImagePath(stateSlug: string, yardSlug: string): string | null {
  return isValidSlug(stateSlug) && isValidSlug(yardSlug)
    ? `${ogImagePrefix}/yard/${stateSlug}/${yardSlug}.png`
    : null;
}

export function yardOgImageUrl(stateSlug: string, yardSlug: string): string {
  const path = yardOgImagePath(stateSlug, yardSlug);

  return path === null ? socialCardUrl : `${siteOrigin}${path}`;
}

export function yardOgImageUrlFromCanonical(canonicalPath: string): string {
  const match = YARD_CANONICAL_RE.exec(canonicalPath);

  if (!match?.[1] || !match[2]) return socialCardUrl;

  return yardOgImageUrl(match[1], match[2]);
}

export function carMakeOgImagePath(makeSlug: string): string | null {
  return isValidSlug(makeSlug) ? `${ogImagePrefix}/make/${makeSlug}.png` : null;
}

export function carMakeOgImageUrl(makeSlug: string): string {
  const path = carMakeOgImagePath(makeSlug);

  return path === null ? socialCardUrl : `${siteOrigin}${path}`;
}

export function carModelOgImagePath(makeSlug: string, modelSlug: string): string | null {
  return isValidSlug(makeSlug) && isValidSlug(modelSlug)
    ? `${ogImagePrefix}/model/${makeSlug}/${modelSlug}.png`
    : null;
}

export function carModelOgImageUrl(makeSlug: string, modelSlug: string): string {
  const path = carModelOgImagePath(makeSlug, modelSlug);

  return path === null ? socialCardUrl : `${siteOrigin}${path}`;
}

export type OgImageRoute =
  | { readonly kind: "bounty"; readonly id: string; readonly token: string }
  | { readonly kind: "yard"; readonly stateSlug: string; readonly yardSlug: string }
  | { readonly kind: "make"; readonly makeSlug: string }
  | { readonly kind: "model"; readonly makeSlug: string; readonly modelSlug: string };

export function parseOgImageRoute(path: string): OgImageRoute | null {
  if (!isOgImagePath(path)) return null;

  const rest = path.slice(ogImagePrefix.length + 1, -".png".length);

  if (!rest || rest.includes("..") || rest.includes("%")) return null;

  const segments = rest.split("/");

  if (segments.length === 3 && segments[0] === "bounty") {
    const id = segments[1] ?? "";
    const token = segments[2] ?? "";

    if (!isValidBountyOgId(id) || id !== id.toLowerCase() || !BOUNTY_TOKEN_RE.test(token))
      return null;

    return { kind: "bounty", id, token };
  }

  if (segments.length === 3 && segments[0] === "yard") {
    const stateSlug = segments[1] ?? "";
    const yardSlug = segments[2] ?? "";

    if (!isValidSlug(stateSlug) || !isValidSlug(yardSlug)) return null;

    return { kind: "yard", stateSlug, yardSlug };
  }

  if (segments.length === 2 && segments[0] === "make") {
    const makeSlug = segments[1] ?? "";

    if (!isValidSlug(makeSlug)) return null;

    return { kind: "make", makeSlug };
  }

  if (segments.length === 3 && segments[0] === "model") {
    const makeSlug = segments[1] ?? "";
    const modelSlug = segments[2] ?? "";

    if (!isValidSlug(makeSlug) || !isValidSlug(modelSlug)) return null;

    return { kind: "model", makeSlug, modelSlug };
  }

  return null;
}
