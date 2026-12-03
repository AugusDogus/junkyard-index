const pendingKey = "junkyard-pricing-cta";
const denied = new Set(["0", "false", "no", '"0"', '"false"', '"no"']);
const handoffWindowMs = 30_000;

type CtaLocation = "pricing_plan" | "bottom_start_free" | "bottom_search";

function destination(location: CtaLocation): string {
  return location === "bottom_search" ? "/search" : "/auth/sign-up";
}

function readConsent(token: string): boolean {
  if (
    ["1", "true", "yes"].includes(navigator.doNotTrack ?? "") ||
    ("globalPrivacyControl" in navigator &&
      navigator.globalPrivacyControl === true)
  )
    return false;

  const key = "__ph_opt_in_out_" + token;
  return (
    !denied.has(localStorage.getItem(key) ?? "") &&
    !document.cookie.split(";").some((item) => {
      const cookie = item.trim();
      return (
        cookie.startsWith(key + "=") &&
        denied.has(decodeURIComponent(cookie.slice(key.length + 1)))
      );
    })
  );
}

/** The Astro guest document leaves before its analytics SDK may be ready. */
export function takePricingCta(path: URL, token: string): CtaLocation | null {
  if (path.pathname !== "/auth/sign-up" && path.pathname !== "/search")
    return null;

  try {
    const pending = sessionStorage.getItem(pendingKey);
    if (!pending) return null;
    sessionStorage.removeItem(pendingKey);

    if (!readConsent(token)) return null;

    const value: unknown = JSON.parse(pending);
    if (
      typeof value !== "object" ||
      value === null ||
      !("location" in value) ||
      !("path" in value) ||
      !("at" in value) ||
      typeof value.at !== "number"
    )
      return null;

    const { location, at } = value;
    const age = Date.now() - at;
    if (
      (location !== "pricing_plan" &&
        location !== "bottom_start_free" &&
        location !== "bottom_search") ||
      value.path !== path.pathname + path.search ||
      path.pathname !== destination(location) ||
      !Number.isFinite(age) ||
      age < 0 ||
      age > handoffWindowMs
    )
      return null;

    return location;
  } catch {
    return null;
  }
}
