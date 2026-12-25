import { Option, Schema } from "effect";

const SITE = "https://junkyardindex.com";
const MAX_RETURN_LENGTH = 512;
const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const KEYS = {
  pendingReturn: "jyi:draft:pending-return",
  savedSearch: "jyi:draft:saved-search",
  bounty: "jyi:draft:bounty",
  pullerProfile: "jyi:draft:puller-profile",
} as const;

const PendingAction = Schema.Literals([
  "save_search",
  "enable_alerts",
  "post_bounty",
  "become_puller",
]);

export type PendingAction = typeof PendingAction.Type;

const PendingReturnData = Schema.Struct({
  path: Schema.NonEmptyString,
  action: Schema.optionalKey(PendingAction),
});

export type PendingReturnDraft = typeof PendingReturnData.Type;

const SavedSearchDraftData = Schema.Struct({
  name: Schema.String,
  alerts: Schema.optionalKey(Schema.Boolean),
  email: Schema.optionalKey(Schema.Boolean),
  discord: Schema.optionalKey(Schema.Boolean),
});

export type SavedSearchDraft = typeof SavedSearchDraftData.Type;

const DeliveryPreference = Schema.Literals(["ship_to_me", "local_pickup", "either"]);

export const BountyDraftData = Schema.Struct({
  partName: Schema.String,
  partNumber: Schema.String,
  yearMin: Schema.String,
  yearMax: Schema.String,
  make: Schema.String,
  model: Schema.String,
  trim: Schema.String,
  referenceVin: Schema.String,
  preferredYard: Schema.String,
  destinationZip: Schema.String,
  deliveryPreference: DeliveryPreference,
  bountyDollars: Schema.String,
  shippingDollars: Schema.String,
  notes: Schema.String,
});

export type BountyDraft = typeof BountyDraftData.Type;

export const PullerProfileDraftData = Schema.Struct({
  displayName: Schema.String,
  homeZip: Schema.String,
  metroArea: Schema.String,
  frequentYards: Schema.String,
  specialties: Schema.String,
  canShip: Schema.Boolean,
  emailAlertsEnabled: Schema.Boolean,
});

export type PullerProfileDraft = typeof PullerProfileDraftData.Type;

function envelopeSchema<S extends Schema.Top>(data: S) {
  return Schema.fromJsonString(
    Schema.Struct({
      savedAt: Schema.Finite,
      data,
    }),
  );
}

const decodePendingReturn = Schema.decodeUnknownOption(envelopeSchema(PendingReturnData));
const decodeSavedSearch = Schema.decodeUnknownOption(envelopeSchema(SavedSearchDraftData));
const decodeBounty = Schema.decodeUnknownOption(envelopeSchema(BountyDraftData));
const decodePullerProfile = Schema.decodeUnknownOption(envelopeSchema(PullerProfileDraftData));

function storage(): Storage | null {
  if (!("localStorage" in globalThis)) return null;

  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

function parseUrl(value: string, base?: string): URL | null {
  try {
    return new URL(value, base);
  } catch {
    return null;
  }
}

function isAllowedReturnPathname(pathname: string): boolean {
  return (
    pathname === "/search" ||
    pathname === "/bounties" ||
    pathname === "/settings/searches" ||
    pathname.startsWith("/junkyards/") ||
    pathname.startsWith("/cars/") ||
    /^\/saved-searches\/[A-Za-z0-9_-]+\/edit$/u.test(pathname)
  );
}

function safeReturnPath(raw: string | null | undefined): string | null {
  if (!raw) return null;

  const trimmed = raw.trim();

  if (!trimmed || trimmed.length > MAX_RETURN_LENGTH) return null;

  let path: string;

  try {
    path = /^%2f/iu.test(trimmed) ? decodeURIComponent(trimmed) : trimmed;
  } catch {
    return null;
  }

  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.length > MAX_RETURN_LENGTH ||
    /[\\\s\p{Cc}]/u.test(path)
  ) {
    return null;
  }

  const parsed = parseUrl(path, SITE);

  if (!parsed || parsed.origin !== SITE || parsed.pathname.startsWith("//")) return null;

  if (!isAllowedReturnPathname(parsed.pathname)) return null;

  return parsed.pathname + parsed.search;
}

function writeEnvelope<T>(key: string, data: T, now: number = Date.now()): boolean {
  const store = storage();

  if (!store) return false;

  try {
    store.setItem(key, JSON.stringify({ savedAt: now, data }));

    return true;
  } catch {
    return false;
  }
}

function removeKey(key: string): void {
  const store = storage();

  if (!store) return;

  try {
    store.removeItem(key);
  } catch {
    // Ignore storage removal errors.
  }
}

function readEnvelope<T>(
  key: string,
  decode: (raw: string) => Option.Option<{ readonly savedAt: number; readonly data: T }>,
  now: number = Date.now(),
): T | null {
  const store = storage();

  if (!store) return null;

  let raw: string | null;

  try {
    raw = store.getItem(key);
  } catch {
    return null;
  }

  if (!raw) return null;

  const decoded = decode(raw);

  if (Option.isNone(decoded)) {
    removeKey(key);

    return null;
  }

  const age = now - decoded.value.savedAt;

  if (!Number.isFinite(age) || age < 0 || age > DRAFT_TTL_MS) {
    removeKey(key);

    return null;
  }

  return decoded.value.data;
}

