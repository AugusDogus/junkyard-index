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

export const AuthPage = {
  pages,
  fromPath,
  returnTo,
  href,
  handoff,
  site,
  documentUrl,
  discordAuthorization,
  termsVersion: "2026-08-24",
} as const;

export type AuthPage = Page;
