import { createHash } from "node:crypto";
import {
  inventoryHtmlAttribute,
  stripInventoryRawText,
} from "./inventory-html";
const MAX_BYTES = 2 * 1024 * 1024;
const CLIENT_CHALLENGE_MAX_BYTES = 16 * 1024;
const CLIENT_CHALLENGE_TITLE_RE =
  /<title\b[^>]*>\s*Client Challenge\s*<\/title\s*>/i;
const CLIENT_CHALLENGE_JS_DISABLED_RE =
  /\bJavaScript is disabled in your browser\b/i;
const CLIENT_CHALLENGE_JS_INTERSTITIAL_RE =
  /\b(?:Please enable JavaScript|Client Challenge|challenge)\b/i;

/**
 * Recognizes the small HTTP 200 JavaScript interstitial (`<= 16 KiB`) served
 * by heavytruckparts.net when an edge IP is challenged, so callers classify it
 * as a blocked response instead of a changed store owner or missing region.
 */
export function isHeavyTruckPartsChallengeHtml(raw: string): boolean {
  if (
    raw.length > CLIENT_CHALLENGE_MAX_BYTES ||
    Buffer.byteLength(raw) > CLIENT_CHALLENGE_MAX_BYTES
  )
    return false;
  if (CLIENT_CHALLENGE_TITLE_RE.test(raw)) return true;
  return (
    CLIENT_CHALLENGE_JS_DISABLED_RE.test(raw) &&
    CLIENT_CHALLENGE_JS_INTERSTITIAL_RE.test(raw)
  );
}

export class HeavyTruckPartsChallengeError extends Error {
  readonly tag = "HeavyTruckPartsChallengeError";
  constructor(raw: string, responseHeaderParts: readonly string[] = []) {
    const details = [
      heavyTruckPartsHtmlDiagnostics(raw),
      ...responseHeaderParts,
    ].join(", ");
    super(`Blocked by HTTP 200 Client Challenge interstitial (${details})`);
    this.name = "HeavyTruckPartsChallengeError";
  }
}

export const heavyTruckPartsHash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const entities = new Map([
  ["amp", "&"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["lt", "<"],
  ["gt", ">"],
]);
export function heavyTruckPartsText(value: string): string {
  return value
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity: string, key: string) => {
      if (!key.startsWith("#"))
        return entities.get(key.toLowerCase()) ?? entity;
      const hex = /^#x/i.test(key);
      const point = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (
        point <= 0 ||
        point > 0x10ffff ||
        (point >= 0xd800 && point <= 0xdfff)
      )
        throw new Error(
          "HeavyTruckParts HTML contains an invalid character reference",
        );
      return String.fromCodePoint(point);
    })
    .replace(/\s+/g, " ")
    .trim();
}
export function heavyTruckPartsDocument(raw: string): string {
  if (isHeavyTruckPartsChallengeHtml(raw))
    throw new HeavyTruckPartsChallengeError(raw);
  const clean = stripInventoryRawText(raw);
  if (
    Buffer.byteLength(raw) > MAX_BYTES ||
    !/<\/body>\s*<\/html>\s*$/i.test(clean)
  )
    throw new Error("HeavyTruckParts document is oversized or truncated");
  return clean;
}
export function heavyTruckPartsDivs(raw: string, className: string): string[] {
  const starts = [...raw.matchAll(/<div\b[^>]*>/gi)].filter(([tag]) =>
    inventoryHtmlAttribute(tag, "class")?.split(/\s+/).includes(className),
  );
  return starts.map((start) => {
    const tail = raw.slice(start.index);
    let depth = 0;
    for (const tag of tail.matchAll(/<\/?div\b[^>]*>/gi)) {
      depth += /^<\//.test(tag[0]) ? -1 : 1;
      if (depth === 0) return tail.slice(0, tag.index + tag[0].length);
    }
    throw new Error("HeavyTruckParts inventory contains an incomplete div");
  });
}
export const heavyTruckPartsAnchors = (raw: string) =>
  [...raw.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/gi)].map((a) => ({
    href: heavyTruckPartsText(inventoryHtmlAttribute(a[1] ?? "", "href") ?? ""),
    text: heavyTruckPartsText(a[2] ?? ""),
  }));

function diagnosticText(value: string): string {
  try {
    return heavyTruckPartsText(value);
  } catch {
    return value
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
}

/** Bounded single-line HTML diagnostic summary for store/region/challenge failures. */
export function heavyTruckPartsHtmlDiagnostics(raw: string): string {
  const bytes = Buffer.byteLength(raw);
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(raw);
  const title = titleMatch?.[1]
    ? diagnosticText(titleMatch[1]).slice(0, 120)
    : "none";
  const visible = raw.replace(
    /<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
    " ",
  );
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/i.exec(visible);
  const snippet = diagnosticText(bodyMatch?.[1] ?? visible).slice(0, 160);
  return `bytes=${bytes}, title=${JSON.stringify(title)}, snippet=${JSON.stringify(snippet)}`;
}
