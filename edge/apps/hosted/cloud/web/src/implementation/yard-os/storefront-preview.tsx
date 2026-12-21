import {
  Bell,
  Car,
  CheckCircle2,
  Clock,
  Globe,
  MapPin,
  Phone,
  Search,
  Sparkles,
  Users,
} from "lucide-react";
import { useMemo, useState } from "react";
import {
  formatRelativeAge,
  matchSimulatedBuyerAlerts,
  type YardPreset,
  type YardVehicle,
} from "./sandbox-state.ts";

export interface StorefrontPreviewProps {
  readonly yardName: string;
  readonly yardCity: string;
  readonly yardState: string;
  readonly preset: YardPreset;
  readonly vehicles: readonly YardVehicle[];
  readonly latestPublishedId: string | null;
  readonly onSwitchToCheckIn: () => void;
}

export function StorefrontPreview({
  yardName,
  yardCity,
  yardState,
  preset,
  vehicles,
  latestPublishedId,
  onSwitchToCheckIn,
}: StorefrontPreviewProps) {
  const [query, setQuery] = useState("");
  const [selectedMake, setSelectedMake] = useState("ALL");
  const nowMs = Date.now();

  const published = useMemo(() => {
    const items: YardVehicle[] = [];

    for (const vehicle of vehicles) {
      if (vehicle.status === "published") items.push(vehicle);
    }

    return items.sort((a, b) => (b.publishedAt ?? b.createdAt) - (a.publishedAt ?? a.createdAt));
  }, [vehicles]);

  const makes = useMemo(() => {
    const unique = new Set<string>();

    for (const vehicle of published) unique.add(vehicle.make);

    return [...unique].sort();
  }, [published]);

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    const out: YardVehicle[] = [];

    for (const vehicle of published) {
      if (selectedMake !== "ALL" && vehicle.make !== selectedMake) continue;

      if (term) {
        const haystack = [
          String(vehicle.year),
          vehicle.make,
          vehicle.model,
          vehicle.trim ?? "",
          vehicle.engine ?? "",
          vehicle.row,
          vehicle.section,
          vehicle.vin,
        ]
          .join(" ")
          .toLowerCase();

        if (!haystack.includes(term)) continue;
      }

      out.push(vehicle);
    }

    return out;
  }, [published, query, selectedMake]);

  const spotlightVehicle = useMemo(() => {
    if (latestPublishedId) {
      for (const vehicle of published) {
        if (vehicle.id === latestPublishedId) return vehicle;
      }
    }

    return published[0] ?? null;
  }, [latestPublishedId, published]);

  const simulatedAlerts = useMemo(
    () => (spotlightVehicle ? matchSimulatedBuyerAlerts(spotlightVehicle, yardName) : []),
    [spotlightVehicle, yardName],
  );

  const yardSlug = yardName
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "");

  return (
    <div className="space-y-6">
      {/* Dual-destination status strip */}
      <section className="rounded-xl border-2 border-zinc-900 bg-zinc-950 p-4 text-zinc-50 dark:border-zinc-700">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Globe className="size-4 text-amber-400" aria-hidden="true" />
            <h2 className="text-sm font-semibold uppercase">Dual Live Publish Preview</h2>
          </div>
          <span className="rounded bg-amber-500/20 px-2 py-0.5 font-mono text-xs font-medium text-amber-300">
            Sandbox Preview · Not Live Prod
          </span>
        </div>
        <p className="mt-2 text-sm leading-relaxed text-pretty text-zinc-300">
          Every car you publish from the Check-In screen updates both your hosted yard website and
          Junkyard Index search + buyer alerts simultaneously.
        </p>
      </section>

      {/* Local buyer demand snapshot (sandbox illustration) */}
      <section className="rounded-xl border-2 border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Users className="size-4 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-zinc-950 dark:text-zinc-50">
              Local Buyer Demand Near {yardCity}, {yardState}
            </h3>
          </div>
          <span className="rounded border border-zinc-300 px-2 py-0.5 font-mono text-xs text-zinc-600 dark:border-zinc-700 dark:text-zinc-400">
            Demo Snapshot
          </span>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
          <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950">
            <div className="font-mono text-2xl font-bold text-zinc-950 tabular-nums dark:text-zinc-50">
              {preset.demoDemand.buyersWithin50Mi}
            </div>
            <div className="mt-0.5 text-xs text-zinc-600 dark:text-zinc-400">
              JYI buyers within 50 mi
            </div>
          </div>
          <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950">
            <div className="font-mono text-2xl font-bold text-amber-600 tabular-nums dark:text-amber-400">
              {preset.demoDemand.activeAlertsWithin50Mi}
            </div>
            <div className="mt-0.5 text-xs text-zinc-600 dark:text-zinc-400">
              Active vehicle alerts
            </div>
          </div>
          <div className="col-span-2 rounded-lg border border-zinc-200 bg-zinc-50 p-3 sm:col-span-1 dark:border-zinc-800 dark:bg-zinc-950">
            <div className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
              Top watched makes
            </div>
            <div className="mt-1 truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              {preset.demoDemand.topMakes.join(", ")}
            </div>
          </div>
        </div>
      </section>

      {/* Hosted Yard Storefront Preview */}
      <section className="overflow-hidden rounded-xl border-2 border-zinc-900 bg-white dark:border-zinc-700 dark:bg-zinc-950">
        {/* Simulated browser address bar */}
        <div className="flex items-center justify-between gap-2 border-b border-zinc-200 bg-zinc-100 px-3 py-2 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="flex min-w-0 items-center gap-2">
            <span className="size-2.5 shrink-0 rounded-full bg-emerald-500" aria-hidden="true" />
            <span className="truncate font-mono text-xs text-zinc-700 dark:text-zinc-300">
              https://{yardSlug || "your-yard"}.junkyardindex.com/inventory
            </span>
          </div>
          <span className="shrink-0 font-mono text-xs font-semibold text-zinc-600 tabular-nums dark:text-zinc-400">
            {published.length} live
          </span>
        </div>

        {/* Storefront header */}
        <div className="border-b border-zinc-200 bg-zinc-950 p-5 text-white dark:border-zinc-800">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <span className="inline-block rounded bg-amber-500 px-2 py-0.5 font-mono text-xs font-bold text-zinc-950 uppercase">
                Self-Serve U-Pull-It
              </span>
              <h3 className="mt-2 text-xl font-bold text-balance sm:text-2xl">{yardName}</h3>
              <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-zinc-300">
                <span className="inline-flex items-center gap-1">
                  <MapPin className="size-3.5 text-amber-400" aria-hidden="true" />
                  {yardCity}, {yardState}
                </span>
                <span className="inline-flex items-center gap-1">
                  <Phone className="size-3.5 text-amber-400" aria-hidden="true" />
                  {preset.phone}
                </span>
                <span className="inline-flex items-center gap-1">
                  <Clock className="size-3.5 text-amber-400" aria-hidden="true" />
                  {preset.hours}
                </span>
              </div>
            </div>
            <div className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-right">
              <div className="font-mono text-xs text-zinc-400 uppercase">Current Status</div>
              <div className="mt-0.5 text-xs font-semibold text-emerald-400">
                Live Scan-to-Web Feed
              </div>
            </div>
          </div>

          {/* Storefront search + make filter */}
          <div className="mt-4 flex flex-col gap-2 sm:flex-row">
            <label className="relative flex-1">
              <span className="sr-only">Search yard inventory</span>
              <Search
                className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-zinc-400"
                aria-hidden="true"
              />
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search year, make, model, engine, or row..."
                className="min-h-11 w-full rounded-lg border border-zinc-700 bg-zinc-900 pr-3 pl-9 text-sm text-white placeholder:text-zinc-400 focus:border-amber-400 focus:outline-none"
              />
            </label>
            <div className="flex gap-1.5 overflow-x-auto pb-1 sm:pb-0">
              <button
                type="button"
                onClick={() => setSelectedMake("ALL")}
                className={`yard-press min-h-11 shrink-0 rounded-lg border px-3 text-xs font-semibold ${
                  selectedMake === "ALL"
                    ? "border-amber-400 bg-amber-500 text-zinc-950"
                    : "border-zinc-700 bg-zinc-900 text-zinc-200"
                }`}
              >
                All ({published.length})
              </button>
              {makes.map((make) => (
                <button
                  key={make}
                  type="button"
                  onClick={() => setSelectedMake(make)}
                  className={`yard-press min-h-11 shrink-0 rounded-lg border px-3 text-xs font-semibold ${
                    selectedMake === make
                      ? "border-amber-400 bg-amber-500 text-zinc-950"
                      : "border-zinc-700 bg-zinc-900 text-zinc-200"
                  }`}
                >
                  {make}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Storefront vehicle grid */}
        <div className="p-4">
          {filtered.length === 0 ? (
            <div className="rounded-lg border border-dashed border-zinc-300 p-8 text-center dark:border-zinc-700">
              <Car className="mx-auto size-8 text-zinc-400" aria-hidden="true" />
              <p className="mt-2 text-sm font-medium text-zinc-700 dark:text-zinc-300">
                No published vehicles match that filter yet.
              </p>
              <button
                type="button"
                onClick={onSwitchToCheckIn}
                className="yard-press mt-4 inline-flex min-h-11 items-center rounded-lg bg-amber-500 px-4 text-sm font-semibold text-zinc-950"
              >
                Scan a VIN to publish
              </button>
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {filtered.map((vehicle) => {
                const isFresh = vehicle.id === latestPublishedId;
                const primaryPhoto = vehicle.photos[0];

                return (
                  <article
                    key={vehicle.id}
                    className={`overflow-hidden rounded-xl border-2 bg-white dark:bg-zinc-900 ${
                      isFresh ? "border-amber-500" : "border-zinc-200 dark:border-zinc-800"
                    }`}
                  >
                    {primaryPhoto ? (
                      <div className="relative aspect-[16/10] w-full bg-zinc-100 dark:bg-zinc-950">
                        <img
                          src={primaryPhoto.dataUrl}
                          alt={`${vehicle.year} ${vehicle.make} ${vehicle.model}`}
                          className="size-full object-cover"
                        />
                        {vehicle.photos.length > 1 && (
                          <span className="absolute right-2 bottom-2 rounded bg-zinc-950/85 px-2 py-0.5 font-mono text-xs text-white tabular-nums">
                            {vehicle.photos.length} photos
                          </span>
                        )}
                      </div>
                    ) : (
                      <div className="flex aspect-[16/10] w-full flex-col items-center justify-center bg-zinc-100 text-zinc-500 dark:bg-zinc-950 dark:text-zinc-400">
                        <Car className="size-7" aria-hidden="true" />
                        <span className="mt-1 font-mono text-xs">
                          Row {vehicle.row} · {vehicle.section}
                        </span>
                      </div>
                    )}

                    <div className="p-3.5">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <h4 className="truncate text-base font-bold text-zinc-950 dark:text-zinc-50">
                            {vehicle.year} {vehicle.make} {vehicle.model}
                            {vehicle.trim ? ` ${vehicle.trim}` : ""}
                          </h4>
                          <p className="mt-0.5 truncate text-xs text-zinc-600 dark:text-zinc-400">
                            {[
                              vehicle.engine,
                              vehicle.transmission,
                              vehicle.driveType,
                              vehicle.color,
                            ]
                              .filter(Boolean)
                              .join(" · ") || "Specs verified"}
                          </p>
                        </div>
                        <span className="shrink-0 rounded-md bg-zinc-950 px-2.5 py-1 font-mono text-sm font-bold text-amber-400 tabular-nums dark:bg-amber-500 dark:text-zinc-950">
                          ROW {vehicle.row}
                        </span>
                      </div>

                      {vehicle.conditionNotes && (
                        <p className="mt-2 line-clamp-2 text-xs text-zinc-700 dark:text-zinc-300">
                          {vehicle.conditionNotes}
                        </p>
                      )}

                      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-zinc-200 pt-2.5 font-mono text-xs text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
                        <span className="tabular-nums">VIN ···{vehicle.vin.slice(-6)}</span>
                        <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
                          {isFresh && <Sparkles className="size-3" aria-hidden="true" />}
                          {formatRelativeAge(vehicle.publishedAt ?? vehicle.createdAt, nowMs)}
                        </span>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Junkyard Index Live Alert Feed Simulation */}
      {spotlightVehicle && (
        <section className="rounded-xl border-2 border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Bell className="size-4 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              <h3 className="text-sm font-semibold text-zinc-950 dark:text-zinc-50">
                Junkyard Index Search &amp; Buyer Alert Feed
              </h3>
            </div>
            <span className="inline-flex items-center gap-1 font-mono text-xs font-medium text-emerald-700 dark:text-emerald-400">
              <CheckCircle2 className="size-3.5" aria-hidden="true" />
              First-Party Feed · Row #{spotlightVehicle.row}
            </span>
          </div>

          <p className="mt-1.5 text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
            Simulated buyer alerts triggered for{" "}
            <strong className="text-zinc-950 dark:text-zinc-100">
              {spotlightVehicle.year} {spotlightVehicle.make} {spotlightVehicle.model}
            </strong>{" "}
            (Row {spotlightVehicle.row}, {spotlightVehicle.section}):
          </p>

          <div className="mt-3 space-y-2">
            {simulatedAlerts.map((alert) => (
              <div
                key={alert.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2.5 dark:border-zinc-800 dark:bg-zinc-950"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="rounded bg-zinc-900 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-white dark:bg-zinc-100 dark:text-zinc-950">
                      {alert.channel}
                    </span>
                    <span className="truncate text-sm font-medium text-zinc-950 dark:text-zinc-100">
                      {alert.buyerQuery}
                    </span>
                  </div>
                  <div className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                    {alert.radiusLabel}
                  </div>
                </div>
                <span className="font-mono text-xs font-semibold text-amber-700 tabular-nums dark:text-amber-400">
                  {alert.matchedBuyers} buyers notified
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
