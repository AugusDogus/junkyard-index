import { formatUsd } from "@junkyard-index/hosted-cloud-web/bounties";
import { formatCityState } from "@junkyard-index/marketing/social-card";

export const OG_WIDTH = 1200;
export const OG_HEIGHT = 630;

export type OgTilePalette = "olive" | "slate" | "warm";

export interface OgCarTile {
  readonly palette: OgTilePalette;
  readonly paintHex: string;
  readonly darkPaint: boolean;
  readonly horizon: "mesa" | "peaks" | "palms" | "pines" | "hills" | "plains";
  readonly fence: "metal" | "plank" | "block" | "chain" | "sheet";
  readonly props: readonly { readonly name: string; readonly x: number }[];
  readonly landmarks: readonly { readonly name: string; readonly x: number }[];
  readonly carMarkup: string;
  readonly flipCar?: boolean | undefined;
}

export type OgCard =
  | {
      readonly kind: "bounty";
      readonly partName: string;
      readonly yearMin: number;
      readonly yearMax: number;
      readonly make: string;
      readonly model: string;
      readonly bountyCents: number;
      readonly city: string | null;
      readonly state: string | null;
      readonly baseDefs?: string | undefined;
      readonly tile?: OgCarTile | undefined;
    }
  | {
      readonly kind: "yard";
      readonly name: string;
      readonly city: string;
      readonly state: string;
      readonly palette: OgTilePalette;
      readonly horizon: "mesa" | "peaks" | "palms" | "pines" | "hills" | "plains";
      readonly fence: "metal" | "plank" | "block" | "chain" | "sheet";
      readonly props: readonly { readonly name: string; readonly x: number }[];
      readonly landmarks: readonly { readonly name: string; readonly x: number }[];
      readonly baseDefs: string;
    }
  | {
      readonly kind: "make";
      readonly name: string;
      readonly baseDefs: string;
      readonly tiles: readonly OgCarTile[];
    }
  | {
      readonly kind: "model";
      readonly title: string;
      readonly baseDefs: string;
      readonly tile: OgCarTile;
    };

const LONE_SURROGATES_RE =
  /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/g;

const UNSAFE_UNICODE_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFFFE\uFFFF]/gu;
const CONTROL_CHARS_RE = /\p{Cc}/gu;
const WHITESPACE_RE = /\s+/gu;

/** Extra non-Latin-1 code points present in the embedded Geist 500/700 Latin subset. */
const GEIST_EXTRA_CODE_POINTS = new Set([
  0x0102, 0x0131, 0x0152, 0x0153, 0x02bc, 0x02c6, 0x02da, 0x02dc, 0x0300, 0x0301, 0x0303, 0x0304,
  0x0308, 0x0309, 0x0323, 0x2013, 0x2014, 0x2018, 0x2019, 0x201a, 0x201c, 0x201d, 0x201e, 0x2022,
  0x2026, 0x2032, 0x2033, 0x2039, 0x203a, 0x2044, 0x20ac, 0x2122, 0x2191, 0x2193, 0x2212,
]);

function isSupportedGeistCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x0020 && codePoint <= 0x007e) ||
    (codePoint >= 0x00a0 && codePoint <= 0x00ac) ||
    (codePoint >= 0x00ae && codePoint <= 0x00ff) ||
    GEIST_EXTRA_CODE_POINTS.has(codePoint)
  );
}

export function sanitizeOgText(raw: string): string {
  return raw
    .replace(LONE_SURROGATES_RE, "")
    .replace(UNSAFE_UNICODE_RE, "")
    .replace(CONTROL_CHARS_RE, " ")
    .replace(WHITESPACE_RE, " ")
    .trim()
    .normalize("NFC");
}

export function hasSupportedOgGlyphs(raw: string): boolean {
  const clean = sanitizeOgText(raw);

  for (const ch of clean) {
    const codePoint = ch.codePointAt(0);

    if (codePoint === undefined || !isSupportedGeistCodePoint(codePoint)) return false;
  }

  return true;
}

export function cardHasSupportedGlyphs(card: OgCard): boolean {
  switch (card.kind) {
    case "bounty":
      return (
        hasSupportedOgGlyphs(card.partName) &&
        hasSupportedOgGlyphs(card.make) &&
        hasSupportedOgGlyphs(card.model) &&
        (card.city === null || hasSupportedOgGlyphs(card.city)) &&
        (card.state === null || hasSupportedOgGlyphs(card.state))
      );
    case "yard":
      return (
        hasSupportedOgGlyphs(card.name) &&
        hasSupportedOgGlyphs(card.city) &&
        hasSupportedOgGlyphs(card.state)
      );
    case "make":
      return hasSupportedOgGlyphs(card.name);
    case "model":
      return hasSupportedOgGlyphs(card.title);
  }
}

