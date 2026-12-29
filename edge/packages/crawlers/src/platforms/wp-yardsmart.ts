import { normalizeCanonicalColor } from "../engine/public.ts";

export const YARDSMART_KNOWN_COLORS: ReadonlySet<string> = new Set([
  "Beige",
  "Black",
  "Blue",
  "Bronze",
  "Brown",
  "Burgundy",
  "Champagne",
  "Charcoal",
  "Copper",
  "Gold",
  "Gray",
  "Green",
  "Maroon",
  "Multi",
  "Orange",
  "Pewter",
  "Pink",
  "Purple",
  "Red",
  "Silver",
  "Tan",
  "Teal",
  "Violet",
  "White",
  "Yellow",
]);

export function normalizeYardSmartKnownColor(raw: string | null | undefined): string | null {
  const color = normalizeCanonicalColor(raw ?? null);

  if (color === null) return null;

  return color.split(/[/&]/u).every((part) => {
    const base = part.trim().replace(/^(?:(?:light|dark|medium|metallic|2 tone)\s+)+/iu, "");

    return YARDSMART_KNOWN_COLORS.has(normalizeCanonicalColor(base) ?? "");
  })
    ? color
    : null;
}

export function isYardSmartMissingText(value: string): boolean {
  return (
    /^(?:|other|unknown|none|null|na|0+)$/u.test(value.toLowerCase().replace(/[\s/_.-]+/gu, "")) ||
    !/[A-Z0-9]/iu.test(value)
  );
}

export function parseYardSmartSetDate(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;

  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u.test(raw)) return null;
  const normalized = raw.replace(" ", "T");
  const date = new Date(`${normalized}Z`);

  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== normalized) {
    return null;
  }

  return `${raw.slice(0, 10)}T00:00:00.000Z`;
}

export function validateYardSmartPhotoUrl(
  raw: string | null | undefined,
  origin: string,
  yardCode: string,
  recordId: string,
): string | null {
  if (raw === null || raw === undefined) return null;
  const url = URL.parse(raw);

  if (
    url === null ||
    url.origin !== origin ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0 ||
    !new RegExp(`^/yardsmart/${yardCode}/${recordId}/[1-9]\\d*\\.jpg$`, "u").test(url.pathname)
  ) {
    return null;
  }

  return url.href;
}
