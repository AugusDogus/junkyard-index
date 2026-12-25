import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";

/**
 * Coherent per-chunk browser profile generator and session store.
 *
 * Each ingestion chunk binds ONE realistic late-2026 desktop browser profile
 * and ONE 8-character alphanumeric session ID via `AsyncLocalStorage`, so
 * every request within a chunk presents the same browser/OS identity (and,
 * paired with Evomi sticky sessions, the same residential IP) while the next
 * chunk rotates to a fresh profile and residential IP.
 *
 * Chromium profiles (Chrome / Edge) emit matching `Sec-CH-UA` (with realistic
 * GREASE brands and exact major version), `Sec-CH-UA-Mobile`, and
 * `Sec-CH-UA-Platform`. Firefox and Safari profiles strictly omit `Sec-CH-UA*`.
 */

export type ChromiumBrowserProfile = {
  readonly family: "chrome" | "edge";
  readonly platform: "Windows" | "macOS" | "Linux";
  readonly major: number;
  readonly userAgent: string;
  readonly acceptLanguage: string;
  readonly secChUa: string;
  readonly secChUaMobile: "?0";
  readonly secChUaPlatform: `"Windows"` | `"macOS"` | `"Linux"`;
};

export type NonChromiumBrowserProfile = {
  readonly family: "firefox" | "safari";
  readonly platform: "Windows" | "macOS";
  readonly version: string;
  readonly userAgent: string;
  readonly acceptLanguage: string;
};

export type BrowserProfile = ChromiumBrowserProfile | NonChromiumBrowserProfile;

export interface CrawlSessionState {
  readonly profile: BrowserProfile;
  readonly sessionId: string;
}

export interface DocumentHeaderOptions {
  readonly referer?: string;
  readonly fetchSite?: "same-origin" | "none" | "cross-site";
  readonly cookie?: string;
}

export interface ApiHeaderOptions {
  readonly origin?: string;
  readonly referer?: string;
  readonly fetchSite?: "cross-site" | "same-origin" | "same-site";
  readonly accept?: string;
}

const ACCEPT_LANGUAGES = [
  "en-US,en;q=0.9",
  "en-US,en;q=0.95",
  "en-US,en;q=0.8",
] as const;

const CHROMIUM_MAJORS = [144, 145, 146] as const;
/** Chrome 145 on Windows is left out: some Cloudflare rules refuse exactly that
 * identity. On December 25, 2026, R. Stroud's, Ace St. Paul and Northwest
 * answered it with HTTP 403 in 12 of 15 tries and Chrome 146 with HTTP 200 in
 * 15 of 15, through the same proxy. */
const WINDOWS_CHROME_MAJORS = [144, 146] as const;
const FIREFOX_MAJORS = [144, 145, 146] as const;
const SAFARI_VERSIONS = ["18.4", "18.5", "26.0"] as const;

type ProfileTemplate = {
  readonly weight: number;
  readonly build: (
    pickIndex: (length: number) => number,
    acceptLanguage: string,
  ) => BrowserProfile;
};

function chromeSecChUa(major: number): string {
  switch (major % 3) {
    case 0:
      return `"Not(A:Brand";v="99", "Google Chrome";v="${major}", "Chromium";v="${major}"`;
    case 1:
      return `"Chromium";v="${major}", "Google Chrome";v="${major}", "Not?A_Brand";v="8"`;
    default:
      return `"Google Chrome";v="${major}", "Not-A.Brand";v="24", "Chromium";v="${major}"`;
  }
}

function edgeSecChUa(major: number): string {
  switch (major % 2) {
    case 0:
      return `"Microsoft Edge";v="${major}", "Chromium";v="${major}", "Not(A:Brand";v="24"`;
    default:
      return `"Not?A_Brand";v="8", "Chromium";v="${major}", "Microsoft Edge";v="${major}"`;
  }
}

function pickFrom<T>(
  items: readonly [T, ...T[]],
  pickIndex: (length: number) => number,
): T {
  const index = pickIndex(items.length);
  return items[index] ?? items[0];
}

