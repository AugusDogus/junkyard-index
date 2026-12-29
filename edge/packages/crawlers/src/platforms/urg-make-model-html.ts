/**
 * Pure HTML, URL, and document-guard primitives shared by URG IIS Make/Model
 * tree crawlers (`/parts/makes/`, `/used-parts/makes/`, `/used-parts/`).
 *
 * Designed for reuse across standalone URG make/model sources and multi-tenant
 * URG IIS catalogs (`calton`, `urgiis`).
 */

const NAMED_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["nbsp", " "],
  ["quot", '"'],
  ["apos", "'"],
  ["lt", "<"],
  ["gt", ">"],
]);

const ENTITY_RE = /&(?:#(x[0-9a-f]+|\d+)|(amp|nbsp|quot|apos|lt|gt));/giu;
const RAW_TEXT_RE = /<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu;
const UNCLOSED_RAW_TEXT_RE = /<!--|<(?:script|style)\b/iu;
const ATTR_RE = /([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu;
const URGID_RE = /\bvar\s+urgid\s*=\s*(['"])(.*?)\1\s*;/gu;
const IIS_HOME_URL_RE = /\b(?:var|let|const)\s+iisHomeUrl\s*=\s*(['"])(.*?)\1\s*;/gu;
const URG_HC_INTERSTITIAL_RE = /document\.cookie\s*=\s*["']urg_hc=/u;
const PAGINATION_CLASS_RE = /paginat|page-numbers|page-link|load.?more/iu;
const PAGINATION_REL_RE = /\b(?:next|prev|last)\b/iu;
const PAGINATION_TEXT_RE = /^(?:next(?: page)?|previous(?: page)?|load more|show more)$/iu;

const PAGINATION_HREF_RE =
  /(?:[?&](?:page|paged|p|offset|start|cursor)=\d+|\/page\/\d+(?:[/?#]|$))/iu;

const PARTIAL_RANGE_RE = /\b(?:displaying|showing)\s+(\d+)(?:\s*-\s*(\d+))?\s+of\s+(\d+)/giu;

const PAGINATION_DATA_ATTRS = [
  "data-page",
  "data-next",
  "data-cursor",
  "data-aps-page",
  "data-next-page",
  "data-next-url",
  "data-next-cursor",
] as const;

export interface HtmlBlock {
  readonly tag: string;
  readonly body: string;
}

export interface DocumentGuardOptions {
  readonly origin: string;
  readonly requestUrl: string;
  readonly expectedUrgId: string;
  readonly expectedIisHomeUrls?: readonly string[] | undefined;
  readonly strictRootTags?: boolean | undefined;
  readonly rejectUrgHcInterstitial?: boolean | undefined;
  readonly requireMatchingCanonical?: boolean | undefined;
  readonly requiredText?: readonly string[] | undefined;
  readonly requiredTextPatterns?: readonly RegExp[] | undefined;
  readonly requiredPhoneDigits?: readonly string[] | undefined;
  readonly phoneTelHrefOnly?: boolean | undefined;
  readonly stripLeadingUsOneOnPhone?: boolean | undefined;
}

export interface ContinuationGuardOptions {
  readonly origin: string;
  readonly exemptGalleryCarousel?: boolean | undefined;
  readonly exemptElementorSlides?: boolean | undefined;
  readonly checkNumericAnchorsUnderPrefix?: string | undefined;
  readonly checkPartialRangeText?: boolean | undefined;
}

export function stripRawText(raw: string): string {
  const clean = raw.replace(RAW_TEXT_RE, "");

  if (UNCLOSED_RAW_TEXT_RE.test(clean)) {
    throw new Error("Unclosed HTML comment or raw-text element.");
  }

  return clean;
}

export function decodeHtmlText(raw: string): string {
  return raw
    .replace(/<[^>]*>/gu, " ")
    .replace(
      ENTITY_RE,
      (entity: string, numeric: string | undefined, named: string | undefined) => {
        if (numeric !== undefined) {
          const isHex = numeric[0]?.toLowerCase() === "x";
          const codePoint = Number.parseInt(isHex ? numeric.slice(1) : numeric, isHex ? 16 : 10);

          return Number.isSafeInteger(codePoint) &&
            codePoint > 0 &&
            codePoint <= 0x10ffff &&
            !(codePoint >= 0xd800 && codePoint <= 0xdfff)
            ? String.fromCodePoint(codePoint)
            : entity;
        }

        return NAMED_ENTITIES.get(named?.toLowerCase() ?? "") ?? entity;
      },
    )
    .replace(/\s+/gu, " ")
    .trim();
}

export function readRawAttribute(tag: string, name: string): string | null {
  const target = name.toLowerCase();
  const matches: RegExpMatchArray[] = [];

  for (const match of tag.matchAll(ATTR_RE)) {
    if (match[1]?.toLowerCase() === target) matches.push(match);
  }

  if (matches.length > 1) {
    throw new Error(`Duplicate HTML attribute "${name}".`);
  }

  const first = matches[0];

  return first === undefined ? null : (first[2] ?? first[3] ?? first[4] ?? "");
}

export function readHtmlAttribute(tag: string, name: string): string | null {
  const value = readRawAttribute(tag, name);

  return value === null ? null : decodeHtmlText(value);
}

export function hasHtmlClass(tag: string, className: string): boolean {
  const classes = readRawAttribute(tag, "class");

  if (classes === null || classes.length === 0) return false;

  return classes.split(/\s+/u).includes(className);
}

export function extractBalancedElements(
  html: string,
  tagName: string,
  predicate: (tag: string) => boolean = () => true,
  options: { readonly rejectNestedMatch?: boolean | undefined } = {},
): readonly HtmlBlock[] {
  const blocks: HtmlBlock[] = [];
  let opening: { readonly tag: string; readonly end: number } | null = null;
  let depth = 0;
  const re = new RegExp(`<\\/?${tagName}\\b[^>]*>`, "giu");

  for (const match of html.matchAll(re)) {
    const tag = match[0];

    if (opening === null) {
      if (!tag.startsWith("</") && predicate(tag)) {
        opening = { tag, end: match.index + tag.length };
        depth = 1;
      }
    } else if (tag.startsWith("</")) {
      depth -= 1;

      if (depth === 0) {
        blocks.push({ tag: opening.tag, body: html.slice(opening.end, match.index) });
        opening = null;
      }
    } else {
      if (options.rejectNestedMatch === true && predicate(tag)) {
        throw new Error(`Nested matched <${tagName}> element.`);
      }

      depth += 1;
    }
  }

  if (opening !== null) {
    throw new Error(`Unclosed <${tagName}> element.`);
  }

  return blocks;
}

export function extractSingleDiv(
  html: string,
  predicate: (tag: string) => boolean,
  label: string,
  options: { readonly rejectNestedMatch?: boolean | undefined } = {},
): HtmlBlock {
  const blocks = extractBalancedElements(html, "div", predicate, options);
  const first = blocks[0];

  if (blocks.length !== 1 || first === undefined) {
    throw new Error(`Expected exactly one ${label} region (found ${blocks.length}).`);
  }

  return first;
}

export function parseOwnedUrl(
  raw: string,
  origin: string,
  base: string = origin,
  options: { readonly allowSearch?: boolean | undefined } = {},
): URL | null {
  if (raw.includes("\\")) return null;

  for (const ch of raw) {
    if (ch.charCodeAt(0) <= 32) return null;
  }

  const parsed = URL.parse(raw, base);

  if (
    parsed === null ||
    parsed.origin !== origin ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.hash.length > 0 ||
    (options.allowSearch !== true && parsed.search.length > 0)
  ) {
    return null;
  }

  return parsed;
}

export function parseBrowsePath(
  raw: string,
  origin: string,
  routePrefix: "/parts" | "/used-parts",
  depth: 1 | 2,
  options: {
    readonly allowTrailingSlash?: boolean | undefined;
    readonly excludePaths?: readonly string[] | undefined;
    readonly requireAbsolute?: boolean | undefined;
  } = {},
): string | null {
  const parsed = options.requireAbsolute
    ? parseOwnedUrl(raw, origin, undefined)
    : parseOwnedUrl(raw, origin, origin);

  if (parsed === null) return null;

  if (options.allowTrailingSlash === false && parsed.pathname.endsWith("/")) return null;

  const escaped = routePrefix.replaceAll("/", "\\/");
  const pattern = new RegExp(`^${escaped}\\/[^/]+(?:\\/[^/]+)?\\/?$`, "u");

  if (!pattern.test(parsed.pathname)) return null;

  const segments = parsed.pathname.split("/").filter(Boolean);

  if (segments.length !== depth + 1) return null;

  const normalized = parsed.pathname.replace(/\/$/u, "");

  if (options.excludePaths?.some((p) => p.replace(/\/$/u, "") === normalized) === true) {
    return null;
  }

  return parsed.pathname;
}

export function verifyCompleteHtml(
  raw: string,
  options: DocumentGuardOptions,
):
  | { readonly ok: true; readonly html: string }
  | { readonly ok: false; readonly reason: string; readonly isOwnerFailure: boolean } {
  if (options.rejectUrgHcInterstitial === true && URG_HC_INTERSTITIAL_RE.test(raw)) {
    return {
      ok: false,
      reason: "Received urg_hc cookie interstitial instead of inventory HTML.",
      isOwnerFailure: true,
    };
  }

  const urgIds = [...raw.matchAll(URGID_RE)].map((m) => m[2] ?? "");

  if (urgIds.length === 0 || urgIds.some((id) => id !== options.expectedUrgId)) {
    return {
      ok: false,
      reason: `Expected urgid "${options.expectedUrgId}", found [${urgIds.join(", ") || "none"}].`,
      isOwnerFailure: true,
    };
  }

  if (options.expectedIisHomeUrls !== undefined && options.expectedIisHomeUrls.length > 0) {
    const homes = [...raw.matchAll(IIS_HOME_URL_RE)].map((m) => m[2] ?? "");

    if (homes.length === 0 || homes.some((h) => !options.expectedIisHomeUrls?.includes(h))) {
      return {
        ok: false,
        reason: `Expected iisHomeUrl in [${options.expectedIisHomeUrls.join(", ")}], found [${homes.join(", ") || "none"}].`,
        isOwnerFailure: true,
      };
    }
  }

  let html: string;

  try {
    html = stripRawText(raw);
  } catch (cause) {
    return {
      ok: false,
      reason: cause instanceof Error ? cause.message : String(cause),
      isOwnerFailure: false,
    };
  }

  if (options.strictRootTags === true) {
    const counts = [/<html\b/giu, /<body\b/giu, /<\/body\s*>/giu, /<\/html\s*>/giu].map(
      (re) => [...html.matchAll(re)].length,
    );

    if (counts.some((n) => n !== 1) || !/<\/body\s*>\s*<\/html\s*>\s*$/iu.test(html)) {
      return {
        ok: false,
        reason: `Truncated or malformed root HTML document (${counts.join("/")}).`,
        isOwnerFailure: false,
      };
    }
  } else if (!/<\/html\s*>\s*$/iu.test(html)) {
    return {
      ok: false,
      reason: "Truncated HTML document missing closing </html>.",
      isOwnerFailure: false,
    };
  }

  if (options.requireMatchingCanonical === true) {
    const sourceUrl = parseOwnedUrl(options.requestUrl, options.origin);

    const canonicalTags = [...html.matchAll(/<link\b[^>]*>/giu)].filter(
      ([tag]) => readHtmlAttribute(tag, "rel") === "canonical",
    );

    if (canonicalTags.length > 1) {
      return {
        ok: false,
        reason: `Multiple canonical <link> tags (${canonicalTags.length}).`,
        isOwnerFailure: true,
      };
    }

    if (canonicalTags.length === 1) {
      const canonicalHref = readHtmlAttribute(canonicalTags[0]?.[0] ?? "", "href") ?? "";
      const canonicalUrl = parseOwnedUrl(canonicalHref, options.origin);

      if (
        sourceUrl === null ||
        canonicalUrl === null ||
        canonicalUrl.pathname.replace(/\/$/u, "") !== sourceUrl.pathname.replace(/\/$/u, "")
      ) {
        return {
          ok: false,
          reason: `Canonical path "${canonicalUrl?.pathname ?? canonicalHref}" disagreed with "${sourceUrl?.pathname ?? options.requestUrl}".`,
          isOwnerFailure: true,
        };
      }
    }
  }

  const text = decodeHtmlText(html);

  for (const required of options.requiredText ?? []) {
    if (!text.includes(required)) {
      return {
        ok: false,
        reason: `Document missing required owner claim "${required}".`,
        isOwnerFailure: true,
      };
    }
  }

  for (const pattern of options.requiredTextPatterns ?? []) {
    if (!pattern.test(text)) {
      return {
        ok: false,
        reason: `Document missing required owner pattern ${pattern.source}.`,
        isOwnerFailure: true,
      };
    }
  }

  if (options.requiredPhoneDigits !== undefined && options.requiredPhoneDigits.length > 0) {
    const phoneOk = [...html.matchAll(/<a\b[^>]*>/giu)].some(([tag]) => {
      const href = readRawAttribute(tag, "href");

      if (href === null) return false;

      if (options.phoneTelHrefOnly === true && !/^tel:/iu.test(href)) return false;

      let digits = href.replaceAll("%20", " ").replace(/[^\d]/gu, "");

      if (options.stripLeadingUsOneOnPhone === true) {
        digits = digits.replace(/^1(?=\d{10}$)/u, "");
      }

      return options.requiredPhoneDigits?.includes(digits) === true;
    });

    if (!phoneOk) {
      return {
        ok: false,
        reason: "Document missing required yard contact phone link.",
        isOwnerFailure: true,
      };
    }
  }

  return { ok: true, html };
}

const GALLERY_CAROUSEL_TARGETS = new Set(["#apsPartsGalleryCarousel", "#apsLaGalleryCarousel"]);

function isExemptGalleryCarouselControl(tag: string): boolean {
  const target = readHtmlAttribute(tag, "data-bs-target");

  return (
    target !== null &&
    GALLERY_CAROUSEL_TARGETS.has(target) &&
    (hasHtmlClass(tag, "aps-gallery-carousel-control") ||
      hasHtmlClass(tag, "carousel-control-next") ||
      hasHtmlClass(tag, "carousel-control-prev"))
  );
}

function isExemptElementorSlides(tag: string): boolean {
  return (
    hasHtmlClass(tag, "elementor-widget-slides") &&
    readHtmlAttribute(tag, "data-widget_type") === "slides.default"
  );
}

export function assertNoContinuation(html: string, options: ContinuationGuardOptions): void {
  for (const match of html.matchAll(/<(?:a|button|div|nav|ul|li|input)\b[^>]*>/giu)) {
    const tag = match[0];

    if (options.exemptGalleryCarousel === true && isExemptGalleryCarouselControl(tag)) {
      continue;
    }

    const cls = readHtmlAttribute(tag, "class") ?? "";
    const rel = readHtmlAttribute(tag, "rel") ?? "";

    const paginationClassMatched =
      PAGINATION_CLASS_RE.test(cls) &&
      !(options.exemptElementorSlides === true && isExemptElementorSlides(tag));

    if (
      paginationClassMatched ||
      PAGINATION_REL_RE.test(rel) ||
      PAGINATION_DATA_ATTRS.some((attr) => readRawAttribute(tag, attr) !== null)
    ) {
      throw new Error("Unclassified native pagination or continuation control detected.");
    }

    const href = readHtmlAttribute(tag, "href");

    if (href !== null && href.length > 0) {
      const url = URL.parse(href, options.origin);

      if (
        url?.origin === options.origin &&
        (PAGINATION_HREF_RE.test(url.pathname + url.search) ||
          [...url.searchParams.keys()].some((k) => /^(?:page|paged|offset|cursor)$/iu.test(k)))
      ) {
        throw new Error(`Unclassified numeric continuation href "${href}".`);
      }
    }
  }

  for (const match of html.matchAll(/(<(?:a|button)\b[^>]*>)([\s\S]*?)<\/(?:a|button)\s*>/giu)) {
    const tag = match[1] ?? "";

    if (options.exemptGalleryCarousel === true && isExemptGalleryCarouselControl(tag)) {
      continue;
    }

    const label = decodeHtmlText(match[2] ?? "");

    if (PAGINATION_TEXT_RE.test(label)) {
      throw new Error(`Unclassified native continuation button "${label}".`);
    }

    if (options.checkNumericAnchorsUnderPrefix !== undefined && /^\d+$/u.test(label)) {
      const href = readHtmlAttribute(tag, "href") ?? "";
      const url = URL.parse(href, options.origin);

      if (
        url?.origin === options.origin &&
        url.pathname.startsWith(options.checkNumericAnchorsUnderPrefix) &&
        (url.search.length > 0 || url.hash.length > 0)
      ) {
        throw new Error(`Unclassified numeric browse continuation "${href}".`);
      }
    }
  }

  if (options.checkPartialRangeText === true) {
    for (const match of decodeHtmlText(html).matchAll(PARTIAL_RANGE_RE)) {
      const end = Number(match[2] ?? match[1]);
      const total = Number(match[3]);

      if (end < total) {
        throw new Error(`Partial inventory range detected: "${match[0]}".`);
      }
    }
  }
}

/** Provider's published `formatPartURL` reverse delimiter; never an alias table. */
export function decodeUrgRouteLabel(token: string): string {
  return token
    .replaceAll("_", " ")
    .replaceAll("+", ",")
    .replaceAll(".", "/")
    .replaceAll("~", "-")
    .replaceAll("and_", "&");
}

export function encodeUrgRouteToken(value: string): string {
  return value.replaceAll("/", ".").replaceAll("-", "~").replaceAll(" ", "_");
}

export interface IisRewrittenModelRoute {
  readonly requestPath: string;
  readonly donorPath: string;
}

/**
 * IIS parts menus publish `&` in a model slug as `_-and_`, which returns empty,
 * whereas `_&_` lists donors and donor links spell it `_and__`.
 */
export function rewriteIisModelRoute(path: string): IisRewrittenModelRoute {
  const parts = path.split("/");
  const model = parts[3];

  if (model === undefined) return { requestPath: path, donorPath: path };

  const replaceSegment = (replacement: string) =>
    [...parts.slice(0, 3), model.replaceAll("_-and_", replacement), ...parts.slice(4)].join("/");

  return {
    requestPath: replaceSegment("_&_"),
    donorPath: replaceSegment("_and__"),
  };
}

export function parseIsoDate(raw: string | null): string | null {
  if (raw === null || !/^\d{4}-\d{2}-\d{2}$/u.test(raw)) return null;

  const parsed = new Date(`${raw}T00:00:00Z`);

  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === raw
    ? raw
    : null;
}

export function normalizeComparisonToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/gu, "");
}
