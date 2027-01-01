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

export function bountyOgImagePath(id: string): string | null {
  return isValidBountyOgId(id) ? `${ogImagePrefix}/bounty/${id.toLowerCase()}.png` : null;
}

export function bountyOgImageUrl(id: string): string {
  const path = bountyOgImagePath(id);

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
  | { readonly kind: "bounty"; readonly id: string }
  | { readonly kind: "yard"; readonly stateSlug: string; readonly yardSlug: string }
  | { readonly kind: "make"; readonly makeSlug: string }
  | { readonly kind: "model"; readonly makeSlug: string; readonly modelSlug: string };

export function parseOgImageRoute(path: string): OgImageRoute | null {
  if (!isOgImagePath(path)) return null;

  const rest = path.slice(ogImagePrefix.length + 1, -".png".length);

  if (!rest || rest.includes("..") || rest.includes("%")) return null;

  const segments = rest.split("/");

  if (segments.length === 2 && segments[0] === "bounty") {
    const id = segments[1] ?? "";

    if (!isValidBountyOgId(id) || id !== id.toLowerCase()) return null;

    return { kind: "bounty", id };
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
