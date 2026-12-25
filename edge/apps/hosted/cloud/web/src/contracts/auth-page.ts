const site = "https://junkyardindex.com";

const pages = {
  "sign-in": {
    title: "Sign in",
    heading: "Sign in to Junkyard Index",
    description: "Sign in to continue tracking your searches.",
  },
  "sign-up": {
    title: "Create an account",
    heading: "Create your Junkyard Index account",
    description: "Track inventory across salvage yard networks.",
  },
  "forgot-password": {
    title: "Forgot password",
    heading: "Forgot password",
    description: "Enter your email to receive a reset link",
  },
  "reset-password": {
    title: "Reset password",
    heading: "Reset password",
    description: "Enter your new password",
  },
} as const;

type Page = keyof typeof pages;

function fromPath(path: string): Page | null {
  if (!path.startsWith("/auth/") || path === "/auth/") return null;

  const page = path.slice("/auth/".length);

  // Production's catch-all renders the sign-in shell at unknown /auth/* paths.
  return isPage(page) ? page : "sign-in";
}

function isPage(page: string): page is Page {
  return Object.hasOwn(pages, page);
}

function parseUrl(value: string, base?: string) {
  try {
    return new URL(value, base);
  } catch {
    return null;
  }
}

function discordAuthorization(value: string | null | undefined) {
  const url = value ? parseUrl(value) : null;

  return url?.origin === "https://discord.com" &&
    !url.username &&
    !url.password &&
    url.pathname === "/api/oauth2/authorize"
    ? url.href
    : null;
}

function returnTo(search: string) {
  const candidate = new URLSearchParams(search).get("returnTo");

  if (!candidate) return "/search";
  let path: string;

  try {
    path = /^%2f/i.test(candidate) ? decodeURIComponent(candidate) : candidate;
  } catch {
    return "/search";
  }

  if (!path.startsWith("/") || path.startsWith("//") || /[\\\s\p{Cc}]/u.test(path))
    return "/search";
  const parsed = parseUrl(path, site);

  if (!parsed || parsed.origin !== site || parsed.pathname.startsWith("//")) return "/search";

  return parsed.pathname + parsed.search + parsed.hash;
}

function href(page: Page, destination: string) {
  return "/auth/" + page + "?returnTo=" + encodeURIComponent(destination);
}

function handoff(page: Page, search: string) {
  const location = new URL("/auth/" + page, site);

  if (page === "reset-password") {
    const token = new URLSearchParams(search).get("token");

    if (token) location.searchParams.set("token", token);
  }

  if (page === "sign-in" || page === "sign-up" || new URLSearchParams(search).has("returnTo")) {
    location.searchParams.set("returnTo", returnTo(search));
  }

  return location.href;
}

// The browser redeems a reset token. Keep it out of SSR state, navigation and RPC.
function documentUrl(input: URL) {
  const page = new URL(input);
  page.search = "";

  if (input.searchParams.has("returnTo")) page.searchParams.set("returnTo", returnTo(input.search));

  return page;
}

const MAX_CHECKOUT_RETURN_LENGTH = 512;

function humanizeSlug(slug: string): string {
  return decodeURIComponent(slug)
    .replaceAll("-", " ")
    .replace(/\s+/gu, " ")
    .trim()
    .split(" ")
    .flatMap((word) =>
      word ? [word.length <= 2 ? word.toUpperCase() : word[0]?.toUpperCase() + word.slice(1)] : [],
    )
    .join(" ");
}

function safeCheckoutReturn(raw: string | null | undefined): string | null {
  if (!raw) return null;

  const trimmed = raw.trim();

  if (!trimmed || trimmed.length > MAX_CHECKOUT_RETURN_LENGTH) return null;

  let path: string;

  try {
    path = /^%2f/iu.test(trimmed) ? decodeURIComponent(trimmed) : trimmed;
  } catch {
    return null;
  }

  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.length > MAX_CHECKOUT_RETURN_LENGTH ||
    /[\\\s\p{Cc}]/u.test(path)
  ) {
    return null;
  }

  const parsed = parseUrl(path, site);

  if (!parsed || parsed.origin !== site || parsed.pathname.startsWith("//")) return null;

  const { pathname } = parsed;

  if (
    pathname !== "/search" &&
    pathname !== "/bounties" &&
    pathname !== "/settings/searches" &&
    !pathname.startsWith("/junkyards/") &&
    !pathname.startsWith("/cars/") &&
    !/^\/saved-searches\/[A-Za-z0-9_-]+\/edit$/u.test(pathname)
  ) {
    return null;
  }

  return pathname + parsed.search;
}

