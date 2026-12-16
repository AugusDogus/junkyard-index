import { Link, useRouter } from "@tanstack/react-router";
import { createIsomorphicFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";
import { Option, Schema } from "effect";
import { useCallback, useEffect, useState, type ReactNode } from "react";

const SettingsState = Schema.Struct({
  user: Schema.Struct({
    id: Schema.NonEmptyString,
    name: Schema.String,
    email: Schema.NonEmptyString,
    image: Schema.NullOr(Schema.String),
  }),
  billing: Schema.Literals([
    "none",
    "active-lite",
    "active-full",
    "needs_attention",
    "unavailable",
  ]),
  discord: Schema.Struct({
    linked: Schema.Boolean,
    discordId: Schema.NullOr(Schema.String),
    appInstalled: Schema.Boolean,
    appInstallUrl: Schema.NullOr(Schema.String),
  }),
  location: Schema.Struct({
    mode: Schema.Literals(["auto", "zip"]),
    zipCode: Schema.NullOr(Schema.String),
    lat: Schema.NullOr(Schema.Number),
    lng: Schema.NullOr(Schema.Number),
  }),
});

type SettingsState = typeof SettingsState.Type;

const ActionResponse = Schema.Struct({
  state: Schema.optionalKey(SettingsState),
  deleted: Schema.optionalKey(Schema.Boolean),
  error: Schema.optionalKey(Schema.String),
});

const PortalResponse = Schema.Struct({ url: Schema.NonEmptyString });
const ErrorPayload = Schema.Struct({ error: Schema.String });

const decodeSettings = Schema.decodeUnknownOption(SettingsState);
const decodeAction = Schema.decodeUnknownOption(ActionResponse);
const decodePortal = Schema.decodeUnknownOption(PortalResponse);
const decodeError = Schema.decodeUnknownOption(ErrorPayload);

const LOCATION_STORAGE_KEY = "junkyard-index:location-preference";

function syncLocationStorage(location: SettingsState["location"]) {
  try {
    if (
      location.mode === "zip" &&
      location.zipCode &&
      location.lat !== null &&
      location.lng !== null
    ) {
      window.localStorage.setItem(
        LOCATION_STORAGE_KEY,
        JSON.stringify({
          mode: "zip",
          zipCode: location.zipCode,
          lat: location.lat,
          lng: location.lng,
        }),
      );
    } else {
      window.localStorage.setItem(LOCATION_STORAGE_KEY, JSON.stringify({ mode: "auto" }));
    }
  } catch {
    // Ignore storage errors in restricted browsing modes.
  }
}

export type SettingsLoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly state: SettingsState };

const SETTINGS_CACHE_TTL_MS = 60_000;

let cachedSettings: { readonly state: SettingsState; readonly at: number } | null = null;
let inflightSettings: Promise<SettingsLoadState> | null = null;

function setCachedSettings(state: SettingsState) {
  if (!("document" in globalThis)) return;
  cachedSettings = { state, at: Date.now() };
  syncLocationStorage(state.location);
}

function clearCachedSettings() {
  cachedSettings = null;
}

function readCachedSettings(): SettingsLoadState | null {
  if (!("document" in globalThis)) return null;

  if (!cachedSettings || Date.now() - cachedSettings.at > SETTINGS_CACHE_TTL_MS) return null;

  return { kind: "ready", state: cachedSettings.state };
}

function decodeEncodedSettingsHeader(raw: string | undefined): SettingsLoadState {
  if (!raw) return { kind: "loading" };

  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(raw));
    const decoded = decodeSettings(parsed);

    return Option.isSome(decoded) ? { kind: "ready", state: decoded.value } : { kind: "loading" };
  } catch {
    return { kind: "loading" };
  }
}

