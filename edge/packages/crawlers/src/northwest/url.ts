export const NORTHWEST_ORIGIN = "https://northwestautoparts.com";

/** Preserve literal native punctuation. Do not let URL parsing repair a path. */
function literalReference(raw: string): boolean {
  if (
    !raw ||
    /[\s\\?#]/.test(raw) ||
    [...raw].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  )
    return false;
  const absolute = /^(?:https:\/\/|\/\/)([^/]+)(.*)$/i.exec(raw);

  if (absolute?.[1]?.includes("@")) return false;
  const path = absolute ? (absolute[2] ?? "") : raw;

  if (path.includes("//")) return false;

  try {
    return path.split("/").every((part, index, parts) => {
      if (!part) return index === 0 || index === parts.length - 1;
      const decoded = decodeURIComponent(part);

      return /^[a-z0-9_().~+-]+$/i.test(decoded) && /[a-z0-9]/i.test(decoded);
    });
  } catch {
    return false;
  }
}

function owned(url: URL | null): url is URL {
  return (
    url !== null &&
    url.origin === NORTHWEST_ORIGIN &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  );
}

/** The base is an actual source URL, never an arbitrary referring page. */
function northwestOwnedUrl(raw: string, base: string = NORTHWEST_ORIGIN): URL | null {
  const source = literalReference(base) ? URL.parse(base) : null;

  if (!owned(source) || !literalReference(raw)) return null;
  const url = URL.parse(raw, source);

  return owned(url) ? url : null;
}

/** Validate a published make/model path without deriving any native YMM. */
export function northwestBrowsePath(
  raw: string,
  depth: 1 | 2,
  base: string = NORTHWEST_ORIGIN,
): string | null {
  const url = northwestOwnedUrl(raw, base);

  if (!url) return null;
  const segments = url.pathname.replace(/\/$/, "").split("/");

  return segments.length === depth + 2 && segments[1] === "parts" && segments[2] !== "makes"
    ? url.pathname
    : null;
}