export function escapeXml(raw: string): string {
  return sanitizeOgText(raw)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/** Approximate glyph width in em units measured against Geist 500/700 Latin metrics. */
function charWidthEm(ch: string): number {
  if (ch === " ") return 0.26;

  if ("ilI|!.,:;'\"".includes(ch)) return 0.31;

  if (ch === "1") return 0.46;

  if (ch >= "0" && ch <= "9") return 0.68;

  if ("fjrt()-/[]".includes(ch)) return 0.44;

  if ("MWm@%".includes(ch)) return 0.96;

  if ("wGHOQDNUV$&".includes(ch)) return 0.78;

  if (ch >= "A" && ch <= "Z") return 0.69;

  return 0.6;
}

function measureWidthPx(
  text: string,
  fontSize: number,
  options?: { readonly bold?: boolean | undefined; readonly letterSpacingEm?: number | undefined },
): number {
  const letterSpacingEm = options?.letterSpacingEm ?? -0.02;
  const weightScale = options?.bold ? 1.09 : 1.03;
  let width = 0;

  for (const ch of text) {
    width += (charWidthEm(ch) * weightScale + letterSpacingEm) * fontSize;
  }

  return width;
}

function truncateLine(text: string, maxWidthPx: number, fontSize: number, bold = false): string {
  const clean = sanitizeOgText(text);

  if (measureWidthPx(clean, fontSize, { bold }) <= maxWidthPx) return clean;

  const ellipsis = "...";
  const ellipsisWidth = measureWidthPx(ellipsis, fontSize, { bold });
  const budget = Math.max(0, maxWidthPx - ellipsisWidth);
  const weightScale = bold ? 1.09 : 1.03;

  let out = "";
  let used = 0;

  for (const ch of clean) {
    const w = (charWidthEm(ch) * weightScale - 0.02) * fontSize;

    if (used + w > budget) break;
    out += ch;
    used += w;
  }

  return out.replace(/[\s,]+$/u, "") + ellipsis;
}

export function wrapLines(
  raw: string,
  maxWidthPx: number,
  fontSize: number,
  maxLines: number,
  bold = true,
): readonly string[] {
  const clean = sanitizeOgText(raw);

  if (!clean || maxLines <= 0) return [];

  const words = clean.split(" ");
  const lines: string[] = [];
  let current = "";

  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? "";

    if (!current) {
      if (measureWidthPx(word, fontSize, { bold }) <= maxWidthPx) {
        current = word;
      } else if (lines.length + 1 >= maxLines) {
        lines.push(truncateLine(words.slice(i).join(" "), maxWidthPx, fontSize, bold));

        return lines;
      } else {
        // Split an overly long single token across lines rather than overflowing.
        let piece = "";

        for (let charIdx = 0; charIdx < word.length; charIdx++) {
          const ch = word[charIdx] ?? "";

          if (piece && measureWidthPx(piece + ch, fontSize, { bold }) > maxWidthPx) {
            lines.push(piece);
            piece = ch;

            if (lines.length + 1 >= maxLines) {
              const remainder =
                piece +
                word.slice(charIdx + 1) +
                (i + 1 < words.length ? " " + words.slice(i + 1).join(" ") : "");

              lines.push(truncateLine(remainder, maxWidthPx, fontSize, bold));

              return lines;
            }
          } else {
            piece += ch;
          }
        }

        current = piece;
      }

      continue;
    }

    const candidate = `${current} ${word}`;

    if (measureWidthPx(candidate, fontSize, { bold }) <= maxWidthPx) {
      current = candidate;
    } else if (lines.length + 1 >= maxLines) {
      lines.push(
        truncateLine(`${current} ${words.slice(i).join(" ")}`, maxWidthPx, fontSize, bold),
      );

      return lines;
    } else {
      lines.push(current);
      current = word;

      if (measureWidthPx(current, fontSize, { bold }) > maxWidthPx) {
        // Re-process oversized word on the new line.
        current = "";
        i -= 1;
      }
    }
  }

  if (current) {
    lines.push(
      lines.length + 1 >= maxLines ? truncateLine(current, maxWidthPx, fontSize, bold) : current,
    );
  }

  return lines.slice(0, maxLines);
}

interface PaletteColors {
  readonly sky: string;
  readonly land: string;
  readonly sun: string;
  readonly fence: string;
  readonly ground: string;
  readonly far: string;
  readonly leaf: string;
}

