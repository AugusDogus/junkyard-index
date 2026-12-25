import { buttonVariants } from "@junkyard-index/marketing/ui/button";
import { Link } from "@tanstack/react-router";
import { createIsomorphicFn, getGlobalStartContext } from "@tanstack/react-start";
import { Option, Schema } from "effect";
import { useCallback, useEffect, useState, type ReactNode } from "react";

const AdminSourceRow = Schema.Struct({
  source: Schema.NonEmptyString,
  todayDay: Schema.NullOr(Schema.String),
  todayPublished: Schema.Boolean,
  todayRejected: Schema.Boolean,
  todayResuming: Schema.Boolean,
  todayAttempts: Schema.Number,
  lastError: Schema.NullOr(Schema.String),
  lastCompletedAt: Schema.NullOr(Schema.Number),
  latestPublishedAt: Schema.NullOr(Schema.Number),
  liveVehicles: Schema.Number,
  liveYards: Schema.Number,
  runs14d: Schema.Number,
  published14d: Schema.Number,
  rejected14d: Schema.Number,
  ownerPaused: Schema.Boolean,
  flagPaused: Schema.Boolean,
});

const AdminAlertCheckRow = Schema.Struct({
  id: Schema.NonEmptyString,
  day: Schema.String,
  status: Schema.String,
  startedAt: Schema.NullOr(Schema.String),
  completedAt: Schema.NullOr(Schema.String),
});

const AdminBillingProvider = Schema.Literals(["stripe", "polar"]);

const AdminBillingDeliveryRow = Schema.Struct({
  provider: Schema.optionalKey(AdminBillingProvider),
  deliveryId: Schema.String,
  eventType: Schema.String,
  outcome: Schema.String,
  receivedAt: Schema.String,
});

const AdminBountiesSummary = Schema.Struct({
  openCount: Schema.Number,
  openGrossCents: Schema.Number,
  inProgressCount: Schema.Number,
  fundedEscrowCount: Schema.Number,
  fundedEscrowCents: Schema.Number,
  completedCount: Schema.Number,
  completedGrossCents: Schema.Number,
  completedPlatformFeeCents: Schema.Number,
  pendingOffersCount: Schema.Number,
  pullersTotal: Schema.Number,
  pullersPayoutReady: Schema.Number,
});

const AdminState = Schema.Struct({
  generatedAt: Schema.NonEmptyString,
  todayDay: Schema.NonEmptyString,
  inventory: Schema.Struct({
    totalVehicles: Schema.Number,
    totalYards: Schema.Number,
    sourcesTotal: Schema.Number,
    sourcesPublishedToday: Schema.Number,
    sourcesResumingToday: Schema.Number,
    sourcesErroredToday: Schema.Number,
    sourcesRejectedToday: Schema.Number,
    sourcesPaused: Schema.Number,
  }),
  sources: Schema.Array(AdminSourceRow),
  alerts: Schema.Struct({
    savedSearchesTotal: Schema.Number,
    emailEnabled: Schema.Number,
    discordEnabled: Schema.Number,
    quarantined: Schema.Number,
    deliveries7dEmail: Schema.Number,
    deliveries7dDiscord: Schema.Number,
    recentChecks: Schema.Array(AdminAlertCheckRow),
  }),
  analytics: Schema.Struct({
    usersTotal: Schema.Number,
    usersVerified: Schema.Number,
    discordLinked: Schema.Number,
    discordInstalled: Schema.Number,
    signups7d: Schema.Number,
    signups30d: Schema.Number,
    paidByTier: Schema.Array(
      Schema.Struct({
        provider: Schema.optionalKey(AdminBillingProvider),
        tier: Schema.String,
        count: Schema.Number,
      }),
    ),
    recentDeliveries: Schema.Array(AdminBillingDeliveryRow),
    bounties: Schema.optionalKey(AdminBountiesSummary),
  }),
});

type AdminState = typeof AdminState.Type;

type SourceRow = typeof AdminSourceRow.Type;

const ActionResponse = Schema.Struct({
  state: Schema.optionalKey(AdminState),
  error: Schema.optionalKey(Schema.String),
});