async function fetchAccountSettingsClient(force = false): Promise<SettingsLoadState> {
  if (!force) {
    const warm = readCachedSettings();

    if (warm) return warm;

    if (inflightSettings) return inflightSettings;
  }

  const run = (async (): Promise<SettingsLoadState> => {
    try {
      const response = await fetch("/api/dashboard/settings", {
        cache: "no-store",
        credentials: "same-origin",
        redirect: "error",
      });

      if (response.status === 401) {
        clearCachedSettings();

        return { kind: "unauthorized" };
      }

      if (!response.ok) {
        return { kind: "error", message: "Could not load account settings. Please try again." };
      }

      const decoded = decodeSettings(await response.json());

      if (Option.isNone(decoded)) {
        return { kind: "error", message: "Unexpected settings response." };
      }

      setCachedSettings(decoded.value);

      return { kind: "ready", state: decoded.value };
    } catch {
      return { kind: "error", message: "Could not load account settings. Please try again." };
    } finally {
      inflightSettings = null;
    }
  })();

  inflightSettings = run;

  return run;
}

export const loadAccountSettings = createIsomorphicFn()
  .server((): SettingsLoadState =>
    decodeEncodedSettingsHeader(getRequestHeader("x-jyi-settings-state")),
  )
  .client((): Promise<SettingsLoadState> => fetchAccountSettingsClient(false));

function useAccountSettings(initialLoad?: SettingsLoadState) {
  const [load, setLoad] = useState<SettingsLoadState>(() => {
    if (initialLoad && initialLoad.kind !== "loading") return initialLoad;

    return readCachedSettings() ?? { kind: "loading" };
  });

  const refresh = useCallback(async (force = true) => {
    setLoad((current) => (current.kind === "ready" ? current : { kind: "loading" }));
    const next = await fetchAccountSettingsClient(force);
    setLoad(next);
  }, []);

  useEffect(() => {
    if (initialLoad?.kind === "ready") {
      setCachedSettings(initialLoad.state);
      setLoad(initialLoad);

      return;
    }

    if (load.kind === "ready") return;

    void fetchAccountSettingsClient(false).then(setLoad);
  }, [initialLoad]);

  const mutate = useCallback(
    async (
      payload:
        | { readonly kind: "update_location"; readonly mode: "auto" }
        | { readonly kind: "update_location"; readonly mode: "zip"; readonly zipCode: string }
        | { readonly kind: "verify_discord" }
        | { readonly kind: "disconnect_discord" }
        | { readonly kind: "delete_account" },
    ): Promise<
      | { readonly ok: true; readonly deleted?: boolean }
      | { readonly ok: false; readonly error: string }
    > => {
      try {
        const response = await fetch("/api/dashboard/settings", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          redirect: "error",
        });

        const raw: unknown = await response.json().catch(() => null);

        if (response.status === 401) {
          clearCachedSettings();
          setLoad({ kind: "unauthorized" });

          return { ok: false, error: "Please sign in again." };
        }

        if (!response.ok) {
          const parsedErr = decodeError(raw);

          return {
            ok: false,
            error: Option.isSome(parsedErr)
              ? parsedErr.value.error
              : "Request failed. Please try again.",
          };
        }

        const parsed = decodeAction(raw);

        if (Option.isSome(parsed) && parsed.value.deleted === true) {
          clearCachedSettings();
        } else if (Option.isSome(parsed) && parsed.value.state) {
          setCachedSettings(parsed.value.state);
          setLoad({ kind: "ready", state: parsed.value.state });
        }

        return { ok: true, deleted: Option.isSome(parsed) && parsed.value.deleted === true };
      } catch {
        return { ok: false, error: "Network error. Please try again." };
      }
    },
    [],
  );

  return { load, refresh, mutate };
}

const navItems = [
  { href: "/settings/searches", label: "Searches" },
  { href: "/settings/notifications", label: "Notifications" },
  { href: "/settings/billing", label: "Plan & billing" },
  { href: "/settings/account", label: "Account" },
] as const;