const PALETTES: Readonly<Record<OgTilePalette, PaletteColors>> = {
  olive: {
    sky: "#373b36",
    land: "#282b28",
    sun: "#a3a08b",
    fence: "#4a5049",
    ground: "#333534",
    far: "#14181a",
    leaf: "#1f2a22",
  },
  slate: {
    sky: "#383443",
    land: "#28262f",
    sun: "#a099b0",
    fence: "#4e4b55",
    ground: "#333534",
    far: "#14181a",
    leaf: "#1f2a22",
  },
  warm: {
    sky: "#403834",
    land: "#2c2623",
    sun: "#a08b79",
    fence: "#524e48",
    ground: "#333534",
    far: "#14181a",
    leaf: "#1f2a22",
  },
};

const FENCE_PERIOD: Readonly<Record<OgCarTile["fence"], number>> = {
  metal: 9,
  plank: 21,
  block: 34,
  chain: 12,
  sheet: 60,
};

/** Exact white car mark matching public/favicon.svg and social-card.png. */
function brandHeader(rightBadge?: string): string {
  return (
    `<g transform="translate(64 58)">` +
    `<g transform="scale(1.62)" fill="none" stroke="#fafafa" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">` +
    `<path d="m21 8-2 2-1.5-3.7A2 2 0 0 0 15.646 5H8.4a2 2 0 0 0-1.903 1.257L5 10 3 8"/>` +
    `<path d="M7 14h.01"/>` +
    `<path d="M17 14h.01"/>` +
    `<rect width="18" height="8" x="3" y="10" rx="2"/>` +
    `<path d="M5 18v2"/>` +
    `<path d="M19 18v2"/>` +
    `</g>` +
    `<text x="54" y="29" font-family="Geist" font-size="34" font-weight="500" fill="#fafafa" letter-spacing="-0.6">Junkyard Index</text>` +
    `</g>` +
    (rightBadge ?? "")
  );
}

/** Static dark-mode CSS for resvg (no CSS variables, no color-mix, no calc). */
const STAND_IN_STATIC_CSS = `
.si-line { fill: none; stroke: #dfe3e6; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.si-edge { stroke: #dfe3e6; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.si-box { fill: #dcdddb; stroke: #dfe3e6; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.si-cloth { fill: #7d8184; stroke: #dfe3e6; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.si-glass { fill: #6d7b85; stroke: #dfe3e6; stroke-width: 1.1; stroke-linejoin: round; }
.si-lamp { fill: #fbf0c8; stroke: #dfe3e6; stroke-width: 1.1; stroke-linejoin: round; }
.si-amber { fill: #e59a3c; stroke: #dfe3e6; stroke-width: 1.1; stroke-linejoin: round; }
.si-tail { fill: #cf6259; stroke: #dfe3e6; stroke-width: 1.1; stroke-linejoin: round; }
.si-trim { fill: #4a4e52; stroke: #dfe3e6; stroke-width: 1.1; stroke-linejoin: round; }
.si-metal { fill: #aab0b4; stroke: #dfe3e6; stroke-width: 1.1; stroke-linejoin: round; }
.si-tire { fill: #2b2d30; stroke: #dfe3e6; stroke-width: 1.1; stroke-linejoin: round; }
.si-rim { fill: #b4b9bd; }
.si-well { fill: #54595d; }
.si-dark { fill: #1d1f21; }
.si-shade { fill: #000000; opacity: 0.13; }
.si-shine { fill: none; stroke: #ffffff; stroke-width: 2.2; opacity: 0.28; }
.si-dlo { fill: none; stroke: #1d1f21; stroke-width: 4.6; stroke-linejoin: round; }
.si-cut { fill: none; stroke-width: 1.3; stroke-linecap: round; stroke-linejoin: round; }
.si-mold { fill: none; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
.si-pipe { fill: none; stroke: #7d8388; stroke-width: 6; stroke-linecap: round; stroke-linejoin: round; }
.si-fold { fill: #000000; opacity: 0.085; }
.si-crease { fill: none; stroke: #000000; stroke-opacity: 0.34; stroke-width: 1.25; stroke-linecap: round; }
.si-shadow { fill: #000000; opacity: 0.18; }
.si-cloud { fill: #ffffff; opacity: 0.08; }
.si-mesh { opacity: 0.5; }
.si-slats { fill: none; stroke: #000000; stroke-opacity: 0.24; stroke-width: 1.4; stroke-linecap: round; }
.si-rail { fill: none; stroke: #dfe3e6; stroke-opacity: 0.35; stroke-width: 1.8; }
.si-landmark { fill: #000000; fill-opacity: 0.42; }
.si-weed { fill: #253026; }
`;

