import {
  YardPreviewPayload,
  type YardAuditSnapshot,
  type YardPreviewReady,
  type YardPreviewVehicle,
} from "@junkyard-index/hosted-cloud-web/yard-preview";
import { YardPhotoRelay } from "@junkyard-index/inventory/photo-relay";
import { VehicleName } from "@junkyard-index/inventory/vehicle-name";
import { createIsomorphicFn, getGlobalStartContext } from "@tanstack/react-start";
import { Option, Schema } from "effect";
import {
  AlertTriangle,
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  ImageOff,
  MapPin,
  Phone,
  Search,
  ShieldCheck,
  Smartphone,
  X,
  Zap,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

const decodePayload = Schema.decodeUnknownOption(YardPreviewPayload);

export const loadYardPreview = createIsomorphicFn()
  .server(async (_slug: string): Promise<YardPreviewPayload> => {
    const apiFetch = getGlobalStartContext()?.apiFetch;

    if (!apiFetch) return { kind: "not-found" };

    try {
      const response = await apiFetch("/api/dashboard/yard-preview", { redirect: "manual" });

      if (!response.ok) return { kind: "not-found" };
      const parsed = decodePayload(await response.json());

      return Option.isSome(parsed) ? parsed.value : { kind: "not-found" };
    } catch {
      return { kind: "not-found" };
    }
  })
  .client(async (slug: string): Promise<YardPreviewPayload> => {
    try {
      const response = await fetch(`/api/yard-preview/${encodeURIComponent(slug)}`, {
        cache: "no-store",
        redirect: "error",
      });

      if (!response.ok) return { kind: "not-found" };
      const parsed = decodePayload(await response.json());

      return Option.isSome(parsed) ? parsed.value : { kind: "not-found" };
    } catch {
      return { kind: "not-found" };
    }
  });

function formatPhoneHref(phone: string): string {
  const digits = phone.replace(/[^\d+]/gu, "");

  return `tel:${digits}`;
}

function formatArrivalDate(timestampSecondsOrMs: number): string {
  const ms =
    timestampSecondsOrMs > 1_000_000_000_000 ? timestampSecondsOrMs : timestampSecondsOrMs * 1000;

  const date = new Date(ms);

  if (Number.isNaN(date.getTime())) return "Recently listed";

  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function formatDurationMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms}ms`;
}

function formatTransferKB(kb: number): string {
  return kb >= 1024 ? `${(kb / 1024).toFixed(2)} MB` : `${kb} KB`;
}

function sourceFeedLabel(source: string): string {
  if (source === "hollanderstores") return "Hollander DMS feed";

  if (source === "autorecycler") return "AutoRecycler / Ario feed";

  if (source === "vinplus") return "VinPlus / Crush feed";

  if (source === "urgiis") return "URG inventory feed";

  return "Live yard inventory feed";
}

function buildLocalBusinessSchema(data: YardPreviewReady): string {
  const { yard } = data;

  const schemaObject = {
    "@context": "https://schema.org",
    "@type": "AutoPartsStore",
    name: yard.name,
    address: {
      "@type": "PostalAddress",
      streetAddress: yard.address ?? undefined,
      addressLocality: yard.city,
      addressRegion: yard.state,
      postalCode: yard.postalCode ?? undefined,
      addressCountry: "US",
    },
    telephone: yard.phone ?? undefined,
    url: yard.currentWebsiteUrl ?? undefined,
    description: `${yard.name} in ${yard.city}, ${yard.state}: ${yard.activeCount.toLocaleString()} live salvage donor vehicles with searchable inventory.`,
  };

  return JSON.stringify(schemaObject).replaceAll("<", "\\u003c");
}

function VehiclePhoto({
  imageUrl,
  title,
  stockNumber,
  priority,
}: {
  readonly imageUrl: string | null;
  readonly title: string;
  readonly stockNumber: string | null;
  readonly priority: boolean;
}) {
  const [stage, setStage] = useState<"proxy" | "direct" | "missing">("proxy");
  const source = imageUrl?.trim() ?? "";
  const target = source ? YardPhotoRelay.wsrvSource(source, "https://junkyardindex.com") : null;

  const proxy = target
    ? "https://wsrv.nl/?" +
      new URLSearchParams({ url: target, w: "560", q: "76", output: "webp" }).toString()
    : null;

  if (!source || !/^https?:\/\//iu.test(source) || stage === "missing") {
    return (
      <div className="relative flex aspect-[4/3] w-full flex-col items-center justify-center gap-1.5 bg-slate-100 text-slate-500">
        <ImageOff aria-hidden="true" className="size-6" />
        <span className="text-xs font-medium">No donor photo yet</span>
        {stockNumber && (
          <span className="absolute right-2 bottom-2 border border-slate-300 bg-white px-2 py-0.5 text-xs font-medium text-slate-700 tabular-nums">
            Stock #{stockNumber}
          </span>
        )}
      </div>
    );
  }

  const useProxy = stage === "proxy" && Boolean(proxy);

  return (
    <div className="relative aspect-[4/3] w-full overflow-hidden bg-slate-100">
      <img
        src={useProxy && proxy ? proxy : source}
        alt={title}
        width={560}
        height={420}
        loading={priority ? "eager" : "lazy"}
        fetchPriority={priority ? "high" : "auto"}
        decoding="async"
        referrerPolicy={stage === "direct" ? "no-referrer" : undefined}
        onError={() => {
          setStage(useProxy ? "direct" : "missing");
        }}
        className="size-full object-cover"
      />
      {stockNumber && (
        <span className="absolute right-2 bottom-2 bg-slate-950/85 px-2 py-0.5 text-xs font-medium text-white tabular-nums">
          Stock #{stockNumber}
        </span>
      )}
    </div>
  );
}

function AuditComparisonPanel({
  audit,
  yard,
  serverQueryMs,
  onOpenClaim,
}: {
  readonly audit: YardAuditSnapshot | null;
  readonly yard: YardPreviewReady["yard"];
  readonly serverQueryMs: number;
  readonly onOpenClaim: () => void;
}) {
  const photoPct =
    yard.activeCount > 0 ? Math.round((yard.photoCount / yard.activeCount) * 100) : 0;

  return (
    <div className="border-b border-slate-700 bg-slate-900 text-slate-100">
      <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6">
        <div className="flex flex-col gap-6 lg:flex-row lg:items-start lg:justify-between">
          <div className="max-w-3xl space-y-3">
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-300">
              <span className="inline-flex items-center gap-1.5 border border-slate-600 bg-slate-800 px-2 py-0.5 font-medium text-slate-100">
                Private Owner Concept Preview
              </span>
              <span>Unindexed (noindex, nofollow)</span>
              <span>Syncs automatically from your {sourceFeedLabel(yard.source)}</span>
            </div>
            <h2 className="text-balance text-lg font-semibold text-white sm:text-xl">
              {audit
                ? audit.headlineIssue
                : `${yard.name}: Live Cloudflare-edge inventory site preview`}
            </h2>
            <p className="text-pretty text-sm text-slate-300">
              Prepared for the owners of {yard.name} in {yard.city}, {yard.state}. Every vehicle,
              photo, VIN, and stock number below is pulled directly from your live{" "}
              {sourceFeedLabel(yard.source)} ({yard.activeCount.toLocaleString()} vehicles,{" "}
              {yard.photoCount.toLocaleString()} photos, {photoPct}% photo coverage) with zero extra
              data entry.
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={onOpenClaim}
              className="inline-flex min-h-10 items-center gap-2 bg-orange-700 px-4 py-2 text-sm font-semibold text-white hover:bg-orange-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-orange-400"
            >
              Claim this site ($79/mo)
            </button>
          </div>
        </div>

        {audit && (
          <div className="mt-5 grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
            <div className="border border-slate-700 bg-slate-950/60">
              {/* Mobile stacked audit comparison (zero horizontal clipping on 390px screens) */}
              <dl className="divide-y divide-slate-800 p-4 text-sm tabular-nums sm:hidden">
                <div className="pb-3">
                  <dt className="text-xs font-medium text-slate-400">
                    HTTPS &amp; TLS ({audit.auditedAt})
                  </dt>
                  <dd className="mt-1 space-y-1">
                    <div
                      className={audit.httpsWorks ? "text-emerald-400" : "font-medium text-red-400"}
                    >
                      Current:{" "}
                      {audit.httpsWorks ? "HTTPS enabled" : "Broken HTTPS (plain HTTP only)"}
                    </div>
                    <div className="font-medium text-emerald-400">
                      Preview: Auto-renewed HTTPS + HSTS
                    </div>
                  </dd>
                </div>
                <div className="py-3">
                  <dt className="text-xs font-medium text-slate-400">Mobile Viewport &amp; UX</dt>
                  <dd className="mt-1 space-y-1">
                    <div
                      className={
                        audit.hasMobileViewport ? "text-amber-300" : "font-medium text-red-400"
                      }
                    >
                      Current:{" "}
                      {audit.hasMobileViewport ? audit.stack : `Missing viewport (${audit.stack})`}
                    </div>
                    <div className="font-medium text-emerald-400">
                      Preview: Mobile-first responsive layout
                    </div>
                  </dd>
                </div>
                <div className="py-3">
                  <dt className="text-xs font-medium text-slate-400">Mobile Load &amp; Payload</dt>
                  <dd className="mt-1 space-y-1">
                    <div className="text-slate-200">
                      Current: {formatDurationMs(audit.mobileLoadMs)},{" "}
                      {formatTransferKB(audit.transferKB)} ({audit.requestCount} reqs
                      {audit.failedRequests > 0 ? `, ${audit.failedRequests} failed` : ""})
                    </div>
                    <div className="font-medium text-emerald-400">
                      Preview: Edge SSR ({serverQueryMs}ms query) + WebP photos
                    </div>
                  </dd>
                </div>
                <div className="py-3">
                  <dt className="text-xs font-medium text-slate-400">On-Site Vehicle Search</dt>
                  <dd className="mt-1 space-y-1">
                    <div
                      className={
                        audit.hasOnSiteInventorySearch
                          ? "text-amber-300"
                          : "font-medium text-red-400"
                      }
                    >
                      Current:{" "}
                      {audit.hasOnSiteInventorySearch
                        ? "Legacy form (no live photo cards)"
                        : "Off-site DMS portal redirect"}
                    </div>
                    <div className="font-medium text-emerald-400">
                      Preview: Instant search across {yard.activeCount.toLocaleString()} vehicles
                    </div>
                  </dd>
                </div>
                <div className="pt-3">
                  <dt className="text-xs font-medium text-slate-400">Local SEO Schema (JSON-LD)</dt>
                  <dd className="mt-1 space-y-1">
                    <div
                      className={audit.hasJsonLd ? "text-emerald-400" : "font-medium text-red-400"}
                    >
                      Current: {audit.hasJsonLd ? "Present" : "Missing AutoPartsStore schema"}
                    </div>
                    <div className="font-medium text-emerald-400">
                      Preview: Built-in AutoPartsStore JSON-LD
                    </div>
                  </dd>
                </div>
              </dl>

              {/* Desktop side-by-side audit table */}
              <div className="hidden overflow-x-auto sm:block">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-slate-700 text-xs text-slate-400">
                    <tr>
                      <th className="px-3.5 py-2.5 font-medium">
                        Audited Check ({audit.auditedAt})
                      </th>
                      <th className="px-3.5 py-2.5 font-medium">
                        Current Site (
                        {audit.currentSiteUrl.replace(/^https?:\/\//u, "").replace(/\/$/u, "")})
                      </th>
                      <th className="px-3.5 py-2.5 font-medium">This Edge Preview</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800 tabular-nums">
                    <tr>
                      <td className="px-3.5 py-2.5 text-slate-300">HTTPS &amp; TLS Security</td>
                      <td className="px-3.5 py-2.5">
                        {audit.httpsWorks ? (
                          <span className="text-emerald-400">HTTPS enabled</span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 font-medium text-red-400">
                            <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0" />
                            Broken HTTPS (plain HTTP only)
                          </span>
                        )}
                      </td>
                      <td className="px-3.5 py-2.5 font-medium text-emerald-400">
                        <span className="inline-flex items-center gap-1.5">
                          <Check aria-hidden="true" className="size-3.5 shrink-0" />
                          Auto-renewed HTTPS + HSTS
                        </span>
                      </td>
                    </tr>
                    <tr>
                      <td className="px-3.5 py-2.5 text-slate-300">Mobile Viewport &amp; UX</td>
                      <td className="px-3.5 py-2.5">
                        {audit.hasMobileViewport ? (
                          <span className="text-amber-300">{audit.stack}</span>
                        ) : (
                          <span className="font-medium text-red-400">
                            Missing responsive viewport ({audit.stack})
                          </span>
                        )}
                      </td>
                      <td className="px-3.5 py-2.5 font-medium text-emerald-400">
                        Mobile-first responsive layout
                      </td>
                    </tr>
                    <tr>
                      <td className="px-3.5 py-2.5 text-slate-300">Mobile Load &amp; Payload</td>
                      <td className="px-3.5 py-2.5 text-slate-200">
                        {formatDurationMs(audit.mobileLoadMs)} load,{" "}
                        {formatTransferKB(audit.transferKB)} ({audit.requestCount} requests
                        {audit.failedRequests > 0 ? `, ${audit.failedRequests} failed` : ""})
                      </td>
                      <td className="px-3.5 py-2.5 font-medium text-emerald-400">
                        Cloudflare edge SSR ({serverQueryMs}ms DB query) + WebP photos
                      </td>
                    </tr>
                    <tr>
                      <td className="px-3.5 py-2.5 text-slate-300">On-Site Vehicle Search</td>
                      <td className="px-3.5 py-2.5">
                        {audit.hasOnSiteInventorySearch ? (
                          <span className="text-amber-300">Legacy form (no live photo cards)</span>
                        ) : (
                          <span className="font-medium text-red-400">
                            Off-site DMS portal redirect
                          </span>
                        )}
                      </td>
                      <td className="px-3.5 py-2.5 font-medium text-emerald-400">
                        Instant on-site search across {yard.activeCount.toLocaleString()} vehicles
                      </td>
                    </tr>
                    <tr>
                      <td className="px-3.5 py-2.5 text-slate-300">Local SEO Schema (JSON-LD)</td>
                      <td className="px-3.5 py-2.5">
                        {audit.hasJsonLd ? (
                          <span className="text-emerald-400">Present</span>
                        ) : (
                          <span className="font-medium text-red-400">
                            Missing AutoPartsStore schema
                          </span>
                        )}
                      </td>
                      <td className="px-3.5 py-2.5 font-medium text-emerald-400">
                        Built-in AutoPartsStore JSON-LD
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            <div className="flex flex-col justify-between gap-4 border border-slate-700 bg-slate-950/60 p-4">
              <div className="space-y-2.5">
                <p className="text-xs font-semibold text-orange-400">
                  Optional Add-On: Yard OS Intake App
                </p>
                <p className="text-pretty text-sm text-slate-200">
                  Keep your current DMS feed, or add our 15-second phone VIN barcode check-in app to
                  snap donor photos and row numbers straight from the lot. Every check-in updates
                  both your website and Junkyard Index at once.
                </p>
              </div>
              <ul className="space-y-1.5 border-t border-slate-800 pt-3 text-xs text-slate-300">
                <li className="flex items-start gap-2">
                  <ShieldCheck
                    aria-hidden="true"
                    className="mt-0.5 size-3.5 shrink-0 text-emerald-400"
                  />
                  <span>Zero DMS disruption: works alongside {sourceFeedLabel(yard.source)}</span>
                </li>
                <li className="flex items-start gap-2">
                  <Zap aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-emerald-400" />
                  <span>Runs on your own custom domain with automatic SSL</span>
                </li>
              </ul>
              <a
                href="/yard-os/demo"
                className="inline-flex min-h-9 items-center justify-center gap-1.5 border border-slate-600 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-100 hover:bg-slate-700"
              >
                <Smartphone aria-hidden="true" className="size-3.5 text-orange-400" />
                Try 15-second VIN check-in demo
              </a>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function ClaimSiteModal({
  yard,
  onClose,
}: {
  readonly yard: YardPreviewReady["yard"];
  readonly onClose: () => void;
}) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="claim-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4"
    >
      <div className="w-full max-w-lg border border-slate-300 bg-white p-6 text-slate-900">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-xs font-semibold text-orange-700">
              Preview Mode: Live Checkout Paused
            </p>
            <h2
              id="claim-modal-title"
              className="mt-1 text-balance text-xl font-bold text-slate-900"
            >
              Launch this website on {yard.name}&apos;s domain
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close upgrade preview dialog"
            className="inline-flex size-9 items-center justify-center border border-slate-300 text-slate-600 hover:bg-slate-100"
          >
            <X aria-hidden="true" className="size-4" />
          </button>
        </div>

        <p className="mt-3 text-pretty text-sm text-slate-600">
          This is a private concept preview prepared by Junkyard Index. Self-serve billing is not
          activated yet; reply to our email or book a 5-minute setup call to customize colors,
          hours, policies, and connect your domain.
        </p>

        <div className="mt-4 space-y-2.5 border border-slate-200 bg-slate-50 p-4 text-sm">
          <div className="flex items-baseline justify-between gap-2">
            <span className="font-semibold text-slate-900">Hosted Inventory Website</span>
            <span className="font-bold text-slate-900 tabular-nums">$79/mo (planned)</span>
          </div>
          <ul className="space-y-1.5 text-xs text-slate-700">
            <li className="flex items-center gap-2">
              <Check aria-hidden="true" className="size-3.5 shrink-0 text-emerald-700" />
              <span>Automatic daily sync from your {sourceFeedLabel(yard.source)}</span>
            </li>
            <li className="flex items-center gap-2">
              <Check aria-hidden="true" className="size-3.5 shrink-0 text-emerald-700" />
              <span>Cloudflare global edge hosting, automatic HTTPS, mobile-first search</span>
            </li>
            <li className="flex items-center gap-2">
              <Check aria-hidden="true" className="size-3.5 shrink-0 text-emerald-700" />
              <span>Local SEO structured data (AutoPartsStore JSON-LD) and Google Maps links</span>
            </li>
            <li className="flex items-center gap-2">
              <Check aria-hidden="true" className="size-3.5 shrink-0 text-emerald-700" />
              <span>
                Optional Yard OS add-on: 15-second mobile VIN check-in &amp; photo capture
              </span>
            </li>
          </ul>
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
          <span className="text-xs text-slate-500">
            No contracts. Cancel anytime. Keep your domain and DMS.
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <a
              href="/yard-os/demo"
              className="inline-flex min-h-10 items-center gap-1.5 border border-slate-300 bg-slate-50 px-3.5 py-2 text-sm font-medium text-slate-800 hover:bg-slate-100"
            >
              <Smartphone aria-hidden="true" className="size-4 text-orange-700" />
              Try Yard OS demo
            </a>
            <button
              type="button"
              onClick={onClose}
              className="min-h-10 border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Keep exploring preview
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function PreviewVehicleCard({
  vehicle,
  phone,
  priority,
}: {
  readonly vehicle: YardPreviewVehicle;
  readonly phone: string | null;
  readonly priority: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const title = `${vehicle.year} ${vehicle.make} ${VehicleName.display(vehicle.model)}`;

  const locationParts = [
    vehicle.row && !/^0+$/u.test(vehicle.row) ? `Row ${vehicle.row}` : null,
    vehicle.section ? `Sec ${vehicle.section}` : null,
    vehicle.space ? `Space ${vehicle.space}` : null,
  ].filter(Boolean);

  const specs = [vehicle.trim, vehicle.engine, vehicle.transmission, vehicle.color].filter(Boolean);

  async function handleCopyVin() {
    try {
      await navigator.clipboard.writeText(vehicle.vin);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }

  return (
    <article className="flex flex-col overflow-hidden border border-slate-300 bg-white">
      <VehiclePhoto
        imageUrl={vehicle.imageUrl}
        title={title}
        stockNumber={vehicle.stockNumber}
        priority={priority}
      />

      <div className="flex flex-1 flex-col justify-between gap-3 p-4">
        <div className="space-y-2">
          <div className="flex items-start justify-between gap-2">
            <h3 className="text-balance text-base leading-snug font-semibold text-slate-900">
              {title}
            </h3>
            {locationParts.length > 0 && (
              <span className="shrink-0 bg-slate-900 px-2 py-0.5 text-xs font-medium text-white tabular-nums">
                {locationParts.join(" / ")}
              </span>
            )}
          </div>

          {specs.length > 0 && (
            <p className="line-clamp-2 text-xs text-slate-600">{specs.join(" / ")}</p>
          )}

          <div className="space-y-1 border-t border-slate-200 pt-2 text-xs text-slate-600 tabular-nums">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate">
                VIN <span className="font-mono text-slate-800 select-all">{vehicle.vin}</span>
              </span>
              <button
                type="button"
                onClick={handleCopyVin}
                aria-label={`Copy VIN ${vehicle.vin}`}
                className="inline-flex shrink-0 items-center gap-1 border border-slate-300 px-1.5 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
              >
                <Copy aria-hidden="true" className="size-3" />
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
            <div className="text-slate-500">Listed {formatArrivalDate(vehicle.addedAt)}</div>
          </div>
        </div>

        <div className="flex items-center gap-2 pt-1">
          {phone && (
            <a
              href={formatPhoneHref(phone)}
              className="inline-flex min-h-9 flex-1 items-center justify-center gap-1.5 bg-orange-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-orange-800"
            >
              <Phone aria-hidden="true" className="size-3.5" />
              Call about parts
            </a>
          )}
          {vehicle.detailsUrl && /^https?:\/\//iu.test(vehicle.detailsUrl) && (
            <a
              href={vehicle.detailsUrl}
              target="_blank"
              rel="noopener noreferrer nofollow"
              className="inline-flex min-h-9 items-center justify-center gap-1 border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Details
              <ExternalLink aria-hidden="true" className="size-3" />
            </a>
          )}
        </div>
      </div>
    </article>
  );
}

export function YardPreviewPage({ initialData }: { readonly initialData: YardPreviewPayload }) {
  if (initialData.kind === "not-found") {
    return (
      <main className="mx-auto flex min-h-dvh max-w-2xl flex-col items-center justify-center px-6 py-16 text-center">
        <h1 className="text-balance text-2xl font-bold text-slate-900">Yard preview not found</h1>
        <p className="mt-2 text-pretty text-sm text-slate-600">
          This preview link does not match an active yard in Junkyard Index. Check the URL or browse
          indexed salvage yards instead.
        </p>
        <a
          href="/junkyards"
          className="mt-6 inline-flex min-h-10 items-center bg-slate-900 px-5 py-2 text-sm font-semibold text-white hover:bg-slate-800"
        >
          Browse indexed yards
        </a>
      </main>
    );
  }

  return <YardPreviewExperience initialData={initialData} />;
}

function YardPreviewExperience({ initialData }: { readonly initialData: YardPreviewReady }) {
  const [data, setData] = useState<YardPreviewReady>(initialData);
  const [auditOpen, setAuditOpen] = useState<boolean>(false);
  const [claimOpen, setClaimOpen] = useState<boolean>(false);

  const [query, setQuery] = useState("");
  const [selectedMake, setSelectedMake] = useState("");
  const [photosOnly, setPhotosOnly] = useState(false);
  const [sort, setSort] = useState<"newest" | "year_desc" | "year_asc">("newest");
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const isFirstRender = useRef(true);

  useEffect(() => {
    setData(initialData);
    setAuditOpen(false);
    setQuery("");
    setSelectedMake("");
    setPhotosOnly(false);
    setSort("newest");
    isFirstRender.current = true;
  }, [initialData]);

  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;

      return;
    }

    const controller = new AbortController();

    const timer = setTimeout(async () => {
      setLoading(true);
      setFetchError(null);

      try {
        const params = new URLSearchParams();

        if (query.trim()) params.set("q", query.trim());

        if (selectedMake) params.set("make", selectedMake);

        if (photosOnly) params.set("photosOnly", "1");

        if (sort !== "newest") params.set("sort", sort);

        const qs = params.toString();

        const res = await fetch(
          `/api/yard-preview/${encodeURIComponent(initialData.yard.slug)}${qs ? `?${qs}` : ""}`,
          { signal: controller.signal, cache: "no-store" },
        );

        if (!res.ok) {
          setFetchError("Could not refresh inventory. Showing previous vehicles.");

          return;
        }

        const decoded = decodePayload(await res.json());

        if (Option.isSome(decoded) && decoded.value.kind === "ready") {
          setData(decoded.value);
        }
      } catch (err) {
        if (!(err instanceof DOMException && err.name === "AbortError")) {
          setFetchError("Network error while filtering inventory. Try again.");
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 180);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, selectedMake, photosOnly, sort, initialData.yard.slug]);

  const { yard, audit, topMakes, vehicles, matchedCount, serverQueryMs } = data;
  const hasActiveFilters = Boolean(query.trim() || selectedMake || photosOnly || sort !== "newest");

  function clearFilters() {
    setQuery("");
    setSelectedMake("");
    setPhotosOnly(false);
    setSort("newest");
  }

  return (
    <div className="min-h-dvh bg-[#F7F8FA] text-slate-900">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: buildLocalBusinessSchema(data) }}
      />

      {/* Compact Owner Concept Strip */}
      <aside
        aria-label="Website redesign preview controls"
        className="sticky top-0 z-40 border-b border-slate-800 bg-[#0B1220] text-slate-100"
      >
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2 px-4 py-2.5 sm:px-6">
          <div className="flex min-w-0 items-center gap-2.5 text-xs sm:text-sm">
            <span className="shrink-0 bg-orange-700 px-2 py-0.5 text-xs font-semibold text-white">
              Preview
            </span>
            <span className="truncate text-slate-200">
              Private redesign concept for{" "}
              <strong className="font-semibold text-white">{yard.name}</strong>
              {audit && (
                <span className="hidden text-slate-400 md:inline">
                  {" "}
                  ({audit.httpsWorks ? formatDurationMs(audit.mobileLoadMs) : "Plain HTTP"} current
                  site vs {serverQueryMs}ms edge preview)
                </span>
              )}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setAuditOpen((open) => !open)}
              aria-expanded={auditOpen}
              className="inline-flex min-h-8 items-center gap-1 border border-slate-600 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-100 hover:bg-slate-700"
            >
              {audit ? "Audit Scorecard" : "Preview Info"}
              {auditOpen ? (
                <ChevronUp aria-hidden="true" className="size-3.5" />
              ) : (
                <ChevronDown aria-hidden="true" className="size-3.5" />
              )}
            </button>
            <button
              type="button"
              onClick={() => setClaimOpen(true)}
              className="inline-flex min-h-8 items-center bg-orange-700 px-3 py-1 text-xs font-semibold text-white hover:bg-orange-600"
            >
              Claim site ($79/mo)
            </button>
          </div>
        </div>
      </aside>

      {auditOpen && (
        <AuditComparisonPanel
          audit={audit}
          yard={yard}
          serverQueryMs={serverQueryMs}
          onOpenClaim={() => setClaimOpen(true)}
        />
      )}

      {/* Branded Yard Website Header */}
      <header className="border-b border-slate-300 bg-white">
        <div className="mx-auto flex max-w-7xl flex-col gap-4 px-4 py-5 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-balance text-2xl font-bold text-slate-900 sm:text-3xl">
                {yard.name}
              </h1>
              {yard.service && (
                <span className="border border-slate-300 bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700">
                  {yard.service}
                </span>
              )}
            </div>
            <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-slate-600">
              <span className="inline-flex items-center gap-1">
                <MapPin aria-hidden="true" className="size-4 shrink-0 text-slate-500" />
                {[yard.address, `${yard.city}, ${yard.state}`, yard.postalCode]
                  .filter(Boolean)
                  .join(" ")}
              </span>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {yard.phone && (
              <a
                href={formatPhoneHref(yard.phone)}
                className="inline-flex min-h-11 items-center gap-2 bg-orange-700 px-4 py-2 text-sm font-semibold text-white tabular-nums hover:bg-orange-800"
              >
                <Phone aria-hidden="true" className="size-4" />
                {yard.phone}
              </a>
            )}
            <a
              href={yard.mapsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-11 items-center gap-1.5 border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50"
            >
              <MapPin aria-hidden="true" className="size-4 text-slate-600" />
              Directions
            </a>
          </div>
        </div>
      </header>

      {/* Main Live Search & Inventory Surface */}
      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6 sm:py-8">
        <section
          aria-label="Search live yard inventory"
          className="border border-slate-300 bg-white p-4 sm:p-6"
        >
          <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between">
            <h2 className="text-balance text-lg font-semibold text-slate-900">
              Search {yard.activeCount.toLocaleString()} live vehicles in {yard.city}, {yard.state}
            </h2>
            <p className="text-xs text-slate-500 tabular-nums">
              {yard.photoCount.toLocaleString()} vehicles with photos, synced from{" "}
              {sourceFeedLabel(yard.source)}
            </p>
          </div>

          <div className="mt-4 grid gap-3 md:grid-cols-[minmax(0,1fr)_auto_auto]">
            <label className="relative block">
              <span className="sr-only">
                Search by year, make, model, engine, stock number, or VIN
              </span>
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-slate-400"
              />
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search year, make, model, VIN, or stock # (e.g. 2016 F-150 or Civic)..."
                className="min-h-11 w-full border border-slate-300 bg-white py-2 pr-3 pl-9 text-sm text-slate-900 placeholder:text-slate-400 focus:border-orange-700 focus:outline-none"
              />
            </label>

            <label className="flex min-h-11 cursor-pointer items-center gap-2 border border-slate-300 bg-slate-50 px-3 text-sm font-medium text-slate-800">
              <input
                type="checkbox"
                checked={photosOnly}
                onChange={(event) => setPhotosOnly(event.target.checked)}
                className="size-4 accent-orange-700"
              />
              <Camera aria-hidden="true" className="size-4 text-slate-600" />
              <span>Photos only</span>
            </label>

            <label className="flex items-center gap-2">
              <span className="sr-only">Sort vehicles</span>
              <select
                value={sort}
                onChange={(event) => {
                  const val = event.target.value;

                  if (val === "newest" || val === "year_desc" || val === "year_asc") {
                    setSort(val);
                  }
                }}
                className="min-h-11 border border-slate-300 bg-white px-3 text-sm font-medium text-slate-800 focus:border-orange-700 focus:outline-none"
              >
                <option value="newest">Sort: Newest arrivals</option>
                <option value="year_desc">Sort: Vehicle year (newest)</option>
                <option value="year_asc">Sort: Vehicle year (oldest)</option>
              </select>
            </label>
          </div>

          {topMakes.length > 0 && (
            <div
              className="mt-4 flex flex-wrap items-center gap-1.5"
              role="group"
              aria-label="Filter by make"
            >
              <button
                type="button"
                onClick={() => setSelectedMake("")}
                aria-pressed={selectedMake === ""}
                className={
                  "min-h-8 border px-2.5 py-1 text-xs font-medium tabular-nums " +
                  (selectedMake === ""
                    ? "border-orange-700 bg-orange-700 text-white"
                    : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100")
                }
              >
                All makes ({yard.activeCount.toLocaleString()})
              </button>
              {topMakes.map((entry) => {
                const active = selectedMake.toLowerCase() === entry.make.toLowerCase();

                return (
                  <button
                    key={entry.make}
                    type="button"
                    onClick={() => setSelectedMake(active ? "" : entry.make)}
                    aria-pressed={active}
                    className={
                      "min-h-8 border px-2.5 py-1 text-xs font-medium tabular-nums " +
                      (active
                        ? "border-orange-700 bg-orange-700 text-white"
                        : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100")
                    }
                  >
                    {entry.make} ({entry.count.toLocaleString()})
                  </button>
                );
              })}
            </div>
          )}

          {fetchError && (
            <p role="alert" className="mt-3 text-xs font-medium text-red-700">
              {fetchError}
            </p>
          )}
        </section>

        {/* Result summary bar */}
        <div className="mt-6 flex flex-wrap items-center justify-between gap-2 text-sm text-slate-600 tabular-nums">
          <p>
            {loading ? (
              <span>Searching live yard inventory...</span>
            ) : (
              <>
                Showing <strong className="font-semibold text-slate-900">{vehicles.length}</strong>{" "}
                of{" "}
                <strong className="font-semibold text-slate-900">
                  {matchedCount.toLocaleString()}
                </strong>{" "}
                matching vehicles
                {selectedMake ? ` for ${selectedMake}` : ""}
              </>
            )}
          </p>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={clearFilters}
              className="text-xs font-semibold text-orange-700 underline underline-offset-2 hover:text-orange-800"
            >
              Clear all filters
            </button>
          )}
        </div>

        {/* Inventory Grid */}
        {vehicles.length === 0 ? (
          <div className="mt-4 border border-slate-300 bg-white px-6 py-12 text-center">
            <h3 className="text-balance text-base font-semibold text-slate-900">
              No vehicles match that filter
            </h3>
            <p className="mt-1 text-pretty text-sm text-slate-600">
              Try a broader model name, remove the make filter, or call the yard to ask about fresh
              arrivals not yet checked in.
            </p>
            <button
              type="button"
              onClick={clearFilters}
              className="mt-4 inline-flex min-h-10 items-center bg-orange-700 px-4 py-2 text-sm font-semibold text-white hover:bg-orange-800"
            >
              Reset filters
            </button>
          </div>
        ) : (
          <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {vehicles.map((vehicle, index) => (
              <PreviewVehicleCard
                key={vehicle.vin}
                vehicle={vehicle}
                phone={yard.phone}
                priority={index < 3}
              />
            ))}
          </div>
        )}

        {/* Yard Location & Ownership Info Section */}
        <section
          aria-label="Yard location and feed details"
          className="mt-10 grid gap-4 border border-slate-300 bg-white p-5 sm:grid-cols-3 sm:p-6"
        >
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Visit {yard.name}</h2>
            <p className="mt-1.5 text-sm text-slate-600">
              {[yard.address, `${yard.city}, ${yard.state}`, yard.postalCode]
                .filter(Boolean)
                .join(", ")}
            </p>
            <div className="mt-3 flex flex-wrap gap-3 text-xs font-semibold">
              <a
                href={yard.mapsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-orange-700 underline underline-offset-2"
              >
                Google Maps
              </a>
              <a
                href={yard.appleMapsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-slate-700 underline underline-offset-2"
              >
                Apple Maps
              </a>
            </div>
          </div>

          <div>
            <h2 className="text-sm font-semibold text-slate-900">Inventory &amp; Photos</h2>
            <p className="mt-1.5 text-pretty text-sm text-slate-600 tabular-nums">
              {yard.activeCount.toLocaleString()} active donor vehicles currently tracked (
              {yard.photoCount.toLocaleString()} with photos) via {sourceFeedLabel(yard.source)}.
            </p>
          </div>

          <div>
            <h2 className="text-sm font-semibold text-slate-900">Mobile Check-In Ready</h2>
            <p className="mt-1.5 text-pretty text-sm text-slate-600">
              <span className="inline-flex items-center gap-1 font-medium text-slate-800">
                <Smartphone aria-hidden="true" className="size-3.5 text-orange-700" />
                Works with Yard OS:
              </span>{" "}
              add 15-second phone VIN barcode check-in to publish fresh arrivals and lot rows
              instantly.
            </p>
            <div className="mt-3 text-xs font-semibold">
              <a
                href="/yard-os/demo"
                className="text-orange-700 underline underline-offset-2 hover:text-orange-800"
              >
                Try live phone check-in demo
              </a>
            </div>
          </div>
        </section>
      </main>

      <footer className="mt-8 border-t border-slate-300 bg-white">
        <div className="mx-auto flex max-w-7xl flex-col gap-2 px-4 py-6 text-xs text-slate-500 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <p className="text-pretty">
            Private website redesign concept prepared for the owners of {yard.name} by Junkyard
            Index. Not indexed by search engines. All business names belong to their respective
            owners.
          </p>
          <a
            href={yard.jyiPath}
            className="shrink-0 font-medium text-slate-700 underline underline-offset-2 hover:text-slate-900"
          >
            View public Junkyard Index listing
          </a>
        </div>
      </footer>

      {claimOpen && <ClaimSiteModal yard={yard} onClose={() => setClaimOpen(false)} />}
    </div>
  );
}
