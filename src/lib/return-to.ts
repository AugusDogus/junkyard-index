const origin = "https://return-to.invalid";

declare const brand: unique symbol;

/** A same-site path, checked by `ReturnTo.parse`, safe to redirect to. */
export type ReturnTo = string & { readonly [brand]: "ReturnTo" };

/**
 * A rooted path with no protocol-relative start, backslash, space or
 * control character. Plain code, not a schema: the header's Sign in link
 * parses one on every page, so a validation library would ship everywhere.
 */
function isReturnTo(value: string): value is ReturnTo {
  return (
    value.startsWith("/") &&
    !/^\/[\\/]/.test(value) &&
    !value.includes("\\") &&
    Array.from(value).every(
      (character) =>
        character.charCodeAt(0) > 32 && character.charCodeAt(0) !== 127,
    )
  );
}

function searchPage(): ReturnTo {
  const path = "/search";
  if (isReturnTo(path)) return path;
  throw new Error(
    "ReturnTo's fallback /search failed its own path check, so isReturnTo is broken. Fix isReturnTo in src/lib/return-to.ts.",
  );
}

/** URLSearchParams already decodes once. Also accept a once-encoded same-site path. */
function parse(input: unknown): ReturnTo {
  const fallback = searchPage();
  if (typeof input !== "string") return fallback;
  let path = input;
  try {
    if (/^%2f/i.test(path)) path = decodeURIComponent(path);
    if (!isReturnTo(path)) return fallback;
    const url = new URL(path, origin);
    if (url.origin !== origin) return fallback;
    // Dot-segment normalization can expose a leading double slash.
    const normalized = url.pathname + url.search + url.hash;
    return isReturnTo(normalized) ? normalized : fallback;
  } catch {
    return fallback;
  }
}

/** The destination in a query string such as `location.search`. */
function fromSearch(search: string): ReturnTo {
  return parse(new URLSearchParams(search).get("returnTo"));
}

/** Where a signed-in visitor goes instead of a sign-in or sign-up page. */
function forSignedIn(returnTo: ReturnTo): ReturnTo {
  // Unknown auth routes also fall back to sign-in, so exclude the whole shell.
  return returnTo.startsWith("/auth/") ? parse("/search") : returnTo;
}

export const ReturnTo = { parse, fromSearch, forSignedIn } as const;