const decodeAdmin = Schema.decodeUnknownOption(AdminState);
const decodeAction = Schema.decodeUnknownOption(ActionResponse);

export type AdminLoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "forbidden" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly state: AdminState };

const CACHE_TTL_MS = 30_000;

let cachedAdmin: { readonly state: AdminState; readonly at: number } | null = null;
let inflightAdmin: Promise<AdminLoadState> | null = null;

function setCachedAdmin(state: AdminState) {
  if (!("document" in globalThis)) return;
  cachedAdmin = { state, at: Date.now() };
}

function readCachedAdmin(): AdminLoadState | null {
  if (!("document" in globalThis)) return null;

  if (!cachedAdmin || Date.now() - cachedAdmin.at > CACHE_TTL_MS) return null;

  return { kind: "ready", state: cachedAdmin.state };
}

async function fetchAdminClient(force = false): Promise<AdminLoadState> {
  if (!force) {
    const warm = readCachedAdmin();

    if (warm) return warm;

    if (inflightAdmin) return inflightAdmin;
  }

  const run = (async (): Promise<AdminLoadState> => {
    try {
      const response = await fetch("/api/dashboard/admin", {
        cache: "no-store",
        credentials: "same-origin",
        redirect: "error",
      });

      if (response.status === 404 || response.status === 401 || response.status === 403) {
        cachedAdmin = null;

        return { kind: "forbidden" };
      }

      if (!response.ok) {
        return { kind: "error", message: "Could not load admin dashboard. Try again." };
      }

      const decoded = decodeAdmin(await response.json());

      if (Option.isNone(decoded)) {
        return { kind: "error", message: "Unexpected admin response." };
      }

      setCachedAdmin(decoded.value);

      return { kind: "ready", state: decoded.value };
    } catch {
      return { kind: "error", message: "Could not load admin dashboard. Try again." };
    } finally {
      inflightAdmin = null;
    }
  })();

  inflightAdmin = run;

  return run;
}

export const loadAdminDashboard = createIsomorphicFn()
  .server(async (): Promise<AdminLoadState> => {
    const apiFetch = getGlobalStartContext()?.apiFetch;

    if (!apiFetch) return { kind: "forbidden" };

    try {
      const response = await apiFetch("/api/dashboard/admin", { redirect: "manual" });

      if (response.status === 404 || response.status === 401 || response.status === 403) {
        return { kind: "forbidden" };
      }

      if (!response.ok) return { kind: "error", message: "Could not load admin dashboard." };

      const decoded = decodeAdmin(await response.json());

      return Option.isSome(decoded)
        ? { kind: "ready", state: decoded.value }
        : { kind: "error", message: "Unexpected admin response." };
    } catch {
      return { kind: "error", message: "Could not load admin dashboard." };
    }
  })
  .client((): Promise<AdminLoadState> => fetchAdminClient(false));

function useAdminDashboard(initialLoad?: AdminLoadState) {
  const [load, setLoad] = useState<AdminLoadState>(() => {
    if (initialLoad && initialLoad.kind !== "loading") return initialLoad;

    return readCachedAdmin() ?? { kind: "loading" };
  });

  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (initialLoad?.kind === "ready") {
      setCachedAdmin(initialLoad.state);
      setLoad(initialLoad);

      return;
    }

    if (load.kind === "ready") return;

    void fetchAdminClient(false).then(setLoad);
  }, [initialLoad]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    const next = await fetchAdminClient(true);
    setLoad(next);
    setRefreshing(false);
  }, []);

  const togglePause = useCallback(async (source: string, paused: boolean) => {
    try {
      const response = await fetch("/api/dashboard/admin", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "toggle_source_pause", source, paused }),
        redirect: "error",
      });

      const raw: unknown = await response.json().catch(() => null);
      const parsed = decodeAction(raw);

      if (!response.ok) {
        return {
          ok: false as const,
          error:
            Option.isSome(parsed) && parsed.value.error
              ? parsed.value.error
              : "Could not update source pause state.",
        };
      }

      if (Option.isSome(parsed) && parsed.value.state) {
        setCachedAdmin(parsed.value.state);
        setLoad({ kind: "ready", state: parsed.value.state });
      }

      return { ok: true as const };
    } catch {
      return { ok: false as const, error: "Network error updating source pause." };
    }
  }, []);

  return { load, refreshing, refresh, togglePause };
}