/** Rewrites internal car clip/outline IDs and applies direct fill/seam colors for resvg compatibility. */
function inlineCarForTile(
  carMarkup: string,
  tileIndex: number,
  paintHex: string,
  darkPaint: boolean,
): string {
  const seam = darkPaint ? "rgba(255,255,255,0.42)" : "rgba(0,0,0,0.42)";

  return carMarkup
    .replaceAll('id="si-o-', `id="t${tileIndex}-o-`)
    .replaceAll('href="#si-o-', `href="#t${tileIndex}-o-`)
    .replaceAll('id="si-c-', `id="t${tileIndex}-c-`)
    .replaceAll("url(#si-c-", `url(#t${tileIndex}-c-`)
    .replaceAll('id="si-w"', `id="t${tileIndex}-w"`)
    .replaceAll('href="#si-w"', `href="#t${tileIndex}-w"`)
    .replaceAll('id="si-k"', `id="t${tileIndex}-k"`)
    .replaceAll('url(#si-k)"', `url(#t${tileIndex}-k)"`)
    .replaceAll('class="si-paint"', `class="si-paint" fill="${paintHex}"`)
    .replaceAll('class="si-paint si-edge"', `class="si-paint si-edge" fill="${paintHex}"`)
    .replaceAll('class="si-cut"', `class="si-cut" stroke="${seam}"`)
    .replaceAll('class="si-mold"', `class="si-mold" stroke="${seam}"`);
}

function renderSceneBackdrop(
  palette: OgTilePalette,
  horizon: OgCarTile["horizon"],
  fence: OgCarTile["fence"],
  props: readonly { readonly name: string; readonly x: number }[],
  landmarks: readonly { readonly name: string; readonly x: number }[],
  width: number,
  sunX: number,
  sunY: number,
  horizonOffsetX: number,
): string {
  const c = PALETTES[palette];
  const top = 80;
  const foot = 146;
  const period = FENCE_PERIOD[fence];

  const behind = props
    .map(
      ({ name, x }) =>
        `<use href="#si-p-${name}" x="${x}" y="${top}" fill="${name === "tree" ? c.leaf : c.far}"/>`,
    )
    .join("");

  const front = landmarks
    .map(
      ({ name, x }) =>
        `<use class="${name === "weeds" ? "si-weed" : "si-landmark"}" href="#si-l-${name}" x="${x}" y="${foot + 1}"/>`,
    )
    .join("");

  return (
    `<path d="M0 0H${width}V90H0Z" fill="${c.sky}"/>` +
    `<circle cx="${sunX}" cy="${sunY}" r="9" fill="${c.sun}"/>` +
    `<use href="#si-h-${horizon}" x="${horizonOffsetX}" y="${top - 58}" fill="${c.land}"/>` +
    (width > 560
      ? `<use href="#si-h-${horizon}" x="${horizonOffsetX + 560}" y="${top - 58}" fill="${c.land}"/>`
      : "") +
    `<use class="si-cloud" href="#si-clouds" x="${Math.round(width * 0.14)}" y="12"/>` +
    behind +
    `<path d="M0 ${foot}H${width}V220H0Z" fill="${c.ground}"/>` +
    `<path class="${fence === "chain" ? "si-mesh" : ""}" d="M0 ${top}H${width}V${foot}H0Z" fill="${c.fence}"/>` +
    `<use class="si-slats" href="#si-f-${fence}" x="${-(Math.abs(horizonOffsetX) % period)}" y="${top - 6}"/>` +
    (width > 560
      ? `<use class="si-slats" href="#si-f-${fence}" x="${600 - (Math.abs(horizonOffsetX) % period)}" y="${top - 6}"/>`
      : "") +
    `<path class="si-rail" d="M0 ${top}H${width}"/>` +
    front
  );
}

function renderCarTile(
  tile: OgCarTile,
  index: number,
  box: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly rx: number;
    readonly viewWidth: number;
    readonly viewHeight: number;
    readonly carCenterX: number;
    readonly carGroundY: number;
    readonly carScale: number;
  },
): string {
  const clipId = `og-tile-clip-${index}`;
  const sunX = [48, 310, 120][index] ?? 120;
  const sunY = [34, 26, 38][index] ?? 38;
  const horizonOffsetX = -(index * 47);

  const backdrop = renderSceneBackdrop(
    tile.palette,
    tile.horizon,
    tile.fence,
    tile.props,
    tile.landmarks,
    box.viewWidth,
    sunX,
    sunY,
    horizonOffsetX,
  );

  const car = inlineCarForTile(tile.carMarkup, index, tile.paintHex, tile.darkPaint);
  const scaleX = tile.flipCar ? -box.carScale : box.carScale;

  return (
    `<clipPath id="${clipId}"><rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" rx="${box.rx}"/></clipPath>` +
    `<g clip-path="url(#${clipId})">` +
    `<svg x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" viewBox="0 0 ${box.viewWidth} ${box.viewHeight}" preserveAspectRatio="xMidYMid slice">` +
    backdrop +
    `<g transform="translate(${box.carCenterX} ${box.carGroundY}) scale(${scaleX.toFixed(3)} ${box.carScale.toFixed(3)})">${car}</g>` +
    `</svg>` +
    `</g>` +
    `<rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" rx="${box.rx}" fill="none" stroke="#27272a" stroke-width="1.5"/>`
  );
}

