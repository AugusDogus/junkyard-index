import type { IngestionSource } from "~/lib/ingestion-source";

/**
 * Classifies one provider link from a vehicle row: does the page a buyer
 * lands on still show that vehicle (an inventory link) or that yard's search
 * page (a manual-search link)? Pure: callers fetch the page, plainly first
 * and then in a real browser when `classifyHttp` asks for one. See
 * docs/runbooks/provider-link-monitor.md.
 */

/** One live vehicle and the link its rows show (`VehicleDestination`). */
export type LinkSample = {
  readonly source: IngestionSource;
  readonly vin: string;
  readonly stockNumber: string | null;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly locationCode: string;
  readonly locationName: string;
  readonly destination: {
    readonly kind: "inventory" | "manual-search";
    readonly href: string;
  };
};

/** What a request for the link returned, after following redirects. */
export type FetchedPage =
  | {
      readonly kind: "page";
      readonly requestedUrl: string;
      readonly finalUrl: string;
      readonly status: number;
      readonly contentType: string | null;
      /** Cloudflare sent `cf-mitigated: challenge`. */
      readonly challengeHeader: boolean;
      /** The response body (cut to the fetcher's limit) or rendered DOM. */
      readonly body: string;
    }
  | {
      readonly kind: "error";
      readonly requestedUrl: string;
      readonly reason: "timeout" | "network";
      readonly message: string;
    };

export type LinkIdentifier = "vin" | "stock" | "year-make-model";

export type LinkFailure =
  | "http_status"
  | "soft_404"
  | "generic_homepage"
  | "off_site"
  | "wrong_vehicle"
  | "vehicle_missing"
  | "search_page_missing"
  /** The row has no usable link (set by the monitor, not the classifier). */
  | "no_provider_link";

export type LinkInconclusive =
  | "challenge"
  | "blocked"
  | "rate_limited"
  | "timeout"
  | "network"
  | "browser_unavailable"
  /** The rendered page shows only what its URL says, or our year and make
   * under another model name: neither the vehicle nor proof it is gone. */
  | "unconfirmed";

/** Why a plain request could not judge the link, so a browser should. */
export type BrowserNeed =
  | "app_shell"
  /** Redirected to another site that names nothing of ours. */
  | "off_site"
  /** A 5xx: a cookie or script gate (URG) as often as an outage. */
  | "server_error"
  /** A small 4xx page that is mostly script. */
  | "script_gate"
  | "challenge"
  | "blocked"
  | "rate_limited"
  | "timeout"
  | "network";

export type LinkEvidence = {
  readonly via: "http" | "browser";
  readonly finalUrl: string | null;
  readonly status: number | null;
  readonly matched: readonly LinkIdentifier[];
  /** The page title and the start of its visible text (or the text around
   * the first matched identifier), or the error. */
  readonly excerpt: string;
};

export type LinkVerdict =
  | { readonly outcome: "pass"; readonly evidence: LinkEvidence }
  | {
      readonly outcome: "fail";
      readonly reason: LinkFailure;
      readonly evidence: LinkEvidence;
    }
  | {
      readonly outcome: "inconclusive";
      readonly reason: LinkInconclusive;
      readonly evidence: LinkEvidence;
    };

export type HttpVerdict =
  | LinkVerdict
  | {
      readonly outcome: "needs_browser";
      readonly reason: BrowserNeed;
      readonly evidence: LinkEvidence;
    };

const EXCERPT_TEXT_CHARS = 160;
const EXCERPT_MAX_CHARS = 240;

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  "#39": "'",
};

function decodeEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (match, name) =>
    typeof name === "string" ? (ENTITIES[name] ?? match) : match,
  );
}

function collapse(text: string): string {
  return decodeEntities(text).replace(/\s+/g, " ").trim();
}

function titleOf(html: string): string {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return match?.[1] === undefined ? "" : collapse(match[1]);
}

function headingsOf(html: string): string {
  return [...html.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/gi)]
    .map((match) => collapse((match[1] ?? "").replace(/<[^>]+>/g, " ")))
    .join(" ");
}

/** The body's text as a reader sees it: no head, scripts, styles or tags. */
function visibleText(html: string): string {
  const body = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html)?.[1] ?? html;
  return collapse(
    body
      .replace(/<head[\s\S]*?<\/head>/gi, " ")
      .replace(/<(script|style|noscript|template)[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]+>/g, " "),
  );
}

/** The registrable site of a URL, roughly: its host without `www.`, cut to
 * the last two labels (three under a two-letter country's `co.`/`com.`). */