const navItems = [
  { to: "/admin", label: "Overview", description: "What needs attention" },
  { to: "/admin/sources", label: "Sources", description: "Yard feeds & pause controls" },
  { to: "/admin/alerts", label: "Alerts & search", description: "Saved searches & alert runs" },
  { to: "/admin/analytics", label: "Analytics", description: "Users, Stripe billing & bounties" },
] as const;

const cardClass = "bg-card text-card-foreground rounded-xl border p-5 shadow-xs";

const btnClass = buttonVariants({ variant: "outline" });

const badgeClass =
  "inline-flex h-5 items-center rounded-full px-2 text-[0.6875rem] font-medium whitespace-nowrap ";

function formatNumber(value: number): string {
  return value.toLocaleString("en-US");
}

function formatUsdFromCents(cents: number): string {
  const dollars = cents / 100;

  return Number.isInteger(dollars)
    ? `$${dollars.toLocaleString("en-US")}`
    : `$${dollars.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function isActivePaidTier(tier: string): boolean {
  return tier !== "none" && tier !== "free" && tier !== "needs_attention";
}

function billingProviderBadge(provider: "stripe" | "polar" | undefined) {
  if (provider === "stripe") {
    return { label: "Stripe", tone: "bg-success/15 text-success" };
  }

  return { label: "Polar", tone: "border border-border text-muted-foreground" };
}

function formatIsoShort(value: string | null): string {
  if (!value) return "—";

  return value
    .replace("T", " ")
    .replace(/\.\d+Z$/u, " UTC")
    .replace(/Z$/u, " UTC");
}

function formatEpochShort(ms: number | null): string {
  if (!ms) return "—";

  return formatIsoShort(new Date(ms).toISOString());
}

function StatCard({
  label,
  value,
  hint,
}: {
  readonly label: string;
  readonly value: string;
  readonly hint?: string;
}) {
  return (
    <div className={cardClass}>
      <dt className="text-muted-foreground text-sm font-medium">{label}</dt>
      <dd className="mt-1.5 text-2xl font-semibold tracking-tight tabular-nums">{value}</dd>
      {hint && <p className="text-muted-foreground mt-1 text-xs">{hint}</p>}
    </div>
  );
}

function sourceStatusBadge(row: SourceRow) {
  if (row.ownerPaused || row.flagPaused) {
    return {
      label: row.ownerPaused ? "Paused (admin)" : "Paused (flag)",
      tone: "bg-warning/15 text-warning",
    };
  }

  if (row.lastError && !row.todayResuming && !row.todayPublished) {
    return { label: "Errored", tone: "bg-destructive/10 text-destructive" };
  }

  if (row.todayRejected && !row.todayPublished) {
    return { label: "Rejected", tone: "bg-warning/15 text-warning" };
  }

  if (row.todayPublished) {
    return { label: "Published", tone: "bg-success/15 text-success" };
  }

  if (row.todayResuming) {
    return { label: "Resuming", tone: "bg-secondary text-secondary-foreground" };
  }

  return { label: "Pending", tone: "border border-border text-muted-foreground" };
}

function AdminShell({
  active,
  title,
  description,
  load,
  refreshing,
  onRefresh,
  children,
}: {
  readonly active: "/admin" | "/admin/sources" | "/admin/alerts" | "/admin/analytics";
  readonly title: string;
  readonly description: string;
  readonly load: AdminLoadState;
  readonly refreshing: boolean;
  readonly onRefresh: () => void;
  readonly children: ReactNode;
}) {
  if (load.kind === "forbidden") {
    return (
      <main className="shell py-16">
        <section className="bg-card text-card-foreground mx-auto max-w-md rounded-xl border p-6 shadow-xs">
          <p className="text-muted-foreground text-sm font-medium tabular-nums">404</p>
          <h1 className="mt-1 text-xl font-semibold tracking-tight">Page not found</h1>
          <p className="text-ink-2 mt-2 text-sm">
            The page you requested does not exist or is unavailable.
          </p>
          <Link to="/search" preload="intent" className={btnClass + " mt-5"}>
            ← Back to search
          </Link>
        </section>
      </main>
    );
  }

  const generatedAt = load.kind === "ready" ? load.state.generatedAt : undefined;

  return (
    <main className="shell py-10 sm:py-12">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <Link
          to="/search"
          preload="intent"
          className="text-muted-foreground hover:text-foreground -ml-1 inline-flex items-center gap-1.5 rounded-md px-1 py-1 text-sm font-medium transition-colors"
        >
          ← Back to search
        </Link>
        <div className="flex items-center gap-3">
          {generatedAt && (
            <span className="text-ink-3 text-xs tabular-nums">
              Snapshot: {formatIsoShort(generatedAt)}
            </span>
          )}
          <button type="button" disabled={refreshing} onClick={onRefresh} className={btnClass}>
            {refreshing ? "Refreshing..." : "Refresh"}
          </button>
        </div>
      </div>
      <div className="grid gap-8 lg:grid-cols-[240px_minmax(0,1fr)] lg:gap-12">
        <nav aria-label="Admin" className="flex flex-wrap gap-1 lg:flex-col lg:flex-nowrap">
          <p className="text-muted-foreground mb-1 hidden px-3 text-xs font-medium lg:block">
            Admin
          </p>
          {navItems.map((item) => {
            const current = item.to === active;

            return (
              <Link
                key={item.to}
                to={item.to}
                preload="intent"
                aria-current={current ? "page" : undefined}
                className={
                  "rounded-lg px-3 py-2 text-sm font-medium whitespace-nowrap transition-colors lg:whitespace-normal " +
                  (current
                    ? "bg-muted text-foreground"
                    : "text-muted-foreground hover:bg-muted/60 hover:text-foreground")
                }
              >
                <span className="block">{item.label}</span>
                <span className="text-muted-foreground mt-0.5 hidden text-xs font-normal lg:block">
                  {item.description}
                </span>
              </Link>
            );
          })}
        </nav>
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          <p className="text-muted-foreground mt-1 text-sm">{description}</p>
          <div className="mt-6 flex flex-col gap-6">{children}</div>
        </div>
      </div>
    </main>
  );
}

function AdminGate({
  load,
  onRefresh,
  render,
}: {
  readonly load: AdminLoadState;
  readonly onRefresh: () => void;
  readonly render: (state: AdminState) => ReactNode;
}) {
  if (load.kind === "loading") {
    return (
      <p role="status" className="text-ink-2 text-sm">
        Loading admin data…
      </p>
    );
  }

  if (load.kind === "forbidden") {
    return (
      <section className={cardClass}>
        <h2 className="text-base font-semibold">Page not found</h2>
        <p className="text-ink-2 mt-1 text-sm">This page requires administrator access.</p>
      </section>
    );
  }

  if (load.kind === "error") {
    return (
      <section className={cardClass}>
        <p role="alert" className="text-destructive text-sm">
          {load.message}
        </p>
        <button type="button" onClick={onRefresh} className={btnClass + " mt-3"}>
          Retry
        </button>
      </section>
    );
  }

  return <>{render(load.state)}</>;
}

export function AdminOverviewPage({ initialLoad }: { readonly initialLoad?: AdminLoadState }) {
  const { load, refreshing, refresh } = useAdminDashboard(initialLoad);

  return (
    <AdminShell
      active="/admin"
      title="Overview"
      description="Live Cloudflare + PlanetScale inventory ingestion, alerts, users, and billing health."
      load={load}
      refreshing={refreshing}
      onRefresh={() => void refresh()}
    >
      <AdminGate
        load={load}
        onRefresh={() => void refresh()}
        render={(state) => {
          const problemSources = state.sources.filter(
            (s) =>
              ((Boolean(s.lastError) && !s.todayResuming) || s.todayRejected) && !s.todayPublished,
          );

          const paidTotal = state.analytics.paidByTier
            .filter((t) => isActivePaidTier(t.tier))
            .reduce((sum, item) => sum + item.count, 0);

          return (
            <>
              <dl className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <StatCard
                  label="Live vehicles"
                  value={formatNumber(state.inventory.totalVehicles)}
                  hint={`${formatNumber(state.inventory.totalYards)} active yards`}
                />
                <StatCard
                  label={`Published (${state.todayDay})`}
                  value={`${state.inventory.sourcesPublishedToday} / ${state.inventory.sourcesTotal}`}
                  hint={`${state.inventory.sourcesErroredToday} errored · ${state.inventory.sourcesResumingToday} resuming · ${state.inventory.sourcesRejectedToday} rejected · ${state.inventory.sourcesPaused} paused`}
                />
                <StatCard
                  label="Users"
                  value={formatNumber(state.analytics.usersTotal)}
                  hint={`+${state.analytics.signups7d} (7d) · ${formatNumber(paidTotal)} paid`}
                />
              </dl>

              <section className={cardClass}>
                <div className="flex items-center justify-between gap-4">
                  <h2 className="text-base font-semibold">
                    Needs attention ({problemSources.length})
                  </h2>
                  <Link
                    to="/admin/sources"
                    preload="intent"
                    className="text-muted-foreground hover:text-foreground text-sm font-medium transition-colors"
                  >
                    All sources →
                  </Link>
                </div>
                {problemSources.length === 0 ? (
                  <p className="text-ink-2 mt-3 text-sm">
                    No errored or validation-rejected sources today.
                  </p>
                ) : (
                  <ul className="divide-rule mt-4 divide-y text-sm">
                    {problemSources.slice(0, 15).map((source) => {
                      const badge = sourceStatusBadge(source);

                      return (
                        <li key={source.source} className="py-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-medium">{source.source}</span>
                            <span className={badgeClass + badge.tone}>{badge.label}</span>
                          </div>
                          {source.lastError && (
                            <p className="text-ink-2 mt-1 break-words text-xs">
                              {source.lastError.slice(0, 220)}
                            </p>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            </>
          );
        }}
      />
    </AdminShell>
  );
}

export function AdminSourcesPage({ initialLoad }: { readonly initialLoad?: AdminLoadState }) {
  const { load, refreshing, refresh, togglePause } = useAdminDashboard(initialLoad);
  const [filter, setFilter] = useState("");
  const [busySource, setBusySource] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  return (
    <AdminShell
      active="/admin/sources"
      title="Sources"
      description="Every yard feed sorted problems-first. Toggle admin pause without redeploying."
      load={load}
      refreshing={refreshing}
      onRefresh={() => void refresh()}
    >
      <AdminGate
        load={load}
        onRefresh={() => void refresh()}
        render={(state) => {
          const query = filter.trim().toLowerCase();

          const visible = query
            ? state.sources.filter((s) => s.source.toLowerCase().includes(query))
            : state.sources;

          return (
            <div className="flex flex-col gap-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <input
                  type="search"
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                  placeholder="Filter sources..."
                  aria-label="Filter sources"
                  className="border-input dark:bg-input/30 focus-visible:border-ring focus-visible:ring-ring/50 h-8 w-64 rounded-lg border bg-transparent px-2.5 text-sm shadow-xs outline-none focus-visible:ring-3"
                />
                <p className="text-ink-3 text-xs tabular-nums">
                  Showing {visible.length} of {state.sources.length} sources · UTC day{" "}
                  {state.todayDay}
                </p>
              </div>
              {notice && (
                <p role="status" className="text-ink-2 text-xs">
                  {notice}
                </p>
              )}
              <div className="bg-card overflow-x-auto rounded-xl border shadow-xs">
                <table className="w-full min-w-[46rem] text-left text-sm">
                  <thead className="bg-muted/50 text-muted-foreground border-b">
                    <tr>
                      <th className="px-3 py-2.5 font-medium">Source</th>
                      <th className="px-3 py-2.5 font-medium">Today</th>
                      <th className="px-3 py-2.5 text-right font-medium">Vehicles</th>
                      <th className="px-3 py-2.5 text-right font-medium">Yards</th>
                      <th className="px-3 py-2.5 text-right font-medium">14d Pub</th>
                      <th className="px-3 py-2.5 font-medium">Last Pub (UTC)</th>
                      <th className="px-3 py-2.5 text-right font-medium">Control</th>
                    </tr>
                  </thead>
                  <tbody className="divide-rule divide-y">
                    {visible.map((row) => {
                      const badge = sourceStatusBadge(row);

                      return (
                        <tr key={row.source} className="align-top">
                          <td className="px-3 py-2.5 font-medium">
                            <div>{row.source}</div>
                            {row.lastError && (
                              <details className="text-ink-2 mt-1 max-w-sm font-normal">
                                <summary className="cursor-pointer underline">
                                  {row.todayResuming ? "Checkpoint detail" : "Error detail"}
                                </summary>
                                <pre className="mt-1 whitespace-pre-wrap break-words text-[11px]">
                                  {row.lastError}
                                </pre>
                              </details>
                            )}
                          </td>
                          <td className="px-3 py-2.5 whitespace-nowrap">
                            <span className={badgeClass + badge.tone}>{badge.label}</span>
                            {row.todayAttempts > 0 && (
                              <span className="text-ink-3 ml-1.5 tabular-nums">
                                ({row.todayAttempts}x)
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-2.5 text-right tabular-nums">
                            {formatNumber(row.liveVehicles)}
                          </td>
                          <td className="px-3 py-2.5 text-right tabular-nums">
                            {formatNumber(row.liveYards)}
                          </td>
                          <td className="px-3 py-2.5 text-right tabular-nums">
                            {row.published14d}/{row.runs14d}
                          </td>
                          <td className="text-ink-2 px-3 py-2.5 whitespace-nowrap tabular-nums">
                            {formatEpochShort(row.latestPublishedAt)}
                          </td>
                          <td className="px-3 py-2.5 text-right whitespace-nowrap">
                            <button
                              type="button"
                              disabled={busySource === row.source}
                              onClick={() => {
                                setBusySource(row.source);
                                setNotice(null);
                                void togglePause(row.source, !row.ownerPaused).then((res) => {
                                  setBusySource(null);
                                  setNotice(
                                    res.ok
                                      ? `${row.source} ${row.ownerPaused ? "resumed" : "paused"}.`
                                      : res.error,
                                  );
                                });
                              }}
                              className={buttonVariants({ variant: "outline", size: "sm" })}
                            >
                              {busySource === row.source
                                ? "..."
                                : row.ownerPaused
                                  ? "Resume"
                                  : "Pause"}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          );
        }}
      />
    </AdminShell>
  );
}

export function AdminAlertsPage({ initialLoad }: { readonly initialLoad?: AdminLoadState }) {
  const { load, refreshing, refresh } = useAdminDashboard(initialLoad);

  return (
    <AdminShell
      active="/admin/alerts"
      title="Alerts & search"
      description="Saved search adoption, 7-day alert deliveries, and recent alert check sweeps."
      load={load}
      refreshing={refreshing}
      onRefresh={() => void refresh()}
    >
      <AdminGate
        load={load}
        onRefresh={() => void refresh()}
        render={(state) => (
          <>
            <dl className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <StatCard
                label="Saved searches"
                value={formatNumber(state.alerts.savedSearchesTotal)}
                hint={`${formatNumber(state.alerts.quarantined)} quarantined`}
              />
              <StatCard
                label="Email alerts enabled"
                value={formatNumber(state.alerts.emailEnabled)}
                hint={`${formatNumber(state.alerts.deliveries7dEmail)} sent (7d)`}
              />
              <StatCard
                label="Discord alerts enabled"
                value={formatNumber(state.alerts.discordEnabled)}
                hint={`${formatNumber(state.alerts.deliveries7dDiscord)} sent (7d)`}
              />
            </dl>

            <section className={cardClass}>
              <h2 className="text-base font-semibold">Recent alert check sweeps</h2>
              {state.alerts.recentChecks.length === 0 ? (
                <p className="text-ink-2 mt-3 text-sm">No alert checks recorded yet.</p>
              ) : (
                <div className="mt-4 overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="text-muted-foreground border-b">
                      <tr>
                        <th className="py-2 pr-3 font-medium">Day</th>
                        <th className="py-2 pr-3 font-medium">Status</th>
                        <th className="py-2 pr-3 font-medium">Started</th>
                        <th className="py-2 font-medium">Completed</th>
                      </tr>
                    </thead>
                    <tbody className="divide-rule divide-y tabular-nums">
                      {state.alerts.recentChecks.map((check) => (
                        <tr key={check.id}>
                          <td className="py-2 pr-3 font-medium">{check.day}</td>
                          <td className="py-2 pr-3">{check.status}</td>
                          <td className="text-ink-2 py-2 pr-3">
                            {formatIsoShort(check.startedAt)}
                          </td>
                          <td className="text-ink-2 py-2">{formatIsoShort(check.completedAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}
      />
    </AdminShell>
  );
}

export function AdminAnalyticsPage({ initialLoad }: { readonly initialLoad?: AdminLoadState }) {
  const { load, refreshing, refresh } = useAdminDashboard(initialLoad);

  return (
    <AdminShell
      active="/admin/analytics"
      title="Analytics"
      description="User growth, Stripe & legacy Polar subscriptions, billing events, and parts bounties."
      load={load}
      refreshing={refreshing}
      onRefresh={() => void refresh()}
    >
      <AdminGate
        load={load}
        onRefresh={() => void refresh()}
        render={(state) => {
          const stripePaid = state.analytics.paidByTier
            .filter((row) => row.provider === "stripe" && isActivePaidTier(row.tier))
            .reduce((sum, row) => sum + row.count, 0);

          const polarPaid = state.analytics.paidByTier
            .filter((row) => (row.provider ?? "polar") === "polar" && isActivePaidTier(row.tier))
            .reduce((sum, row) => sum + row.count, 0);

          const bounties = state.analytics.bounties ?? {
            openCount: 0,
            openGrossCents: 0,
            inProgressCount: 0,
            fundedEscrowCount: 0,
            fundedEscrowCents: 0,
            completedCount: 0,
            completedGrossCents: 0,
            completedPlatformFeeCents: 0,
            pendingOffersCount: 0,
            pullersTotal: 0,
            pullersPayoutReady: 0,
          };

          return (
            <>
              <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
                <StatCard
                  label="Total users"
                  value={formatNumber(state.analytics.usersTotal)}
                  hint={`${formatNumber(state.analytics.usersVerified)} verified`}
                />
                <StatCard
                  label="Paid subscribers"
                  value={formatNumber(stripePaid + polarPaid)}
                  hint={`${formatNumber(stripePaid)} Stripe · ${formatNumber(polarPaid)} legacy Polar`}
                />
                <StatCard
                  label="Signups (7d / 30d)"
                  value={`${formatNumber(state.analytics.signups7d)} / ${formatNumber(state.analytics.signups30d)}`}
                />
                <StatCard
                  label="Discord linked"
                  value={formatNumber(state.analytics.discordLinked)}
                  hint={`${formatNumber(state.analytics.discordInstalled)} app verified`}
                />
              </dl>

              <section className={cardClass}>
                <h2 className="text-base font-semibold">Paid customers by tier &amp; provider</h2>
                {state.analytics.paidByTier.length === 0 ? (
                  <p className="text-ink-2 mt-3 text-sm">No billing customer records yet.</p>
                ) : (
                  <dl className="divide-rule mt-4 divide-y text-sm">
                    {state.analytics.paidByTier.map((row) => {
                      const provider = row.provider ?? "polar";
                      const badge = billingProviderBadge(provider);

                      return (
                        <div
                          key={`${provider}:${row.tier}`}
                          className="flex items-center justify-between gap-3 py-2"
                        >
                          <dt className="flex items-center gap-2 font-medium">
                            <span className={badgeClass + badge.tone}>{badge.label}</span>
                            <span>{row.tier}</span>
                          </dt>
                          <dd className="tabular-nums">{formatNumber(row.count)}</dd>
                        </div>
                      );
                    })}
                  </dl>
                )}
              </section>

              <section className={cardClass}>
                <div className="flex items-center justify-between gap-4">
                  <h2 className="text-base font-semibold">Parts Bounties</h2>
                  <a
                    href="/bounties"
                    className="text-muted-foreground hover:text-foreground text-sm font-medium transition-colors"
                  >
                    Open board →
                  </a>
                </div>
                <dl className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                  <div className="border-border border-t pt-3">
                    <dt className="text-muted-foreground text-xs font-medium">Open bounties</dt>
                    <dd className="mt-1 text-xl font-semibold tabular-nums">
                      {formatNumber(bounties.openCount)}
                    </dd>
                    <p className="text-muted-foreground mt-0.5 text-xs tabular-nums">
                      {formatUsdFromCents(bounties.openGrossCents)} gross ·{" "}
                      {formatNumber(bounties.pendingOffersCount)} pending offers
                    </p>
                  </div>
                  <div className="border-border border-t pt-3">
                    <dt className="text-muted-foreground text-xs font-medium">
                      In progress / payment held
                    </dt>
                    <dd className="mt-1 text-xl font-semibold tabular-nums">
                      {formatNumber(bounties.inProgressCount)}
                    </dd>
                    <p className="text-muted-foreground mt-0.5 text-xs tabular-nums">
                      {formatNumber(bounties.fundedEscrowCount)} funded (
                      {formatUsdFromCents(bounties.fundedEscrowCents)})
                    </p>
                  </div>
                  <div className="border-border border-t pt-3">
                    <dt className="text-muted-foreground text-xs font-medium">Completed pulls</dt>
                    <dd className="mt-1 text-xl font-semibold tabular-nums">
                      {formatNumber(bounties.completedCount)}
                    </dd>
                    <p className="text-muted-foreground mt-0.5 text-xs tabular-nums">
                      {formatUsdFromCents(bounties.completedGrossCents)} gross ·{" "}
                      {formatUsdFromCents(bounties.completedPlatformFeeCents)} fees
                    </p>
                  </div>
                  <div className="border-border border-t pt-3">
                    <dt className="text-muted-foreground text-xs font-medium">Local pullers</dt>
                    <dd className="mt-1 text-xl font-semibold tabular-nums">
                      {formatNumber(bounties.pullersTotal)}
                    </dd>
                    <p className="text-muted-foreground mt-0.5 text-xs tabular-nums">
                      {formatNumber(bounties.pullersPayoutReady)} Stripe payout-ready
                    </p>
                  </div>
                </dl>
              </section>

              <section className={cardClass}>
                <h2 className="text-base font-semibold">Recent billing events</h2>
                {state.analytics.recentDeliveries.length === 0 ? (
                  <p className="text-ink-2 mt-3 text-sm">No billing events recorded yet.</p>
                ) : (
                  <div className="mt-4 overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="text-muted-foreground border-b">
                        <tr>
                          <th className="py-2 pr-3 font-medium">Provider</th>
                          <th className="py-2 pr-3 font-medium">Event</th>
                          <th className="py-2 pr-3 font-medium">Outcome</th>
                          <th className="py-2 font-medium">Timestamp</th>
                        </tr>
                      </thead>
                      <tbody className="divide-rule divide-y tabular-nums">
                        {state.analytics.recentDeliveries.map((row) => {
                          const badge = billingProviderBadge(row.provider ?? "polar");

                          return (
                            <tr key={row.deliveryId}>
                              <td className="py-2 pr-3 whitespace-nowrap">
                                <span className={badgeClass + badge.tone}>{badge.label}</span>
                              </td>
                              <td className="py-2 pr-3 font-medium">{row.eventType}</td>
                              <td className="py-2 pr-3">{row.outcome}</td>
                              <td className="text-ink-2 py-2 whitespace-nowrap">
                                {formatIsoShort(row.receivedAt)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </>
          );
        }}
      />
    </AdminShell>
  );
}
