import { Result } from "effect";

const settings = new Map([
  ["/settings", "Settings | Junkyard Index"],
  ["/settings/account", "Account settings"],
  ["/settings/billing", "Plan and billing settings"],
  ["/settings/notifications", "Notification settings"],
  ["/settings/searches", "Search settings"],
]);

export const protectedRoute = (url: URL) => {
  const title = settings.get(url.pathname);

  if (title) {
    const path = url.pathname + url.search;

    return { title, returnTo: path.includes("\\") ? "/search" : path };
  }

  if (url.pathname === "/subscribe") {
    const tiers = url.searchParams.getAll("tier");
    const intervals = url.searchParams.getAll("interval");
    const tier = tiers.length === 1 && tiers[0] === "lite" ? "lite" : "full";
    const interval = intervals.length === 1 && intervals[0] === "annual" ? "annual" : "monthly";

    return {
      title: "Subscribe to Alerts | Junkyard Index",
      returnTo: `/subscribe?tier=${tier}&interval=${interval}`,
    };
  }

  const id = /^\/saved-searches\/([^/]+)\/edit$/u.exec(url.pathname)?.[1];

  if (!id) return null;
  const decoded = Result.try(() => decodeURIComponent(id));

  if (Result.isFailure(decoded)) return null;

  return {
    title: "Edit saved search | Junkyard Index",
    returnTo: `/saved-searches/${encodeURIComponent(decoded.success)}/edit`,
  };
};

export const sessionCookie = (header: string | undefined) => {
  const cookies = header
    ?.split(";")
    .map((pair) => pair.trim())
    .filter((pair) => pair.startsWith("__Secure-better-auth.session_token="));

  return cookies?.length === 1 ? cookies[0] : undefined;
};