function siteOf(url: string): string | null {
  const parsed = URL.parse(url);
  if (!parsed) return null;
  const labels = parsed.hostname.toLowerCase().split(".").filter(Boolean);
  const country = labels.at(-1)?.length === 2;
  const second = labels.at(-2);
  const keep =
    country && (second === "co" || second === "com" || second === "org")
      ? 3
      : 2;
  return labels.slice(-keep).join(".");
}

function isRoot(url: string): boolean {
  const parsed = URL.parse(url);
  return (
    parsed !== null &&
    (parsed.pathname === "/" || parsed.pathname === "") &&
    parsed.search === ""
  );
}

const VIN_PATTERN = /^[A-HJ-NPR-Z0-9]{17}$/;
const VIN_VALUES: Readonly<Record<string, number>> = Object.fromEntries([
  ..."0123456789".split("").map((digit, value) => [digit, value]),
  ..."ABCDEFGHJKLMNPRSTUVWXYZ"
    .split("")
    .map((letter, index) => [
      letter,
      [1, 2, 3, 4, 5, 6, 7, 8, 1, 2, 3, 4, 5, 7, 9, 2, 3, 4, 5, 6, 7, 8, 9][
        index
      ],
    ]),
]);
const VIN_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];

/** A 17-character VIN whose North American check digit is right, so a
 * random 17-character token on a page is not read as another vehicle. */