function savePendingReturn(draft: PendingReturnDraft, now: number = Date.now()): boolean {
  const safePath = safeReturnPath(draft.path);

  if (!safePath) return false;

  return writeEnvelope(
    KEYS.pendingReturn,
    {
      path: safePath,
      ...(draft.action ? { action: draft.action } : undefined),
    },
    now,
  );
}

function readPendingReturn(now: number = Date.now()): PendingReturnDraft | null {
  const stored = readEnvelope(KEYS.pendingReturn, decodePendingReturn, now);

  if (!stored) return null;

  const safePath = safeReturnPath(stored.path);

  if (!safePath) {
    removeKey(KEYS.pendingReturn);

    return null;
  }

  return {
    path: safePath,
    ...(stored.action ? { action: stored.action } : undefined),
  };
}

function clearPendingReturn(): void {
  removeKey(KEYS.pendingReturn);
}

function saveSavedSearch(draft: SavedSearchDraft, now: number = Date.now()): boolean {
  return writeEnvelope(KEYS.savedSearch, draft, now);
}

function readSavedSearch(now: number = Date.now()): SavedSearchDraft | null {
  return readEnvelope(KEYS.savedSearch, decodeSavedSearch, now);
}

function clearSavedSearch(): void {
  removeKey(KEYS.savedSearch);
}

function saveBounty(draft: BountyDraft, now: number = Date.now()): boolean {
  return writeEnvelope(KEYS.bounty, draft, now);
}

function readBounty(now: number = Date.now()): BountyDraft | null {
  return readEnvelope(KEYS.bounty, decodeBounty, now);
}

function clearBounty(): void {
  removeKey(KEYS.bounty);
}

function savePullerProfile(draft: PullerProfileDraft, now: number = Date.now()): boolean {
  return writeEnvelope(KEYS.pullerProfile, draft, now);
}

function readPullerProfile(now: number = Date.now()): PullerProfileDraft | null {
  return readEnvelope(KEYS.pullerProfile, decodePullerProfile, now);
}

function clearPullerProfile(): void {
  removeKey(KEYS.pullerProfile);
}

function clearAll(): void {
  removeKey(KEYS.pendingReturn);
  removeKey(KEYS.savedSearch);
  removeKey(KEYS.bounty);
  removeKey(KEYS.pullerProfile);
}

function mergeReturnToIntoHref(href: string, rawReturnTo: string | null | undefined): string {
  const safe = safeReturnPath(rawReturnTo);

  if (!safe) return href;

  const parsed = parseUrl(href, SITE);

  if (!parsed || parsed.origin !== SITE) return href;

  if (parsed.pathname === "/subscribe") {
    if (!parsed.searchParams.has("returnTo")) parsed.searchParams.set("returnTo", safe);

    return parsed.pathname + parsed.search;
  }

  if (parsed.pathname === "/auth/sign-up" || parsed.pathname === "/auth/sign-in") {
    const existing = parsed.searchParams.get("returnTo");

    if (!existing) {
      parsed.searchParams.set("returnTo", safe);

      return parsed.pathname + parsed.search;
    }

    const nested = parseUrl(existing, SITE);

    if (nested && nested.origin === SITE && nested.pathname === "/subscribe") {
      if (!nested.searchParams.has("returnTo")) nested.searchParams.set("returnTo", safe);
      parsed.searchParams.set("returnTo", nested.pathname + nested.search);

      return parsed.pathname + parsed.search;
    }

    return href;
  }

  if (parsed.pathname === "/pricing") {
    if (!parsed.searchParams.has("returnTo")) parsed.searchParams.set("returnTo", safe);

    return parsed.pathname + parsed.search;
  }

  return href;
}

let captureInstalled = false;

function installNavigationCapture(): void {
  if (captureInstalled || !("document" in globalThis) || !("window" in globalThis)) return;

  captureInstalled = true;

  document.addEventListener(
    "click",
    (event) => {
      if (!(event.target instanceof Element)) return;

      const link = event.target.closest<HTMLAnchorElement>("a[href]");

      if (!link || link.origin !== window.location.origin) return;

      const targetPath = link.pathname;

      if (
        targetPath !== "/pricing" &&
        targetPath !== "/subscribe" &&
        targetPath !== "/auth/sign-up" &&
        targetPath !== "/auth/sign-in"
      ) {
        return;
      }

      const current = safeReturnPath(window.location.pathname + window.location.search);

      if (!current) return;

      const action: PendingAction =
        targetPath === "/pricing" || targetPath === "/subscribe"
          ? "enable_alerts"
          : link.search.includes("saveSearch=1")
            ? "save_search"
            : current.startsWith("/bounties")
              ? current.includes("become-puller")
                ? "become_puller"
                : "post_bounty"
              : "enable_alerts";

      savePendingReturn({ path: current, action });
    },
    true,
  );
}

export const IntentDrafts = {
  TTL_MS: DRAFT_TTL_MS,
  KEYS,
  safeReturnPath,
  mergeReturnToIntoHref,
  savePendingReturn,
  readPendingReturn,
  clearPendingReturn,
  saveSavedSearch,
  readSavedSearch,
  clearSavedSearch,
  saveBounty,
  readBounty,
  clearBounty,
  savePullerProfile,
  readPullerProfile,
  clearPullerProfile,
  clearAll,
  installNavigationCapture,
} as const;