export function SettingsShell({
  active,
  title,
  description,
  children,
}: {
  readonly active:
    | "/settings/searches"
    | "/settings/notifications"
    | "/settings/billing"
    | "/settings/account";
  readonly title: string;
  readonly description: string;
  readonly children: ReactNode;
}) {
  return (
    <main className="shell py-10 sm:py-14">
      <div className="mb-6">
        <Link
          to="/search"
          preload="intent"
          className="text-ink-2 hover:text-ink inline-flex items-center gap-1.5 text-sm font-medium underline underline-offset-4"
        >
          ← Back to search
        </Link>
      </div>
      <div className="grid gap-8 lg:grid-cols-[220px_minmax(0,1fr)] lg:gap-12">
        <nav
          aria-label="Settings"
          className="flex gap-2 overflow-x-auto border-b border-rule pb-3 lg:flex-col lg:border-r lg:border-b-0 lg:pr-6 lg:pb-0"
        >
          {navItems.map((item) => {
            const current = item.href === active;

            return (
              <Link
                key={item.href}
                to={item.href}
                preload="intent"
                aria-current={current ? "page" : undefined}
                className={
                  "board-step px-3 py-2 text-sm font-medium whitespace-nowrap lg:whitespace-normal border " +
                  (current
                    ? "border-ink bg-paper-2 text-ink"
                    : "border-transparent text-ink-2 hover:border-rule-strong hover:text-ink")
                }
              >
                {item.label}
              </Link>
            );
          })}
        </nav>
        <div className="min-w-0 max-w-2xl">
          <h1 className="text-title font-medium tracking-tight">{title}</h1>
          <p className="text-ink-2 mt-2 text-sm">{description}</p>
          <div className="mt-8 space-y-6">{children}</div>
        </div>
      </div>
    </main>
  );
}

const cardClass = "border-rule-strong bg-paper border p-6";

const primaryBtnClass =
  "board-step bg-ink text-paper hover:opacity-90 inline-flex h-10 items-center justify-center px-4 text-sm font-medium disabled:opacity-50";

const secondaryBtnClass =
  "board-step border-rule-strong text-ink hover:border-ink inline-flex h-10 items-center justify-center border px-4 text-sm font-medium disabled:opacity-50";

export function LocationSettingsCard({
  initialLoad,
}: {
  readonly initialLoad?: SettingsLoadState;
}) {
  const { load, mutate } = useAccountSettings(initialLoad);

  const [mode, setMode] = useState<"auto" | "zip">(() =>
    load.kind === "ready" ? load.state.location.mode : "auto",
  );

  const [zip, setZip] = useState(() =>
    load.kind === "ready" ? (load.state.location.zipCode ?? "") : "",
  );

  const [saving, setSaving] = useState(false);

  const [notice, setNotice] = useState<{
    readonly kind: "ok" | "err";
    readonly text: string;
  } | null>(null);

  useEffect(() => {
    if (load.kind === "ready") {
      setMode(load.state.location.mode);
      setZip(load.state.location.zipCode ?? "");
    }
  }, [load]);

  if (load.kind !== "ready") return null;

  async function saveLocation(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setNotice(null);

    const result =
      mode === "auto"
        ? await mutate({ kind: "update_location", mode: "auto" })
        : await mutate({ kind: "update_location", mode: "zip", zipCode: zip.trim() });

    setSaving(false);

    if (result.ok) {
      setNotice({
        kind: "ok",
        text:
          mode === "auto"
            ? "Saved automatic location preference."
            : `Saved ZIP ${zip.trim()} for search and map.`,
      });
    } else {
      setNotice({ kind: "err", text: result.error });
    }
  }

  return (
    <section className={cardClass}>
      <h2 className="text-base font-medium">Search location</h2>
      <p className="text-ink-2 mt-1 text-sm">
        Choose the default origin used for distance sorting, radius filters, and the yard map.
      </p>
      <form onSubmit={(event) => void saveLocation(event)} className="mt-4 space-y-4">
        <div className="space-y-2">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              name="location-mode"
              checked={mode === "auto"}
              onChange={() => setMode("auto")}
            />
            <span>Automatic (use IP / browser location)</span>
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              name="location-mode"
              checked={mode === "zip"}
              onChange={() => setMode("zip")}
            />
            <span>Fixed US ZIP code</span>
          </label>
        </div>
        {mode === "zip" && (
          <div>
            <label htmlFor="settings-zip" className="block text-sm font-medium">
              5-digit ZIP code
            </label>
            <input
              id="settings-zip"
              type="text"
              inputMode="numeric"
              maxLength={5}
              value={zip}
              onChange={(event) => setZip(event.target.value.replace(/\D/gu, "").slice(0, 5))}
              placeholder="78701"
              className="border-rule-strong bg-paper text-ink mt-1.5 h-10 w-36 border px-3 text-sm"
            />
          </div>
        )}
        <button type="submit" disabled={saving} className={primaryBtnClass}>
          {saving ? "Saving..." : "Save location"}
        </button>
        {notice && (
          <p
            role={notice.kind === "err" ? "alert" : "status"}
            className={notice.kind === "err" ? "text-signal text-sm" : "text-ink-2 text-sm"}
          >
            {notice.text}
          </p>
        )}
      </form>
    </section>
  );
}