function isCheckedVin(candidate: string): boolean {
  if (!VIN_PATTERN.test(candidate) || !/[0-9]/.test(candidate)) return false;
  let sum = 0;
  for (let index = 0; index < 17; index += 1)
    sum +=
      (VIN_VALUES[candidate.charAt(index)] ?? 0) * (VIN_WEIGHTS[index] ?? 0);
  const remainder = sum % 11;
  return candidate.charAt(8) === (remainder === 10 ? "X" : String(remainder));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsToken(haystack: string, token: string): boolean {
  return new RegExp(
    `(^|[^a-z0-9])${escapeRegExp(token.toLowerCase())}([^a-z0-9]|$)`,
  ).test(haystack);
}

/** The link's own text (requested and final URL), lowercased and decoded,
 * so identifiers a page merely repeats from its URL are not evidence. */
function urlText(page: Extract<FetchedPage, { kind: "page" }>): string {
  const decode = (url: string) => {
    try {
      return decodeURIComponent(url.replaceAll("+", " "));
    } catch {
      return url;
    }
  };
  // The server never receives a fragment, so server-rendered HTML cannot echo
  // it. (Page script could, but our links' fragments only name an element.)
  const sent = (url: string) => decode(url.split("#")[0] ?? url);
  return `${sent(page.requestedUrl)} ${sent(page.finalUrl)}`.toLowerCase();
}

/** The model as a page writes it: its first word, or the whole model when
 * that word is one character ("3 Series"). */
function modelToken(model: string): string {
  const trimmed = model.trim();
  const first = trimmed.split(/\s+/)[0] ?? "";
  return first.length >= 2 ? first : trimmed;
}

type Identifiers = {
  /** Shown on the page and not carried by the link's URL. */
  readonly matched: LinkIdentifier[];
  /** Shown on the page but also in the URL, so not evidence on their own. */
  readonly echoed: LinkIdentifier[];
  /** The page shows our year and make (not from the URL) but not our model. */
  readonly yearMakeOnly: boolean;
};

/** Which of the vehicle's identifiers the page shows. A stock number counts
 * only when it is long enough not to match by chance. */
function identifiers(
  sample: LinkSample,
  html: string,
  readable: string,
  url: string,
): Identifiers {
  const raw = html.toLowerCase();
  const text = readable.toLowerCase();
  const matched: LinkIdentifier[] = [];
  const echoed: LinkIdentifier[] = [];
  const add = (identifier: LinkIdentifier, inUrl: boolean) =>
    (inUrl ? echoed : matched).push(identifier);
  const vin = sample.vin.trim().toLowerCase();
  if (VIN_PATTERN.test(vin.toUpperCase()) && raw.includes(vin))
    add("vin", url.includes(vin));
  const stock = sample.stockNumber?.trim() ?? "";
  if (
    stock.length >= 4 &&
    !(stock.length < 5 && /^\d+$/.test(stock)) &&
    containsToken(raw, stock)
  )
    add("stock", containsToken(url, stock));
  const year = String(sample.year);
  const make = sample.make.trim();
  const model = modelToken(sample.model);
  const yearMake = containsToken(text, year) && containsToken(text, make);
  const yearMakeInUrl = containsToken(url, year) && containsToken(url, make);
  const modelShown = model.length >= 2 && containsToken(text, model);
  if (yearMake && modelShown)
    add("year-make-model", yearMakeInUrl && containsToken(url, model));
  return {
    matched,
    echoed,
    yearMakeOnly: yearMake && !modelShown && !yearMakeInUrl,
  };
}

function otherVehicleVins(sample: LinkSample, html: string): number {
  const own = sample.vin.trim().toUpperCase();
  const found = new Set(
    [...html.matchAll(/(?<![A-Za-z0-9])[A-HJ-NPR-Z0-9]{17}(?![A-Za-z0-9])/g)]
      .map((match) => match[0])
      .filter((candidate) => candidate !== own && isCheckedVin(candidate)),
  );
  return found.size;
}

const CHALLENGE_TITLE =
  /^(just a moment|attention required|access denied|checking your browser|please wait|one more step|ddos-guard)/i;
const CHALLENGE_MARKERS = [
  "cf-chl-",
  "cf_chl_opt",
  "chl_page",
  "challenge-error-text",
  "cf-browser-verification",
  "_incapsula_resource",
  "captcha-delivery.com",
  "px-captcha",
  "sucuri website firewall",
];

function isChallenge(page: Extract<FetchedPage, { kind: "page" }>): boolean {
  if (page.challengeHeader) return true;
  const raw = page.body.slice(0, 200_000).toLowerCase();
  return (
    CHALLENGE_TITLE.test(titleOf(page.body)) ||
    CHALLENGE_MARKERS.some((marker) => raw.includes(marker))
  );
}

const SOFT_404 =
  /\b404\b|not found|(cannot|can't|can’t|could not) be found|no longer (available|exists)|page (does not|doesn't|doesn’t) exist/i;

/** A 503 that is a throttle page, not an outage. */
const BUSY =
  /too many requests|a lot of traffic|try again (in a moment|soon|shortly)/i;

/** A 4xx page with less visible text than this and a script is a gate. */
const SCRIPT_GATE_TEXT_CHARS = 200;

const SEARCH_PAGE_WORDS =
  /\b(inventory|search|vehicles?|make|model|vin|stock)\b/i;

/** Where the first matched identifier appears in the visible text, so the
 * excerpt shows it rather than a cookie banner. */
function matchOffset(
  sample: LinkSample,
  text: string,
  matched: readonly LinkIdentifier[],
): number {
  const lower = text.toLowerCase();
  const needles = matched.map((identifier) => {
    switch (identifier) {
      case "vin":
        return sample.vin.trim().toLowerCase();
      case "stock":
        return (sample.stockNumber ?? "").trim().toLowerCase();
      case "year-make-model":
        return String(sample.year);
    }
  });
  const offsets = needles
    .map((needle) => (needle === "" ? -1 : lower.indexOf(needle)))
    .filter((offset) => offset >= 0);
  return offsets.length === 0 ? 0 : Math.min(...offsets);
}

function excerpt(title: string, text: string, from = 0): string {
  const start = from < EXCERPT_TEXT_CHARS / 2 ? 0 : from - 40;
  const joined = [title, text.slice(start, start + EXCERPT_TEXT_CHARS)]
    .filter((part) => part !== "")
    .join(" | ");
  return joined.length <= EXCERPT_MAX_CHARS
    ? joined
    : `${joined.slice(0, EXCERPT_MAX_CHARS - 1)}…`;
}

/** The verdict both passes share; `unjudged` says why a plain page could not
 * be judged, which only a browser can settle. */
type Analysis =
  | LinkVerdict
  | {
      readonly outcome: "unjudged";
      readonly reason: BrowserNeed;
      readonly evidence: LinkEvidence;
    };

function analyze(
  sample: LinkSample,
  page: FetchedPage,
  via: LinkEvidence["via"],
): Analysis {
  if (page.kind === "error")
    return {
      outcome: "unjudged",
      reason: page.reason,
      evidence: {
        via,
        finalUrl: null,
        status: null,
        matched: [],
        excerpt: page.message.slice(0, EXCERPT_MAX_CHARS),
      },
    };

  const title = titleOf(page.body);
  const text = visibleText(page.body);
  const found = identifiers(
    sample,
    page.body,
    `${title} ${text}`,
    urlText(page),
  );
  const { matched } = found;
  const evidence: LinkEvidence = {
    via,
    finalUrl: page.finalUrl,
    status: page.status,
    matched,
    excerpt: excerpt(title, text, matchOffset(sample, text, matched)),
  };
  const strong = matched.includes("vin") || matched.includes("stock");
  const otherVins = otherVehicleVins(sample, page.body);

  if (isChallenge(page))
    return { outcome: "unjudged", reason: "challenge", evidence };
  // Shopify answers plain requests 429; a browser gets the page.
  if (
    page.status === 429 ||
    (page.status === 503 && BUSY.test(`${title} ${text}`))
  )
    return { outcome: "unjudged", reason: "rate_limited", evidence };
  // 401/403 are bot blocks; a final 3xx is a redirect without a Location a
  // plain request could follow (a script redirect page).
  if (
    page.status === 401 ||
    page.status === 403 ||
    (page.status >= 300 && page.status < 400)
  )
    return { outcome: "unjudged", reason: "blocked", evidence };
  // URG answers a plain request 500 with a page that sets a cookie and
  // reloads; a browser gets the vehicle. Only a rendered error fails.
  if (via === "http" && page.status >= 500)
    return { outcome: "unjudged", reason: "server_error", evidence };
  if (
    via === "http" &&
    page.status >= 400 &&
    text.length < SCRIPT_GATE_TEXT_CHARS &&
    /<script/i.test(page.body)
  )
    return { outcome: "unjudged", reason: "script_gate", evidence };
  if (page.status < 200 || page.status >= 300)
    return { outcome: "fail", reason: "http_status", evidence };

  const offSite = siteOf(page.finalUrl) !== siteOf(page.requestedUrl);
  const toRoot = isRoot(page.finalUrl) && !isRoot(page.requestedUrl);
  if (toRoot && !strong)
    return { outcome: "fail", reason: "generic_homepage", evidence };
  if (offSite && !strong) {
    // The URL still names something: a client-rendered app on a new domain
    // may show the vehicle, which only a browser can tell. Without one the
    // monitor fails it as off_site (the Ario case).
    if (via === "http" && matched.length === 0 && otherVins === 0)
      return { outcome: "unjudged", reason: "off_site", evidence };
    return { outcome: "fail", reason: "off_site", evidence };
  }
  if (
    matched.length === 0 &&
    SOFT_404.test(`${title} ${headingsOf(page.body)}`)
  )
    return { outcome: "fail", reason: "soft_404", evidence };

  switch (sample.destination.kind) {
    case "inventory":
      // A page listing other vehicles needs ours by VIN or stock number.
      if (strong || (matched.length > 0 && otherVins === 0))
        return { outcome: "pass", evidence };
      // Another vehicle's VIN means the page rendered vehicle data: not ours.
      if (otherVins > 0)
        return { outcome: "fail", reason: "wrong_vehicle", evidence };
      if (via === "browser" && (found.echoed.length > 0 || found.yearMakeOnly))
        return { outcome: "inconclusive", reason: "unconfirmed", evidence };
      return { outcome: "unjudged", reason: "app_shell", evidence };
    case "manual-search":
      if (
        !(page.contentType ?? "text/html").includes("html") ||
        SEARCH_PAGE_WORDS.test(`${title} ${text}`)
      )
        return { outcome: "pass", evidence };
      return { outcome: "unjudged", reason: "app_shell", evidence };
  }
}

export const ProviderLinkCheck = {
  /** A plain request's verdict, or which reason a browser must settle. */
  classifyHttp(sample: LinkSample, page: FetchedPage): HttpVerdict {
    const analysis = analyze(sample, page, "http");
    return analysis.outcome === "unjudged"
      ? { ...analysis, outcome: "needs_browser" }
      : analysis;
  },

  /** A rendered page's verdict: what a plain request could not judge is
   * now inconclusive (blocked) or failed (the vehicle never appeared). */
  classifyBrowser(sample: LinkSample, page: FetchedPage): LinkVerdict {
    const analysis = analyze(sample, page, "browser");
    if (analysis.outcome !== "unjudged") return analysis;
    switch (analysis.reason) {
      case "challenge":
      case "blocked":
      case "rate_limited":
      case "timeout":
      case "network":
        return {
          outcome: "inconclusive",
          reason: analysis.reason,
          evidence: analysis.evidence,
        };
      // `analyze` judges these itself for a rendered page.
      case "server_error":
      case "script_gate":
        return {
          outcome: "fail",
          reason: "http_status",
          evidence: analysis.evidence,
        };
      case "off_site":
        return {
          outcome: "fail",
          reason: "off_site",
          evidence: analysis.evidence,
        };
      case "app_shell":
        return {
          outcome: "fail",
          reason:
            sample.destination.kind === "inventory"
              ? "vehicle_missing"
              : "search_page_missing",
          evidence: analysis.evidence,
        };
    }
  },
} as const;