const SEARCH_TARGET_PARAM_KEYS = [
  "minYear",
  "maxYear",
  "radius",
  "makes[]",
  "colors[]",
  "states[]",
  "yards[]",
  "sources[]",
  "drivetrains[]",
  "transmissions[]",
  "engines[]",
  "trims[]",
] as const;

function hasSearchParamsAlertTarget(params: URLSearchParams): boolean {
  if ((params.get("q") ?? "").trim().length > 0) return true;

  if ((params.get("lat") ?? "").trim().length > 0 && (params.get("lng") ?? "").trim().length > 0)
    return true;

  return SEARCH_TARGET_PARAM_KEYS.some((key) =>
    params.getAll(key).some((value) => value.trim().length > 0),
  );
}

function postCheckoutDestination(raw: string | null | undefined): string {
  const safe = safeCheckoutReturn(raw);

  if (!safe) return "/settings/searches?checkout=success";

  const parsed = parseUrl(safe, site);

  if (!parsed) return "/settings/searches?checkout=success";

  if (parsed.pathname === "/settings/searches") return "/settings/searches?checkout=success";

  if (/^\/saved-searches\/[A-Za-z0-9_-]+\/edit$/u.test(parsed.pathname)) {
    const params = new URLSearchParams(parsed.search);
    params.set("focus", "alerts");
    params.set("subscription", "success");

    return parsed.pathname + "?" + params.toString();
  }

  if (parsed.pathname === "/bounties") {
    const params = new URLSearchParams(parsed.search);
    params.set("subscription", "success");

    return "/bounties?" + params.toString();
  }

  if (parsed.pathname === "/search") {
    const params = new URLSearchParams(parsed.search);
    params.delete("advanced");

    if (hasSearchParamsAlertTarget(params)) {
      params.set("saveSearch", "1");
    } else {
      params.delete("saveSearch");
      params.set("focus", "search");
    }

    params.set("subscription", "success");

    return "/search?" + params.toString();
  }

  const params = new URLSearchParams();
  const segments = parsed.pathname.split("/").filter(Boolean);

  if (segments[0] === "cars" && segments[1]) {
    const query = [segments[1], segments[2]]
      .flatMap((segment) => (segment ? [humanizeSlug(segment)] : []))
      .join(" ")
      .trim();

    if (query) params.set("q", query);
  } else if (segments[0] === "junkyards" && segments[2]) {
    const makeIdx = segments.indexOf("make");
    const modelIdx = segments.indexOf("model");

    const query =
      makeIdx > 0 && segments[makeIdx + 1]
        ? [segments[makeIdx + 1], modelIdx > 0 ? segments[modelIdx + 1] : undefined]
            .flatMap((segment) => (segment ? [humanizeSlug(segment)] : []))
            .join(" ")
            .trim()
        : humanizeSlug(segments[2]);

    if (query) params.set("q", query);
  }

  params.set("saveSearch", "1");
  params.set("subscription", "success");

  return "/search?" + params.toString();
}

function subscribeHref(input: {
  readonly tier: "lite" | "full";
  readonly interval: "monthly" | "annual";
  readonly returnTo?: string | null | undefined;
}): string {
  const params = new URLSearchParams({
    tier: input.tier,
    interval: input.interval,
  });

  const safe = safeCheckoutReturn(input.returnTo);

  if (safe) params.set("returnTo", safe);

  return "/subscribe?" + params.toString();
}

export const AuthPage = {
  pages,
  fromPath,
  returnTo,
  safeCheckoutReturn,
  postCheckoutDestination,
  subscribeHref,
  href,
  handoff,
  site,
  documentUrl,
  discordAuthorization,
  termsVersion: "2026-12-15",
} as const;

export type AuthPage = Page;