// Late-2026 desktop browser + OS market weights (sum = 100).
// Explicitly excludes stale 2025 majors (Chrome 134-140) and all 3 legacy
// VinPlus-blocked strings (Chrome/120.0.0.0, Chrome/142.0.0.0, Firefox/157.0).
const PROFILE_TEMPLATES: readonly [ProfileTemplate, ...ProfileTemplate[]] = [
  {
    weight: 38,
    build: (pickIndex, acceptLanguage) => {
      const major = pickFrom(WINDOWS_CHROME_MAJORS, pickIndex);
      return {
        family: "chrome",
        platform: "Windows",
        major,
        userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
        acceptLanguage,
        secChUa: chromeSecChUa(major),
        secChUaMobile: "?0",
        secChUaPlatform: '"Windows"',
      };
    },
  },
  {
    weight: 18,
    build: (pickIndex, acceptLanguage) => {
      const major = pickFrom(CHROMIUM_MAJORS, pickIndex);
      return {
        family: "chrome",
        platform: "macOS",
        major,
        userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
        acceptLanguage,
        secChUa: chromeSecChUa(major),
        secChUaMobile: "?0",
        secChUaPlatform: '"macOS"',
      };
    },
  },
  {
    weight: 14,
    build: (pickIndex, acceptLanguage) => {
      const version = pickFrom(SAFARI_VERSIONS, pickIndex);
      return {
        family: "safari",
        platform: "macOS",
        version,
        userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${version} Safari/605.1.15`,
        acceptLanguage,
      };
    },
  },
  {
    weight: 12,
    build: (pickIndex, acceptLanguage) => {
      const major = pickFrom(CHROMIUM_MAJORS, pickIndex);
      return {
        family: "edge",
        platform: "Windows",
        major,
        userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36 Edg/${major}.0.0.0`,
        acceptLanguage,
        secChUa: edgeSecChUa(major),
        secChUaMobile: "?0",
        secChUaPlatform: '"Windows"',
      };
    },
  },
  {
    weight: 9,
    build: (pickIndex, acceptLanguage) => {
      const major = pickFrom(FIREFOX_MAJORS, pickIndex);
      return {
        family: "firefox",
        platform: "Windows",
        version: `${major}.0`,
        userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:${major}.0) Gecko/20100101 Firefox/${major}.0`,
        acceptLanguage,
      };
    },
  },
  {
    weight: 5,
    build: (pickIndex, acceptLanguage) => {
      const major = pickFrom(FIREFOX_MAJORS, pickIndex);
      return {
        family: "firefox",
        platform: "macOS",
        version: `${major}.0`,
        userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:${major}.0) Gecko/20100101 Firefox/${major}.0`,
        acceptLanguage,
      };
    },
  },
  {
    weight: 4,
    build: (pickIndex, acceptLanguage) => {
      const major = pickFrom(CHROMIUM_MAJORS, pickIndex);
      return {
        family: "chrome",
        platform: "Linux",
        major,
        userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
        acceptLanguage,
        secChUa: chromeSecChUa(major),
        secChUaMobile: "?0",
        secChUaPlatform: '"Linux"',
      };
    },
  },
];

const TOTAL_WEIGHT = PROFILE_TEMPLATES.reduce(
  (sum, entry) => sum + entry.weight,
  0,
);

const SESSION_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

function clampUnit(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 1) return 1 - Number.EPSILON;
  return value;
}

function generate(random: () => number = Math.random): BrowserProfile {
  const target = clampUnit(random()) * TOTAL_WEIGHT;
  let cumulative = 0;
  let chosen: ProfileTemplate = PROFILE_TEMPLATES[0];
  for (const template of PROFILE_TEMPLATES) {
    cumulative += template.weight;
    if (target < cumulative) {
      chosen = template;
      break;
    }
  }
  const pickIndex = (length: number) =>
    Math.min(length - 1, Math.floor(clampUnit(random()) * length));
  const acceptLanguage = pickFrom(ACCEPT_LANGUAGES, pickIndex);
  return chosen.build(pickIndex, acceptLanguage);
}

