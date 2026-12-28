const PREFIX = "~nv1:";
const GENERATION = /^g([1-9]\d*)$/u;
const ENCODED_SEGMENT = /^(?:[^:%\s]|%25|%3A|%20)+$/u;

function encodeSegment(value: string): string {
  return value.replaceAll("%", "%25").replaceAll(":", "%3A").replaceAll(" ", "%20");
}

const DECODED_SEGMENTS = new Map([
  ["%20", " "],
  ["%3A", ":"],
  ["%25", "%"],
]);

function decodeSegment(value: string): string {
  return value.replace(/%(?:20|3A|25)/gu, (seq) => DECODED_SEGMENTS.get(seq) ?? seq);
}

function normalizeYardId(raw: string): string | null {
  const collapsed = raw.trim().replace(/\s+/gu, " ");

  if (!collapsed) return null;

  return encodeSegment(collapsed.replace(/[a-z]/gu, (char) => char.toUpperCase()));
}

function format(input: {
  readonly source: string;
  readonly yard: string;
  readonly yardId: string;
  readonly gen?: number;
}): string | null {
  const source = input.source.trim();
  const yard = input.yard.trim();
  const idNorm = normalizeYardId(input.yardId);
  const gen = input.gen ?? 1;

  if (!source || !yard || idNorm === null || !Number.isSafeInteger(gen) || gen < 1) return null;

  return `${PREFIX}${encodeSegment(source)}:${encodeSegment(yard)}:${idNorm}:g${gen}`;
}

function parse(key: string) {
  if (!key.startsWith(PREFIX)) return null;

  const parts = key.slice(PREFIX.length).split(":");

  if (parts.length !== 4) return null;
  const [rawSource, rawYard, idNorm, genPart] = parts;

  if (
    !rawSource ||
    !rawYard ||
    !idNorm ||
    !genPart ||
    !ENCODED_SEGMENT.test(rawSource) ||
    !ENCODED_SEGMENT.test(rawYard) ||
    !ENCODED_SEGMENT.test(idNorm) ||
    /[a-z]/u.test(idNorm)
  )
    return null;

  const genMatch = GENERATION.exec(genPart);

  if (!genMatch?.[1]) return null;
  const gen = Number.parseInt(genMatch[1], 10);

  if (!Number.isSafeInteger(gen) || gen < 1) return null;

  return {
    source: decodeSegment(rawSource),
    yard: decodeSegment(rawYard),
    idNorm,
    gen,
  };
}

function withGeneration(key: string, gen: number): string | null {
  const parsed = parse(key);

  if (parsed === null || !Number.isSafeInteger(gen) || gen < 1) return null;

  return `${PREFIX}${encodeSegment(parsed.source)}:${encodeSegment(parsed.yard)}:${parsed.idNorm}:g${gen}`;
}

function yardPrefix(
  source: string,
  yard: string,
): { readonly start: string; readonly end: string } | null {
  const s = source.trim();
  const y = yard.trim();

  if (!s || !y) return null;
  const base = `${PREFIX}${encodeSegment(s)}:${encodeSegment(y)}`;

  return { start: `${base}:`, end: `${base};` };
}

function isSynthetic(key: string): boolean {
  return key.startsWith(PREFIX);
}

function isRealVin(key: string): boolean {
  return !isSynthetic(key) && key.trim().length > 0;
}

function displayVin(key: string): string | null {
  return isSynthetic(key) ? null : key;
}

function hashHex(input: string, seed: number): string {
  let hash = seed >>> 0;

  for (let i = 0; i < input.length; i++) {
    hash = Math.imul(hash ^ input.charCodeAt(i), 16777619);
  }

  hash = Math.imul(hash ^ (hash >>> 16), 2246822507);
  hash = Math.imul(hash ^ (hash >>> 13), 3266489909);

  return ((hash ^ (hash >>> 16)) >>> 0).toString(16).padStart(8, "0");
}

function publicId(key: string): string {
  if (!isSynthetic(key)) return key;

  return `nv-${hashHex(key, 2166136261)}${hashHex(key, 3735928559)}`;
}

export const VehicleKey = {
  PREFIX,
  normalizeYardId,
  format,
  parse,
  withGeneration,
  yardPrefix,
  isSynthetic,
  isRealVin,
  displayVin,
  publicId,
} as const;