export function NotificationsSettingsPage({
  initialLoad,
}: {
  readonly initialLoad?: SettingsLoadState;
}) {
  const { load, refresh, mutate } = useAccountSettings(initialLoad);
  const [busy, setBusy] = useState(false);

  const [notice, setNotice] = useState<{
    readonly kind: "ok" | "err";
    readonly text: string;
  } | null>(null);

  async function linkDiscord() {
    setBusy(true);
    setNotice(null);

    try {
      const response = await fetch("/api/auth/sign-in/social", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: "discord",
          callbackURL: "/settings/notifications",
        }),
      });

      const data: unknown = await response.json().catch(() => null);
      const parsed = decodePortal(data);

      if (response.ok && Option.isSome(parsed)) {
        window.location.assign(parsed.value.url);

        return;
      }

      setNotice({
        kind: "err",
        text: "Could not start Discord account linking. Please try again.",
      });
    } catch {
      setNotice({
        kind: "err",
        text: "Could not start Discord account linking. Please try again.",
      });
    } finally {
      setBusy(false);
    }
  }

  async function verifyDiscord() {
    setBusy(true);
    setNotice(null);
    const result = await mutate({ kind: "verify_discord" });
    setBusy(false);

    if (result.ok) {
      setNotice({
        kind: "ok",
        text: "Test DM sent! Discord alerts are now ready to enable on your saved searches.",
      });
    } else {
      setNotice({ kind: "err", text: result.error });
    }
  }

  async function disconnectDiscord() {
    setBusy(true);
    setNotice(null);
    const result = await mutate({ kind: "disconnect_discord" });
    setBusy(false);

    if (result.ok) {
      setNotice({
        kind: "ok",
        text: "Discord alerts disconnected and turned off on all saved searches.",
      });
    } else {
      setNotice({ kind: "err", text: result.error });
    }
  }

  return (
    <SettingsShell
      active="/settings/notifications"
      title="Notifications"
      description="Connect Discord to receive direct message alerts when matching vehicles arrive."
    >
      {load.kind === "loading" && (
        <p role="status" className="text-ink-2 text-sm">
          Loading notification settings…
        </p>
      )}
      {load.kind === "unauthorized" && (
        <a href="/auth/sign-in?returnTo=%2Fsettings%2Fnotifications" className={primaryBtnClass}>
          Sign in
        </a>
      )}
      {load.kind === "error" && (
        <div className={cardClass}>
          <p role="alert" className="text-signal text-sm">
            {load.message}
          </p>
          <button
            type="button"
            onClick={() => void refresh()}
            className={secondaryBtnClass + " mt-4"}
          >
            Retry
          </button>
        </div>
      )}
      {load.kind === "ready" && (
        <section className={cardClass}>
          <h2 className="text-base font-medium">Discord direct messages</h2>
          <p className="text-ink-2 mt-1 text-sm">
            {load.state.discord.appInstalled
              ? "Discord alerts are verified and ready. Turn Discord alerts on or off per saved search."
              : "Full plan subscribers can receive new-vehicle alerts via Discord DM."}
          </p>

          <div className="mt-5 space-y-4">
            {!load.state.discord.linked ? (
              <div>
                <p className="text-ink-2 mb-3 text-sm">
                  Step 1: Link your Discord account to Junkyard Index.
                </p>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void linkDiscord()}
                  className={primaryBtnClass}
                >
                  {busy ? "Redirecting..." : "Connect Discord account"}
                </button>
              </div>
            ) : !load.state.discord.appInstalled ? (
              <div className="space-y-4">
                <p className="text-ink text-sm">
                  Discord account linked. Install the Junkyard Index Discord app, then click Verify
                  to receive a test DM.
                </p>
                <div className="flex flex-wrap gap-3">
                  {load.state.discord.appInstallUrl && (
                    <a
                      href={load.state.discord.appInstallUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={secondaryBtnClass}
                    >
                      Install Discord app
                    </a>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void verifyDiscord()}
                    className={primaryBtnClass}
                  >
                    {busy ? "Sending test DM..." : "Send test DM & verify"}
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-3">
                <Link to="/settings/searches" preload="intent" className={primaryBtnClass}>
                  Manage saved search alerts
                </Link>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void verifyDiscord()}
                  className={secondaryBtnClass}
                >
                  {busy ? "Sending..." : "Send test DM"}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void disconnectDiscord()}
                  className={secondaryBtnClass}
                >
                  Disconnect Discord
                </button>
              </div>
            )}

            {notice && (
              <p
                role={notice.kind === "err" ? "alert" : "status"}
                className={notice.kind === "err" ? "text-signal text-sm" : "text-ink-2 text-sm"}
              >
                {notice.text}
              </p>
            )}
          </div>
        </section>
      )}
    </SettingsShell>
  );
}