function generateSessionId(random?: () => number): string {
  if (!random) {
    const bytes = randomBytes(8);
    let out = "";
    for (const byte of bytes) {
      out += SESSION_ALPHABET[byte % SESSION_ALPHABET.length] ?? "a";
    }
    return out;
  }
  let out = "";
  for (let i = 0; i < 8; i += 1) {
    const index = Math.floor(clampUnit(random()) * SESSION_ALPHABET.length);
    out += SESSION_ALPHABET[index] ?? "a";
  }
  return out;
}

function createSession(random?: () => number): CrawlSessionState {
  return {
    profile: generate(random),
    sessionId: generateSessionId(random),
  };
}

function clientHintHeaders(profile: BrowserProfile): Record<string, string> {
  if (profile.family === "chrome" || profile.family === "edge") {
    return {
      "Sec-CH-UA": profile.secChUa,
      "Sec-CH-UA-Mobile": profile.secChUaMobile,
      "Sec-CH-UA-Platform": profile.secChUaPlatform,
    };
  }
  return {};
}

function documentHeaders(
  profile: BrowserProfile,
  options: DocumentHeaderOptions = {},
): Record<string, string> {
  const accept =
    profile.family === "chrome" || profile.family === "edge"
      ? "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8"
      : "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
  const fetchSite =
    options.fetchSite ?? (options.referer ? "same-origin" : "none");
  return {
    "User-Agent": profile.userAgent,
    Accept: accept,
    "Accept-Language": profile.acceptLanguage,
    ...clientHintHeaders(profile),
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": fetchSite,
    ...(options.referer ? { Referer: options.referer } : {}),
    ...(options.cookie ? { Cookie: options.cookie } : {}),
  };
}

function apiHeaders(
  profile: BrowserProfile,
  options: ApiHeaderOptions = {},
): Record<string, string> {
  return {
    "User-Agent": profile.userAgent,
    Accept: options.accept ?? "application/json, text/plain, */*",
    "Accept-Language": profile.acceptLanguage,
    ...clientHintHeaders(profile),
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": options.fetchSite ?? "cross-site",
    ...(options.origin ? { Origin: options.origin } : {}),
    ...(options.referer ? { Referer: options.referer } : {}),
  };
}

const VALID_UA_PATTERNS: readonly RegExp[] = [
  /^Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/14[4-6]\.0\.0\.0 Safari\/537\.36(?: Edg\/14[4-6]\.0\.0\.0)?$/,
  /^Mozilla\/5\.0 \(Macintosh; Intel Mac OS X 10_15_7\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/14[4-6]\.0\.0\.0 Safari\/537\.36$/,
  /^Mozilla\/5\.0 \(X11; Linux x86_64\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/14[4-6]\.0\.0\.0 Safari\/537\.36$/,
  /^Mozilla\/5\.0 \(Macintosh; Intel Mac OS X 10_15_7\) AppleWebKit\/605\.1\.15 \(KHTML, like Gecko\) Version\/(?:18\.4|18\.5|26\.0) Safari\/605\.1\.15$/,
  /^Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64; rv:14[4-6]\.0\) Gecko\/20100101 Firefox\/14[4-6]\.0$/,
  /^Mozilla\/5\.0 \(Macintosh; Intel Mac OS X 10\.15; rv:14[4-6]\.0\) Gecko\/20100101 Firefox\/14[4-6]\.0$/,
];

function isValidUserAgent(value: string | null | undefined): boolean {
  return (
    value !== null &&
    value !== undefined &&
    VALID_UA_PATTERNS.some((pattern) => pattern.test(value))
  );
}

const sessionStore = new AsyncLocalStorage<CrawlSessionState>();
let fallbackSession: CrawlSessionState | undefined;

function currentSession(): CrawlSessionState {
  const active = sessionStore.getStore();
  if (active) return active;
  fallbackSession ??= createSession();
  return fallbackSession;
}

function current(): BrowserProfile {
  return currentSession().profile;
}

function currentSessionId(): string | undefined {
  return sessionStore.getStore()?.sessionId;
}

function withSession<T>(
  run: () => T,
  session: CrawlSessionState = createSession(),
): T {
  return sessionStore.run(session, run);
}

export const BrowserProfiles = {
  generate,
  generateSessionId,
  createSession,
  documentHeaders,
  apiHeaders,
  isValidUserAgent,
  withSession,
  currentSession,
  current,
  currentSessionId,
} as const;