function formatYearRange(yearMin: number, yearMax: number): string {
  return yearMin === yearMax ? String(yearMin) : `${yearMin}-${yearMax}`;
}

function formatClampedLocation(
  city: string | null,
  state: string | null,
  maxWidthPx: number,
  fontSize: number,
): string | null {
  const cleanCity = city ? sanitizeOgText(city) : "";
  const cleanState = state ? sanitizeOgText(state).toUpperCase() : "";
  const full = formatCityState(cleanCity || null, cleanState || null);

  if (!full) return null;

  if (measureWidthPx(full, fontSize, { bold: false }) <= maxWidthPx) return full;

  if (cleanCity && cleanState) {
    const suffix = `, ${cleanState}`;
    const cityBudget = maxWidthPx - measureWidthPx(suffix, fontSize, { bold: false });

    if (cityBudget > measureWidthPx("...", fontSize, { bold: false })) {
      return `${truncateLine(cleanCity, cityBudget, fontSize, false)}${suffix}`;
    }
  }

  return truncateLine(full, maxWidthPx, fontSize, false);
}

function fitsWordsWithoutSplit(clean: string, maxWidthPx: number, fontSize: number): boolean {
  for (const word of clean.split(" ")) {
    if (measureWidthPx(word, fontSize, { bold: true }) > maxWidthPx) return false;
  }

  return true;
}

function fitLinesWithoutTruncation(
  clean: string,
  maxWidthPx: number,
  fontSize: number,
  maxLines: number,
): readonly string[] | null {
  if (!fitsWordsWithoutSplit(clean, maxWidthPx, fontSize)) return null;

  const lines = wrapLines(clean, maxWidthPx, fontSize, maxLines + 1, true);

  return lines.length <= maxLines ? lines : null;
}

interface BountyTileBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rx: number;
  readonly viewWidth: number;
  readonly viewHeight: number;
  readonly carCenterX: number;
  readonly carGroundY: number;
  readonly carScale: number;
}

interface BountyHeadlineLayout {
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly lines: readonly string[];
  readonly startY: number;
  readonly clipWidth: number | null;
  readonly tileBox: BountyTileBox | null;
}

const BOUNTY_FULL_TILE_BOX: BountyTileBox = {
  x: 716,
  y: 162,
  width: 420,
  height: 256,
  rx: 18,
  viewWidth: 380,
  viewHeight: 210,
  carCenterX: 190,
  carGroundY: 175,
  carScale: 0.86,
};

const BOUNTY_COMPACT_TILE_BOX: BountyTileBox = {
  x: 786,
  y: 184,
  width: 350,
  height: 212,
  rx: 18,
  viewWidth: 380,
  viewHeight: 210,
  carCenterX: 190,
  carGroundY: 175,
  carScale: 0.86,
};