const planCopy = {
  none: {
    name: "Free",
    detail:
      "Unlimited searches with the first 24 results per search. Upgrade for full results, power filters, saved searches, and alerts.",
  },
  "active-lite": {
    name: "Lite",
    detail: "Full search results, all power filters, and unlimited saved searches.",
  },
  "active-full": {
    name: "Full",
    detail:
      "Full search results, all power filters, unlimited saved searches, and email + Discord alerts.",
  },
  needs_attention: {
    name: "Needs attention",
    detail:
      "Your subscription has a payment issue. Open the billing portal to update your payment method.",
  },
  unavailable: {
    name: "Unavailable",
    detail: "We could not reach billing right now. Please try again in a moment.",
  },
} as const;

export function BillingSettingsPage({ initialLoad }: { readonly initialLoad?: SettingsLoadState }) {
  const { load, refresh } = useAccountSettings(initialLoad);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function openPortal() {
    setBusy(true);
    setError(null);

    try {
      const response = await fetch("/api/dashboard/billing-portal", {
        method: "POST",
        credentials: "same-origin",
        redirect: "error",
      });

      if (response.status === 401) {
        window.location.assign("/auth/sign-in?returnTo=%2Fsettings%2Fbilling");

        return;
      }

      if (!response.ok) {
        setError("Could not open the billing portal right now. Please try again.");

        return;
      }

      const parsed = decodePortal(await response.json());

      if (Option.isSome(parsed)) window.location.assign(parsed.value.url);
      else setError("Could not open the billing portal right now.");
    } catch {
      setError("Could not open the billing portal right now.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsShell
      active="/settings/billing"
      title="Plan & billing"
      description="View your current plan, upgrade, or manage payment methods and invoices."
    >
      {load.kind === "loading" && (
        <p role="status" className="text-ink-2 text-sm">
          Loading billing status…
        </p>
      )}
      {load.kind === "unauthorized" && (
        <a href="/auth/sign-in?returnTo=%2Fsettings%2Fbilling" className={primaryBtnClass}>
          Sign in
        </a>
      )}
      {load.kind === "error" && (
        <div className={cardClass}>
          <p role="alert" className="text-signal text-sm">
            {load.message}
          </p>
          <button
            type="button"
            onClick={() => void refresh()}
            className={secondaryBtnClass + " mt-4"}
          >
            Retry
          </button>
        </div>
      )}
      {load.kind === "ready" && (
        <section className={cardClass}>
          <p className="text-ink-2 text-xs font-medium tracking-wider uppercase">Current plan</p>
          <h2 className="mt-1 text-xl font-medium">{planCopy[load.state.billing].name}</h2>
          <p className="text-ink-2 mt-2 text-sm">{planCopy[load.state.billing].detail}</p>
          <div className="mt-5 flex flex-wrap gap-3">
            {load.state.billing === "none" && (
              <a href="/pricing" className={primaryBtnClass}>
                Compare plans
              </a>
            )}
            {load.state.billing === "unavailable" && (
              <button type="button" onClick={() => void refresh()} className={secondaryBtnClass}>
                Retry billing check
              </button>
            )}
            {load.state.billing !== "none" && load.state.billing !== "unavailable" && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void openPortal()}
                  className={primaryBtnClass}
                >
                  {busy ? "Opening portal..." : "Open billing portal"}
                </button>
                <a href="/pricing" className={secondaryBtnClass}>
                  Compare plans
                </a>
              </>
            )}
          </div>
          {error && (
            <p role="alert" className="text-signal mt-3 text-sm">
              {error}
            </p>
          )}
        </section>
      )}
    </SettingsShell>
  );
}

