import { Option, Schema } from "effect";
import { IntentDrafts } from "../drafts/intent-drafts.ts";

export const ACCOUNT_HINT_COOKIE = "jyi_account_hint";

const ACCOUNT_HINT_MAX_AGE = 60 * 60 * 24 * 30;

const SessionUser = Schema.Struct({
  email: Schema.NonEmptyString,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  image: Schema.optional(Schema.NullOr(Schema.String)),
});

const SessionPayload = Schema.NullOr(
  Schema.Struct({
    user: SessionUser,
  }),
);

const AccountHintPayload = Schema.Struct({
  e: Schema.NonEmptyString,
  n: Schema.NullOr(Schema.String),
  i: Schema.NullOr(Schema.String),
});

const RefreshAvatarPayload = Schema.Struct({
  account: Schema.Struct({
    image: Schema.NullOr(Schema.String),
  }),
});

export interface SessionAccount {
  readonly name: string | null;
  readonly email: string;
  readonly image: string | null;
}

export type InitialAccountSlot =
  | { readonly state: "account"; readonly account: SessionAccount }
  | { readonly state: "pending" }
  | { readonly state: "guest" };

const decodeSession = Schema.decodeUnknownOption(SessionPayload);
const decodeHintJson = Schema.decodeUnknownOption(Schema.fromJsonString(AccountHintPayload));
const decodeRefreshedAvatar = Schema.decodeUnknownOption(RefreshAvatarPayload);

function safeHttpUrl(value: string | null | undefined): string | null {
  const trimmed = value?.trim();

  if (!trimmed) return null;

  return trimmed.startsWith("https://") || trimmed.startsWith("http://") ? trimmed : null;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function accountInitials(account: SessionAccount): string {
  const name = account.name?.trim();

  if (name) {
    const parts = name
      .split(/\s+/u)
      .map((part) => part[0] ?? "")
      .join("")
      .toUpperCase()
      .slice(0, 2);

    if (parts) return parts;
  }

  return account.email[0]?.toUpperCase() ?? "U";
}

export function encodeAccountHint(account: SessionAccount): string {
  return encodeURIComponent(
    JSON.stringify({
      e: account.email.slice(0, 254),
      n: account.name ? account.name.slice(0, 120) : null,
      i: safeHttpUrl(account.image)?.slice(0, 320) ?? null,
    }),
  );
}

export function decodeAccountHint(raw: string | null | undefined): SessionAccount | null {
  if (!raw || raw.length > 1024) return null;

  let json: string;

  try {
    json = decodeURIComponent(raw);
  } catch {
    return null;
  }

  const decoded = decodeHintJson(json);

  if (Option.isNone(decoded)) return null;

  return {
    email: decoded.value.e,
    name: decoded.value.n?.trim() || null,
    image: safeHttpUrl(decoded.value.i),
  };
}

export function parseAccountHintFromCookieHeader(
  cookieHeader: string | undefined,
): SessionAccount | null {
  if (!cookieHeader) return null;

  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");

    if (idx === -1) continue;

    if (part.slice(0, idx).trim() === ACCOUNT_HINT_COOKIE) {
      return decodeAccountHint(part.slice(idx + 1).trim());
    }
  }

  return null;
}

export function hasAccountHintCookieInHeader(cookieHeader: string | undefined): boolean {
  if (!cookieHeader) return false;

  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");

    if (idx !== -1 && part.slice(0, idx).trim() === ACCOUNT_HINT_COOKIE) return true;
  }

  return false;
}