function chooseBountyHeadlineLayout(partClean: string, hasTile: boolean): BountyHeadlineLayout {
  if (hasTile) {
    // Tier 1: full right-hand car tile beside 1-3 untruncated headline lines.
    const fullColWidth = 612;
    const fullClipWidth = 628;

    const full64 = fitLinesWithoutTruncation(partClean, fullColWidth, 64, 2);

    if (full64) {
      return {
        fontSize: 64,
        lineHeight: 74,
        lines: full64,
        startY: full64.length === 1 ? 288 : 258,
        clipWidth: fullClipWidth,
        tileBox: BOUNTY_FULL_TILE_BOX,
      };
    }

    const full54 = fitLinesWithoutTruncation(partClean, fullColWidth, 54, 2);

    if (full54) {
      return {
        fontSize: 54,
        lineHeight: 63,
        lines: full54,
        startY: 262,
        clipWidth: fullClipWidth,
        tileBox: BOUNTY_FULL_TILE_BOX,
      };
    }

    const full46 = fitLinesWithoutTruncation(partClean, fullColWidth, 46, 3);

    if (full46) {
      return {
        fontSize: 46,
        lineHeight: 54,
        lines: full46,
        startY: full46.length <= 2 ? 264 : 242,
        clipWidth: fullClipWidth,
        tileBox: BOUNTY_FULL_TILE_BOX,
      };
    }

    // Tier 2: compact right-hand car tile for longer part names that still fit cleanly.
    const compactColWidth = 682;
    const compactClipWidth = 698;
    const compact44 = fitLinesWithoutTruncation(partClean, compactColWidth, 44, 3);

    if (compact44) {
      return {
        fontSize: 44,
        lineHeight: 52,
        lines: compact44,
        startY: compact44.length <= 2 ? 264 : 240,
        clipWidth: compactClipWidth,
        tileBox: BOUNTY_COMPACT_TILE_BOX,
      };
    }
  }

  // Tier 3 (or no car drawing): keep the full-width text-only bounty layout.
  const fontSize = partClean.length <= 24 ? 70 : partClean.length <= 54 ? 58 : 48;
  const lineHeight = Math.round(fontSize * 1.16);
  const maxLines = fontSize <= 48 ? 3 : 2;
  const lines = wrapLines(partClean, 1060, fontSize, maxLines, true);
  const startY = [286, 256, 234][lines.length - 1] ?? 234;

  return {
    fontSize,
    lineHeight,
    lines,
    startY,
    clipWidth: null,
    tileBox: null,
  };
}

function renderBountyCard(card: Extract<OgCard, { readonly kind: "bounty" }>): string {
  const payoutText = formatUsd(card.bountyCents);
  const vehicleRaw = `${formatYearRange(card.yearMin, card.yearMax)} ${sanitizeOgText(card.make)} ${sanitizeOgText(card.model)}`;
  const locationText = formatClampedLocation(card.city, card.state, 286, 28);

  const partClean = sanitizeOgText(card.partName);
  const hasTile = Boolean(card.tile && card.baseDefs?.trim());
  const layout = chooseBountyHeadlineLayout(partClean, hasTile);

  const showTile =
    layout.tileBox !== null && card.tile !== undefined && Boolean(card.baseDefs?.trim());

  const payoutWidth = Math.max(
    180,
    Math.round(measureWidthPx(payoutText, 42, { bold: true }) + 88),
  );

  const payoutX = OG_WIDTH - 64 - payoutWidth;

  const payoutBadge =
    `<g transform="translate(${payoutX} 46)">` +
    `<rect width="${payoutWidth}" height="74" rx="16" fill="#052e1c" stroke="#10b981" stroke-opacity="0.55" stroke-width="1.5"/>` +
    `<text x="${Math.round(payoutWidth / 2)}" y="51" text-anchor="middle" font-family="Geist" font-size="42" font-weight="700" fill="#4ade80" letter-spacing="-1">${escapeXml(payoutText)}</text>` +
    `</g>`;

  const headlineLines = layout.lines
    .map(
      (line, index) =>
        `<text x="64" y="${layout.startY + index * layout.lineHeight}" font-family="Geist" font-size="${layout.fontSize}" font-weight="700" fill="#fafafa" letter-spacing="-1.6">${escapeXml(line)}</text>`,
    )
    .join("");

  const headline =
    layout.clipWidth !== null
      ? `<clipPath id="og-bounty-headline"><rect x="64" y="186" width="${layout.clipWidth}" height="248"/></clipPath>` +
        `<g clip-path="url(#og-bounty-headline)">${headlineLines}</g>`
      : headlineLines;

  const defs =
    showTile && card.baseDefs
      ? `<defs><style>${STAND_IN_STATIC_CSS}</style>${card.baseDefs}</defs>`
      : "";

  const carTile =
    showTile && card.tile && layout.tileBox ? renderCarTile(card.tile, 0, layout.tileBox) : "";

  const dividerX = 684;
  const vehicleMaxWidth = locationText ? 616 : 980;
  const vehicleText = truncateLine(vehicleRaw, vehicleMaxWidth, 30, true);

  const bottomBar =
    `<g transform="translate(64 460)">` +
    `<clipPath id="og-bounty-vehicle"><rect x="24" y="0" width="${locationText ? dividerX - 40 : 1024}" height="114"/></clipPath>` +
    `<clipPath id="og-bounty-location"><rect x="${dividerX + 24}" y="0" width="${1072 - dividerX - 48}" height="114"/></clipPath>` +
    `<rect width="1072" height="114" rx="18" fill="#141417" stroke="#27272a" stroke-width="1.5"/>` +
    `<g clip-path="url(#og-bounty-vehicle)">` +
    `<text x="32" y="38" font-family="Geist" font-size="16" font-weight="500" fill="#a1a1aa" letter-spacing="1.4">VEHICLE</text>` +
    `<text x="32" y="82" font-family="Geist" font-size="30" font-weight="700" fill="#fafafa" letter-spacing="-0.4">${escapeXml(vehicleText)}</text>` +
    `</g>` +
    (locationText
      ? `<line x1="${dividerX}" y1="24" x2="${dividerX}" y2="90" stroke="#27272a" stroke-width="1.5"/>` +
        `<g clip-path="url(#og-bounty-location)">` +
        `<text x="${dividerX + 32}" y="38" font-family="Geist" font-size="16" font-weight="500" fill="#a1a1aa" letter-spacing="1.4">LOCATION</text>` +
        `<g transform="translate(${dividerX + 30} 56) scale(1.1)" fill="none" stroke="#a1a1aa" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">` +
        `<path d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0"/>` +
        `<circle cx="12" cy="10" r="3"/>` +
        `</g>` +
        `<text x="${dividerX + 64}" y="82" font-family="Geist" font-size="28" font-weight="500" fill="#f4f4f5" letter-spacing="-0.4">${escapeXml(locationText)}</text>` +
        `</g>`
      : "") +
    `</g>`;

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${OG_WIDTH}" height="${OG_HEIGHT}" viewBox="0 0 ${OG_WIDTH} ${OG_HEIGHT}">` +
    defs +
    `<rect width="${OG_WIDTH}" height="${OG_HEIGHT}" fill="#09090b"/>` +
    brandHeader(payoutBadge) +
    `<text x="64" y="176" font-family="Geist" font-size="20" font-weight="500" fill="#a1a1aa" letter-spacing="2">PART BOUNTY</text>` +
    headline +
    carTile +
    bottomBar +
    `</svg>`
  );
}

