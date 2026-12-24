import { parseAccountHintFromCookieHeader } from "../components/header-account.ts";

const denied = new Set(["0", "false", "no", '"0"', '"false"', '"no"']);
const QA_STORAGE_KEY = "junkyard-index:qa-session";
const AUTOMATED_UA = /HeadlessChrome|Playwright/iu;
const INTERNAL_QA_DOMAIN = "@junkyardindex.com";

export function isQaAnalyticsSession(input?: {
  readonly webdriver?: boolean | undefined;
  readonly userAgent?: string | undefined;
  readonly search?: string | undefined;
  readonly cookie?: string | undefined;
  readonly storage?: Pick<Storage, "getItem" | "setItem"> | null | undefined;
}): boolean {
  const webdriver = input?.webdriver ?? ("navigator" in globalThis && navigator.webdriver === true);

  if (webdriver) return true;

  const ua = input?.userAgent ?? ("navigator" in globalThis ? navigator.userAgent : "");

  if (AUTOMATED_UA.test(ua)) return true;

  const cookieHeader = input?.cookie ?? ("document" in globalThis ? document.cookie : "");
  const accountHint = parseAccountHintFromCookieHeader(cookieHeader);

  if (accountHint && accountHint.email.toLowerCase().endsWith(INTERNAL_QA_DOMAIN)) return true;

  const search = input?.search ?? ("location" in globalThis ? window.location.search : "");
  const storage = input?.storage ?? ("sessionStorage" in globalThis ? sessionStorage : null);

  try {
    if (search && new URLSearchParams(search).get("jyi_qa") === "1") {
      storage?.setItem(QA_STORAGE_KEY, "1");

      return true;
    }

    if (storage?.getItem(QA_STORAGE_KEY) === "1") return true;
  } catch {
    // Ignore storage access errors in restricted contexts.
  }

  return false;
}

export function permitsAnalytics(token?: string) {
  if (
    ["1", "true", "yes"].includes(navigator.doNotTrack ?? "") ||
    ("globalPrivacyControl" in navigator && navigator.globalPrivacyControl === true) ||
    isQaAnalyticsSession()
  )
    return false;
  const prefix = "__ph_opt_in_out_";
  const isConsentKey = (key: string) => (token ? key === prefix + token : key.startsWith(prefix));

  try {
    return (
      !Object.keys(localStorage).some(
        (key) => isConsentKey(key) && denied.has(localStorage.getItem(key) ?? ""),
      ) &&
      !document.cookie.split(";").some((item) => {
        const cookie = item.trim();
        const equals = cookie.indexOf("=");

        return (
          equals >= 0 &&
          isConsentKey(cookie.slice(0, equals)) &&
          denied.has(decodeURIComponent(cookie.slice(equals + 1)))
        );
      })
    );
  } catch {
    return false;
  }
}