export function clearAccountHintSetCookie(secure: boolean): string {
  return `${ACCOUNT_HINT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export function encodeHeaderSlot(slot: InitialAccountSlot): string {
  if (slot.state === "guest") return "guest";

  if (slot.state === "pending") return "pending";

  return "account:" + encodeAccountHint(slot.account);
}

export function decodeHeaderSlot(raw: string | null | undefined): InitialAccountSlot {
  if (raw === "pending") return { state: "pending" };

  if (raw?.startsWith("account:")) {
    const account = decodeAccountHint(raw.slice("account:".length));

    if (account) return { state: "account", account };

    return { state: "pending" };
  }

  return { state: "guest" };
}

export function renderEdgeAccountSlotHtml(slot: InitialAccountSlot): string | null {
  if (slot.state === "guest") return null;

  const buttonClass =
    "border-rule-strong bg-paper text-ink hover:border-ink focus-visible:outline-focus relative flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-full border text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid";

  if (slot.state === "pending") {
    return `<div class="relative flex shrink-0 items-center" data-account-menu="" data-account-ssr="pending"><button type="button" aria-label="Account menu" aria-haspopup="menu" aria-expanded="false" aria-busy="true" class="${buttonClass}"><span class="bg-paper-2 size-full rounded-full"></span></button></div>`;
  }

  const { account } = slot;
  const alt = escapeHtmlAttr(account.name ?? account.email);
  const initials = escapeHtmlAttr(accountInitials(account));

  const inner = account.image
    ? `<img src="${escapeHtmlAttr(account.image)}" alt="${alt}" referrerpolicy="no-referrer" class="size-full rounded-full object-cover" />`
    : `<span>${initials}</span>`;

  return `<div class="relative flex shrink-0 items-center" data-account-menu="" data-account-ssr="hint"><button type="button" aria-label="Account menu" aria-haspopup="menu" aria-expanded="false" class="${buttonClass}">${inner}</button></div>`;
}

export function readAccountHintCookie(): SessionAccount | null {
  if (typeof document === "undefined") return null;

  return parseAccountHintFromCookieHeader(document.cookie);
}

export function writeAccountHintCookie(account: SessionAccount): void {
  if (typeof document === "undefined") return;
  const secure = typeof location !== "undefined" && location.protocol === "https:";

  document.cookie = `${ACCOUNT_HINT_COOKIE}=${encodeAccountHint(account)}; Path=/; Max-Age=${ACCOUNT_HINT_MAX_AGE}; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export function clearAccountHintCookie(): void {
  if (typeof document === "undefined") return;
  const secure = typeof location !== "undefined" && location.protocol === "https:";
  document.cookie = clearAccountHintSetCookie(secure);
}

/** Someone signed in without leaving the page, so the header has to look again. */
export const SIGNED_IN_EVENT = "jyi:signed-in";

export const announceSignIn = () => window.dispatchEvent(new Event(SIGNED_IN_EVENT));

export async function readSessionAccount(signal?: AbortSignal): Promise<SessionAccount | null> {
  try {
    const response = await fetch("/api/auth/get-session", {
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
      ...(signal ? { signal } : undefined),
    });

    if (!response.ok) return null;

    const decoded = decodeSession(await response.json());

    if (Option.isNone(decoded) || decoded.value === null) {
      clearAccountHintCookie();

      return null;
    }

    const { user } = decoded.value;

    const account: SessionAccount = {
      name: user.name?.trim() || null,
      email: user.email,
      image: safeHttpUrl(user.image),
    };

    writeAccountHintCookie(account);

    return account;
  } catch {
    return null;
  }
}

/**
 * Back can restore a page saved while signed out. If the visitor has signed in
 * since, reload it so the page and its results match the account.
 */
export function reloadGuestPageAfterSignIn(): void {
  const guest = document.querySelector("a[data-sign-in]") !== null;

  window.addEventListener("pageshow", (event) => {
    const [navigation] = performance.getEntriesByType("navigation");

    const restored =
      event.persisted ||
      (navigation instanceof PerformanceNavigationTiming && navigation.type === "back_forward");

    if (guest && restored && readAccountHintCookie()) window.location.reload();
  });
}

export type ThemeChoice = "light" | "dark" | "system";

export function readThemeChoice(): ThemeChoice {
  try {
    const stored = window.localStorage.getItem("theme");

    if (stored === "light" || stored === "dark" || stored === "system") return stored;
  } catch {
    // Ignore storage errors.
  }

  return "system";
}

export function applyThemeChoice(choice: ThemeChoice): void {
  try {
    window.localStorage.setItem("theme", choice);
  } catch {
    // Ignore storage errors.
  }

  const dark =
    choice === "dark" ||
    (choice === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);

  // Hold off CSS transitions (especially steps(1) board-step controls) for one frame
  // so every surface and ink token flips atomically on the same paint.
  const style = document.createElement("style");
  style.textContent = "*,*::before,*::after{transition:none!important}";
  document.head.append(style);
  document.documentElement.classList.toggle("dark", dark);
  void window.getComputedStyle(document.body).color;
  window.requestAnimationFrame(() => {
    style.remove();
  });
}

export async function refreshAccountAvatar(): Promise<string | null> {
  try {
    const response = await fetch("/api/dashboard/settings", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ kind: "refresh_avatar" }),
    });

    if (!response.ok) return null;

    const decoded = decodeRefreshedAvatar(await response.json());
    const next = Option.isSome(decoded) ? safeHttpUrl(decoded.value.account.image) : null;

    if (next) {
      const existing = readAccountHintCookie();

      if (existing) writeAccountHintCookie({ ...existing, image: next });
    }

    return next;
  } catch {
    return null;
  }
}

export async function signOutAccount(
  deps: {
    readonly fetchImpl?: (input: string, init: RequestInit) => Promise<Response>;
    readonly assignLocation?: (url: string) => void;
    readonly clearLocalState?: () => void;
  } = {},
): Promise<void> {
  const clearLocalState =
    deps.clearLocalState ??
    (() => {
      clearAccountHintCookie();
      IntentDrafts.clearAll();
    });

  const fetchImpl = deps.fetchImpl ?? fetch;
  const assignLocation = deps.assignLocation ?? ((url: string) => window.location.assign(url));

  clearLocalState();

  try {
    const response = await fetchImpl("/api/auth/sign-out", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: "{}",
    });

    await response.arrayBuffer();
  } finally {
    clearLocalState();
    assignLocation("/");
  }
}