function renderYardCard(card: Extract<OgCard, { readonly kind: "yard" }>): string {
  const nameClean = sanitizeOgText(card.name);
  const fontSize = nameClean.length <= 24 ? 72 : nameClean.length <= 50 ? 58 : 48;
  const lineHeight = Math.round(fontSize * 1.14);
  const lines = wrapLines(nameClean, 1060, fontSize, 2, true);
  const startY = lines.length === 1 ? 236 : 212;
  const locationY = startY + (lines.length - 1) * lineHeight + 56;
  const location = formatClampedLocation(card.city, card.state, 980, 34) ?? "";

  const pill =
    `<g transform="translate(928 54)">` +
    `<rect width="208" height="46" rx="23" fill="#18181b" stroke="#27272a" stroke-width="1.5"/>` +
    `<text x="104" y="29" text-anchor="middle" font-family="Geist" font-size="17" font-weight="500" fill="#d4d4d8" letter-spacing="1.4">SALVAGE YARD</text>` +
    `</g>`;

  const headline = lines
    .map(
      (line, index) =>
        `<text x="64" y="${startY + index * lineHeight}" font-family="Geist" font-size="${fontSize}" font-weight="700" fill="#fafafa" letter-spacing="-1.6">${escapeXml(line)}</text>`,
    )
    .join("");

  const locationMarkup = location
    ? `<g transform="translate(62 ${locationY - 26}) scale(1.3)" fill="none" stroke="#a1a1aa" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">` +
      `<path d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0"/>` +
      `<circle cx="12" cy="10" r="3"/>` +
      `</g>` +
      `<text x="104" y="${locationY}" font-family="Geist" font-size="34" font-weight="500" fill="#a1a1aa" letter-spacing="-0.4">${escapeXml(location)}</text>`
    : "";

  const backdrop = renderSceneBackdrop(
    card.palette,
    card.horizon,
    card.fence,
    card.props,
    card.landmarks,
    780,
    635,
    30,
    -24,
  );

  const skylinePanel =
    `<clipPath id="og-yard-skyline"><rect x="64" y="408" width="1072" height="240" rx="20"/></clipPath>` +
    `<g clip-path="url(#og-yard-skyline)">` +
    `<svg x="64" y="408" width="1072" height="240" viewBox="0 0 780 185" preserveAspectRatio="xMidYMid slice">` +
    backdrop +
    `</svg>` +
    `</g>` +
    `<rect x="64" y="408" width="1072" height="240" rx="20" fill="none" stroke="#27272a" stroke-width="1.5"/>`;

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${OG_WIDTH}" height="${OG_HEIGHT}" viewBox="0 0 ${OG_WIDTH} ${OG_HEIGHT}">` +
    `<defs><style>${STAND_IN_STATIC_CSS}</style>${card.baseDefs}</defs>` +
    `<rect width="${OG_WIDTH}" height="${OG_HEIGHT}" fill="#09090b"/>` +
    brandHeader(pill) +
    headline +
    locationMarkup +
    skylinePanel +
    `</svg>`
  );
}