export function AccountSettingsPage({ initialLoad }: { readonly initialLoad?: SettingsLoadState }) {
  const router = useRouter();
  const { load, refresh, mutate } = useAccountSettings(initialLoad);
  const [confirmText, setConfirmText] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleDelete(event: React.FormEvent) {
    event.preventDefault();

    if (confirmText.trim().toUpperCase() !== "DELETE") return;
    setDeleting(true);
    setError(null);

    const result = await mutate({ kind: "delete_account" });
    setDeleting(false);

    if (result.ok) {
      window.location.assign("/");
    } else {
      setError(result.error);
    }
  }

  return (
    <SettingsShell
      active="/settings/account"
      title="Account"
      description="Review your account details or permanently delete your account."
    >
      {load.kind === "loading" && (
        <p role="status" className="text-ink-2 text-sm">
          Loading account details…
        </p>
      )}
      {load.kind === "unauthorized" && (
        <a href="/auth/sign-in?returnTo=%2Fsettings%2Faccount" className={primaryBtnClass}>
          Sign in
        </a>
      )}
      {load.kind === "error" && (
        <div className={cardClass}>
          <p role="alert" className="text-signal text-sm">
            {load.message}
          </p>
          <button
            type="button"
            onClick={() => void refresh()}
            className={secondaryBtnClass + " mt-4"}
          >
            Retry
          </button>
        </div>
      )}
      {load.kind === "ready" && (
        <>
          <section className={cardClass}>
            <h2 className="text-base font-medium">Account details</h2>
            <dl className="mt-4 space-y-3 text-sm">
              <div>
                <dt className="text-ink-2 text-xs uppercase">Name</dt>
                <dd className="text-ink mt-0.5 font-medium">{load.state.user.name || "—"}</dd>
              </div>
              <div>
                <dt className="text-ink-2 text-xs uppercase">Email</dt>
                <dd className="text-ink mt-0.5 font-medium">{load.state.user.email}</dd>
              </div>
            </dl>
            <div className="mt-5">
              <button
                type="button"
                onClick={() => void router.navigate({ href: "/auth/forgot-password" })}
                className={secondaryBtnClass}
              >
                Reset password
              </button>
            </div>
          </section>

          <section className="border-signal/60 bg-paper border p-6">
            <h2 className="text-signal text-base font-medium">Delete account</h2>
            <p className="text-ink-2 mt-1 text-sm">
              Permanently deletes your Junkyard Index account, saved searches, alert preferences,
              and cancels any active subscription. This cannot be undone.
            </p>
            <form onSubmit={(event) => void handleDelete(event)} className="mt-4 space-y-3">
              <label htmlFor="delete-confirm" className="block text-sm font-medium">
                Type <strong>DELETE</strong> to confirm
              </label>
              <input
                id="delete-confirm"
                type="text"
                value={confirmText}
                onChange={(event) => setConfirmText(event.target.value)}
                placeholder="DELETE"
                className="border-rule-strong bg-paper text-ink h-10 w-48 border px-3 text-sm"
              />
              <div>
                <button
                  type="submit"
                  disabled={deleting || confirmText.trim().toUpperCase() !== "DELETE"}
                  className="board-step bg-signal text-paper inline-flex h-10 items-center justify-center px-4 text-sm font-medium disabled:opacity-40"
                >
                  {deleting ? "Deleting account..." : "Delete account permanently"}
                </button>
              </div>
              {error && (
                <p role="alert" className="text-signal text-sm">
                  {error}
                </p>
              )}
            </form>
          </section>
        </>
      )}
    </SettingsShell>
  );
}