function renderModelCard(card: Extract<OgCard, { readonly kind: "model" }>): string {
  const titleClean = sanitizeOgText(card.title);
  const fontSize = titleClean.length <= 22 ? 78 : titleClean.length <= 40 ? 64 : 52;
  const lineHeight = Math.round(fontSize * 1.12);
  const lines = wrapLines(titleClean, 1072, fontSize, 2);
  const startY = lines.length === 1 ? 228 : 196;
  const panelY = lines.length === 1 ? 290 : 326;
  const panelHeight = OG_HEIGHT - panelY + 24;

  const headline = lines
    .map(
      (line, index) =>
        `<text x="64" y="${startY + index * lineHeight}" font-family="Geist" font-size="${fontSize}" font-weight="700" fill="#fafafa" letter-spacing="-1.8">${escapeXml(line)}</text>`,
    )
    .join("");

  const heroTile = renderCarTile(card.tile, 0, {
    x: 64,
    y: panelY,
    width: 1072,
    height: panelHeight,
    rx: 22,
    viewWidth: 540,
    viewHeight: 200,
    carCenterX: 270,
    carGroundY: 168,
    carScale: 1.06,
  });

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${OG_WIDTH}" height="${OG_HEIGHT}" viewBox="0 0 ${OG_WIDTH} ${OG_HEIGHT}">` +
    `<defs><style>${STAND_IN_STATIC_CSS}</style>${card.baseDefs}</defs>` +
    `<rect width="${OG_WIDTH}" height="${OG_HEIGHT}" fill="#09090b"/>` +
    brandHeader() +
    headline +
    heroTile +
    `</svg>`
  );
}

function renderMakeCard(card: Extract<OgCard, { readonly kind: "make" }>): string {
  const nameClean = sanitizeOgText(card.name);
  const fontSize = nameClean.length <= 18 ? 84 : nameClean.length <= 32 ? 68 : 54;
  const lines = wrapLines(nameClean, 1072, fontSize, 2);
  const lineHeight = Math.round(fontSize * 1.12);
  const startY = lines.length === 1 ? 240 : 206;

  const headline = lines
    .map(
      (line, index) =>
        `<text x="64" y="${startY + index * lineHeight}" font-family="Geist" font-size="${fontSize}" font-weight="700" fill="#fafafa" letter-spacing="-2">${escapeXml(line)}</text>`,
    )
    .join("");

  let showcase = "";

  if (card.tiles.length >= 3) {
    // Match social-card.png's symmetrical 3-panel bottom strip layout.
    const tileY = lines.length === 1 ? 352 : 372;
    const tileHeight = OG_HEIGHT - tileY + 24;
    const tileWidth = 376;
    const gap = 20;
    const startX = Math.round((OG_WIDTH - (tileWidth * 3 + gap * 2)) / 2);

    showcase = card.tiles
      .slice(0, 3)
      .map((tile, index) =>
        renderCarTile(tile, index, {
          x: startX + index * (tileWidth + gap),
          y: tileY,
          width: tileWidth,
          height: tileHeight,
          rx: 20,
          viewWidth: 400,
          viewHeight: 200,
          carCenterX: 200,
          carGroundY: 168,
          carScale: 0.68,
        }),
      )
      .join("");
  } else if (card.tiles[0]) {
    const panelY = lines.length === 1 ? 302 : 332;
    const panelHeight = OG_HEIGHT - panelY + 24;

    showcase = renderCarTile(card.tiles[0], 0, {
      x: 64,
      y: panelY,
      width: 1072,
      height: panelHeight,
      rx: 22,
      viewWidth: 540,
      viewHeight: 200,
      carCenterX: 270,
      carGroundY: 168,
      carScale: 1.06,
    });
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${OG_WIDTH}" height="${OG_HEIGHT}" viewBox="0 0 ${OG_WIDTH} ${OG_HEIGHT}">` +
    `<defs><style>${STAND_IN_STATIC_CSS}</style>${card.baseDefs}</defs>` +
    `<rect width="${OG_WIDTH}" height="${OG_HEIGHT}" fill="#09090b"/>` +
    brandHeader() +
    headline +
    showcase +
    `</svg>`
  );
}

export function buildOgSvg(card: OgCard): string {
  switch (card.kind) {
    case "bounty":
      return renderBountyCard(card);
    case "yard":
      return renderYardCard(card);
    case "make":
      return renderMakeCard(card);
    case "model":
      return renderModelCard(card);
  }
}
