import {
  YardOsVin,
  YardOsVinDecodeError,
  YardOsVinDecodeResult,
} from "@junkyard-index/hosted-cloud-web/yard-os";
import { Option, Schema } from "effect";
import {
  AlertCircle,
  ArrowLeft,
  Camera,
  Check,
  CheckCircle2,
  ClipboardList,
  CloudOff,
  Globe,
  Loader2,
  Minus,
  Plus,
  RefreshCw,
  ScanBarcode,
  Sparkles,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BarcodeScanner } from "./barcode-scanner.tsx";
import { LotManager } from "./lot-manager.tsx";
import { compressDonorPhoto, formatKilobytes } from "./photo-compress.ts";
import {
  COLOR_OPTIONS,
  createInitialSandbox,
  findPreset,
  loadSandbox,
  matchSimulatedBuyerAlerts,
  SAMPLE_VINS,
  saveSandbox,
  stepRowNumber,
  YARD_PRESETS,
  type StoredSandbox,
  type YardPhoto,
  type YardPresetId,
  type YardVehicle,
} from "./sandbox-state.ts";
import { StorefrontPreview } from "./storefront-preview.tsx";
import "./yard-os.css";

const decodeApiSuccess = Schema.decodeUnknownOption(YardOsVinDecodeResult);
const decodeApiError = Schema.decodeUnknownOption(YardOsVinDecodeError);

type ActiveTab = "checkin" | "lot" | "preview";

type DecodeState =
  | { readonly kind: "idle" }
  | { readonly kind: "decoding"; readonly vin: string }
  | { readonly kind: "decoded"; readonly result: YardOsVinDecodeResult }
  | { readonly kind: "error"; readonly message: string };

interface PublishReceipt {
  readonly vehicle: YardVehicle;
  readonly queuedOffline: boolean;
  readonly matchedBuyersTotal: number;
}

interface EditableSpecs {
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly trim: string;
  readonly engine: string;
  readonly transmission: string;
  readonly driveType: string;
}

const EMPTY_SPECS: EditableSpecs = {
  year: "",
  make: "",
  model: "",
  trim: "",
  engine: "",
  transmission: "",
  driveType: "",
};

function decodeSourceLabel(source: YardOsVinDecodeResult["source"]): string {
  switch (source) {
    case "cache_plus_vpic":
      return "JYI Cache + vPIC";
    case "vpic_live":
      return "NHTSA vPIC Live";
    case "cache_only":
      return "JYI VIN Cache";
  }
}

export interface YardOsDemoProps {
  readonly initialPreset: YardPresetId;
}

export function YardOsDemo({ initialPreset }: YardOsDemoProps) {
  const [sandbox, setSandbox] = useState<StoredSandbox>(() => createInitialSandbox(initialPreset));
  const [hydrated, setHydrated] = useState(false);
  const [tab, setTab] = useState<ActiveTab>("checkin");
  const [scannerOpen, setScannerOpen] = useState(false);
  const [browserOnline, setBrowserOnline] = useState(true);
  const [simulateOffline, setSimulateOffline] = useState(false);

  // Check-in form state
  const [vinInput, setVinInput] = useState("");
  const [decodeState, setDecodeState] = useState<DecodeState>({ kind: "idle" });
  const [specs, setSpecs] = useState<EditableSpecs>(EMPTY_SPECS);
  const [manualOpen, setManualOpen] = useState(false);
  const [photos, setPhotos] = useState<YardPhoto[]>([]);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [section, setSection] = useState(sandbox.lastSection);
  const [row, setRow] = useState(sandbox.lastRow);
  const [color, setColor] = useState("");
  const [stockNumber, setStockNumber] = useState("");
  const [conditionNotes, setConditionNotes] = useState("");
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<PublishReceipt | null>(null);
  const [latestPublishedId, setLatestPublishedId] = useState<string | null>(null);
  const [editingYardName, setEditingYardName] = useState(false);

  // Check-in elapsed timer
  const [intakeStartedAt, setIntakeStartedAt] = useState<number | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const decodeAbortRef = useRef<AbortController | null>(null);
  const lastDecodedVinRef = useRef<string>("");

  const isOffline = simulateOffline || !browserOnline;
  const preset = useMemo(() => findPreset(sandbox.presetId), [sandbox.presetId]);

  const yardName =
    sandbox.presetId === "custom-yard"
      ? sandbox.customYardName.trim() || "Custom Salvage Yard"
      : preset.name;

  const yardCity =
    sandbox.presetId === "custom-yard" ? sandbox.customYardCity.trim() || "Joliet" : preset.city;

  const yardState =
    sandbox.presetId === "custom-yard" ? sandbox.customYardState.trim() || "IL" : preset.state;

  // Hydrate persisted sandbox on client
  useEffect(() => {
    const loaded = loadSandbox(initialPreset);
    setSandbox(loaded);
    setSection(loaded.lastSection);
    setRow(loaded.lastRow);
    setBrowserOnline(navigator.onLine);
    setHydrated(true);

    const onOnline = () => setBrowserOnline(true);
    const onOffline = () => setBrowserOnline(false);

    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);

    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [initialPreset]);

  // Persist sandbox changes
  useEffect(() => {
    if (!hydrated) return;

    saveSandbox(sandbox);
  }, [hydrated, sandbox]);

  // Tick elapsed timer while checking in a car
  useEffect(() => {
    if (intakeStartedAt === null) {
      setElapsedMs(0);

      return;
    }

    const id = window.setInterval(() => {
      setElapsedMs(Date.now() - intakeStartedAt);
    }, 100);

    return () => window.clearInterval(id);
  }, [intakeStartedAt]);

  const flushOfflineQueue = useCallback(() => {
    const now = Date.now();

    setSandbox((prev) => {
      let changed = false;
      let newestId: string | null = null;

      const vehicles = prev.vehicles.map((vehicle) => {
        if (vehicle.status !== "queued_offline") return vehicle;

        changed = true;
        newestId = vehicle.id;

        return {
          ...vehicle,
          status: "published" as const,
          publishedAt: now,
        };
      });

      if (!changed) return prev;

      if (newestId) setLatestPublishedId(newestId);

      return { ...prev, vehicles };
    });
  }, []);

  // Auto-flush offline queue when connectivity returns
  useEffect(() => {
    if (!hydrated || isOffline) return;

    const hasQueued = sandbox.vehicles.some((vehicle) => vehicle.status === "queued_offline");

    if (hasQueued) flushOfflineQueue();
  }, [hydrated, isOffline, sandbox.vehicles, flushOfflineQueue]);

  const runVinDecode = useCallback(
    async (normalizedVin: string) => {
      if (!YardOsVin.isValidFormat(normalizedVin)) return;

      decodeAbortRef.current?.abort();
      const controller = new AbortController();
      decodeAbortRef.current = controller;
      lastDecodedVinRef.current = normalizedVin;

      if (isOffline) {
        const inferredYear = YardOsVin.inferModelYear(normalizedVin);
        setDecodeState({
          kind: "error",
          message:
            "Offline mode active. VIN decode is skipped while offline; enter Make & Model manually and it will queue locally until signal returns.",
        });
        setManualOpen(true);
        setSpecs((prev) => ({
          ...prev,
          year: inferredYear ? String(inferredYear) : prev.year,
        }));

        return;
      }

      setDecodeState({ kind: "decoding", vin: normalizedVin });
      setSubmitError(null);

      try {
        const response = await fetch(
          `/api/yard-os/vin-decode?vin=${encodeURIComponent(normalizedVin)}`,
          {
            method: "GET",
            cache: "no-store",
            signal: controller.signal,
          },
        );

        const raw: unknown = await response.json().catch(() => null);

        if (controller.signal.aborted) return;

        if (response.ok) {
          const decoded = decodeApiSuccess(raw);

          if (Option.isSome(decoded)) {
            const result = decoded.value;
            setDecodeState({ kind: "decoded", result });
            setSpecs({
              year: String(result.year),
              make: result.make,
              model: result.model,
              trim: result.trim ?? "",
              engine: result.engine ?? "",
              transmission: result.transmission ?? "",
              driveType: result.driveType ?? "",
            });
            setManualOpen(false);

            return;
          }
        }

        const err = decodeApiError(raw);
        setDecodeState({
          kind: "error",
          message: Option.isSome(err)
            ? err.value.error
            : "Could not decode this VIN right now. Enter Year, Make, and Model manually below.",
        });
        const inferredYear = YardOsVin.inferModelYear(normalizedVin);
        setSpecs((prev) => ({
          ...prev,
          year: inferredYear ? String(inferredYear) : prev.year,
        }));
        setManualOpen(true);
      } catch {
        if (controller.signal.aborted) return;

        setDecodeState({
          kind: "error",
          message:
            "Network error while decoding VIN. Your draft is safe; retry or enter specs manually below.",
        });
        setManualOpen(true);
      }
    },
    [isOffline],
  );

  function handleVinChange(raw: string) {
    const cleaned = YardOsVin.normalize(raw).slice(0, 17);
    setVinInput(cleaned);
    setSubmitError(null);
    setReceipt(null);

    if (cleaned.length > 0 && intakeStartedAt === null) {
      setIntakeStartedAt(Date.now());
    }

    if (cleaned.length === 0) {
      decodeAbortRef.current?.abort();
      lastDecodedVinRef.current = "";
      setDecodeState({ kind: "idle" });
      setSpecs(EMPTY_SPECS);
      setIntakeStartedAt(null);

      return;
    }

    if (YardOsVin.isValidFormat(cleaned) && cleaned !== lastDecodedVinRef.current) {
      void runVinDecode(cleaned);
    } else if (!YardOsVin.isValidFormat(cleaned)) {
      lastDecodedVinRef.current = "";
      setDecodeState({ kind: "idle" });
    }
  }

  function handleSampleVin(sample: (typeof SAMPLE_VINS)[number]) {
    setReceipt(null);
    setSubmitError(null);
    setIntakeStartedAt(Date.now());
    setVinInput(sample.vin);
    setColor(sample.defaultColor);

    if (preset.sections.includes(sample.defaultSection)) {
      setSection(sample.defaultSection);
    }

    void runVinDecode(sample.vin);
  }

  const handleBarcodeDetected = useCallback(
    (detectedVin: string) => {
      setScannerOpen(false);
      setReceipt(null);
      setSubmitError(null);
      setIntakeStartedAt(Date.now());
      setVinInput(detectedVin);
      void runVinDecode(detectedVin);
    },
    [runVinDecode],
  );

  async function handlePhotoFiles(files: FileList | null) {
    if (!files || files.length === 0) return;

    const remaining = 4 - photos.length;

    if (remaining <= 0) return;

    setPhotoBusy(true);
    setPhotoError(null);

    const nextPhotos: YardPhoto[] = [];
    const batch = Array.from(files).slice(0, remaining);

    for (const file of batch) {
      try {
        const compressed = await compressDonorPhoto(file);
        nextPhotos.push(compressed);
      } catch {
        setPhotoError("One or more photos could not be compressed. Try taking a fresh photo.");
      }
    }

    if (nextPhotos.length > 0) {
      setPhotos((prev) => [...prev, ...nextPhotos].slice(0, 4));
    }

    setPhotoBusy(false);

    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  function resetCheckInForm(advanceRow: boolean) {
    decodeAbortRef.current?.abort();
    lastDecodedVinRef.current = "";
    setVinInput("");
    setDecodeState({ kind: "idle" });
    setSpecs(EMPTY_SPECS);
    setManualOpen(false);
    setPhotos([]);
    setPhotoError(null);
    setColor("");
    setStockNumber("");
    setConditionNotes("");
    setSubmitError(null);
    setIntakeStartedAt(null);

    if (advanceRow) {
      setRow((prev) => stepRowNumber(prev, 1));
    }
  }

  function handlePublish() {
    setSubmitError(null);

    const normalizedVin = YardOsVin.normalize(vinInput);

    if (!YardOsVin.isValidFormat(normalizedVin)) {
      setSubmitError("Scan or enter a complete 17-character VIN before publishing.");

      return;
    }

    const parsedYear = Number(specs.year.trim());
    const cleanedMake = specs.make.trim();
    const cleanedModel = specs.model.trim();
    const cleanedRow = row.trim();

    if (!Number.isInteger(parsedYear) || parsedYear < 1900 || parsedYear > 2100) {
      setSubmitError("Enter a valid 4-digit vehicle year.");
      setManualOpen(true);

      return;
    }

    if (!cleanedMake || !cleanedModel) {
      setSubmitError("Make and Model are required. Wait for VIN decode or fill them in manually.");
      setManualOpen(true);

      return;
    }

    if (!cleanedRow) {
      setSubmitError("Enter the Row # where this donor car sits on the lot.");

      return;
    }

    const now = Date.now();
    const durationMs = intakeStartedAt !== null ? Math.max(1000, now - intakeStartedAt) : null;
    const cleanedSection = section.trim() || preset.sections[0] || "Fresh Drop";

    const vehicle: YardVehicle = {
      id: `yard-${now}-${Math.random().toString(36).slice(2, 7)}`,
      vin: normalizedVin,
      year: parsedYear,
      make: cleanedMake,
      model: cleanedModel,
      trim: specs.trim.trim() || null,
      engine: specs.engine.trim() || null,
      transmission: specs.transmission.trim() || null,
      driveType: specs.driveType.trim() || null,
      bodyClass: decodeState.kind === "decoded" ? decodeState.result.bodyClass : null,
      color: color.trim() || null,
      stockNumber: stockNumber.trim() || null,
      section: cleanedSection,
      row: cleanedRow,
      conditionNotes: conditionNotes.trim() || null,
      photos,
      status: isOffline ? "queued_offline" : "published",
      decodeSource: decodeState.kind === "decoded" ? decodeState.result.source : "manual",
      checkInDurationMs: durationMs,
      createdAt: now,
      publishedAt: isOffline ? null : now,
      crushedAt: null,
    };

    setSandbox((prev) => {
      const deduped: YardVehicle[] = [];

      for (const existing of prev.vehicles) {
        if (existing.vin === normalizedVin && existing.status !== "crushed") continue;

        deduped.push(existing);
      }

      return {
        ...prev,
        lastSection: cleanedSection,
        lastRow: cleanedRow,
        vehicles: [vehicle, ...deduped],
      };
    });

    if (!isOffline) setLatestPublishedId(vehicle.id);

    const matchedAlerts = matchSimulatedBuyerAlerts(vehicle, yardName);
    let matchedBuyersTotal = 0;

    for (const item of matchedAlerts) matchedBuyersTotal += item.matchedBuyers;

    setReceipt({
      vehicle,
      queuedOffline: isOffline,
      matchedBuyersTotal,
    });

    resetCheckInForm(false);
  }

  function handlePresetChange(nextPresetId: YardPresetId) {
    const nextPreset = findPreset(nextPresetId);
    const nextSandbox = createInitialSandbox(nextPresetId);
    setSandbox((prev) => ({
      ...nextSandbox,
      customYardName: prev.customYardName,
      customYardCity: prev.customYardCity,
      customYardState: prev.customYardState,
    }));
    setSection(nextPreset.sections[0] ?? "Fresh Drop");
    setRow(nextSandbox.lastRow);
    setReceipt(null);
    setLatestPublishedId(null);
    setEditingYardName(nextPresetId === "custom-yard");
  }

  function handleCrushVehicle(vehicleId: string) {
    const now = Date.now();
    setSandbox((prev) => ({
      ...prev,
      vehicles: prev.vehicles.map((vehicle) =>
        vehicle.id === vehicleId
          ? { ...vehicle, status: "crushed" as const, crushedAt: now }
          : vehicle,
      ),
    }));
  }

  function handleRestoreVehicle(vehicleId: string) {
    const now = Date.now();
    setSandbox((prev) => ({
      ...prev,
      vehicles: prev.vehicles.map((vehicle) =>
        vehicle.id === vehicleId
          ? {
              ...vehicle,
              status: isOffline ? ("queued_offline" as const) : ("published" as const),
              publishedAt: isOffline ? null : now,
              crushedAt: null,
            }
          : vehicle,
      ),
    }));
  }

  function handleMoveRow(vehicleId: string, nextSection: string, nextRow: string) {
    setSandbox((prev) => ({
      ...prev,
      vehicles: prev.vehicles.map((vehicle) =>
        vehicle.id === vehicleId ? { ...vehicle, section: nextSection, row: nextRow } : vehicle,
      ),
    }));
  }

  const counts = useMemo(() => {
    let active = 0;
    let queued = 0;

    for (const vehicle of sandbox.vehicles) {
      if (vehicle.status === "published") active += 1;
      else if (vehicle.status === "queued_offline") queued += 1;
    }

    return { active, queued };
  }, [sandbox.vehicles]);

  const vinValid = YardOsVin.isValidFormat(vinInput);
  const vinCheckDigitOk = vinValid ? YardOsVin.hasValidCheckDigit(vinInput) : false;

  return (
    <div className="flex min-h-dvh flex-col bg-zinc-100 text-zinc-950 dark:bg-zinc-950 dark:text-zinc-50">
      {/* Compact industrial top bar */}
      <header className="sticky top-0 z-30 border-b-2 border-zinc-900 bg-zinc-950 text-zinc-50 dark:border-zinc-800">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-2 px-3 py-2.5 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <a
              href="/"
              aria-label="Back to Junkyard Index"
              className="yard-press flex size-9 shrink-0 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 text-zinc-200 hover:border-zinc-500"
            >
              <ArrowLeft className="size-4" aria-hidden="true" />
            </a>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="rounded bg-amber-500 px-1.5 py-0.5 font-mono text-[11px] font-bold text-zinc-950 uppercase">
                  Yard OS
                </span>
                <span className="font-mono text-[11px] text-zinc-400 uppercase">
                  Scan-to-Web Demo
                </span>
              </div>
              <div className="truncate text-sm font-bold text-white">
                {yardName}{" "}
                <span className="font-normal text-zinc-400">
                  · {yardCity}, {yardState}
                </span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* Offline simulator toggle */}
            <button
              type="button"
              onClick={() => setSimulateOffline((prev) => !prev)}
              className={`yard-press flex min-h-9 items-center gap-1.5 rounded-lg border px-2.5 font-mono text-xs font-semibold ${
                isOffline
                  ? "border-amber-400 bg-amber-500 text-zinc-950"
                  : "border-zinc-700 bg-zinc-900 text-emerald-400"
              }`}
              title="Toggle offline lot simulation"
            >
              {isOffline ? (
                <>
                  <WifiOff className="size-3.5" aria-hidden="true" />
                  <span>Offline{counts.queued > 0 ? ` (${counts.queued})` : ""}</span>
                </>
              ) : (
                <>
                  <Wifi className="size-3.5" aria-hidden="true" />
                  <span>Online</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={() => {
                handlePresetChange(sandbox.presetId);
                resetCheckInForm(false);
              }}
              aria-label="Reset demo sandbox"
              title="Reset demo sandbox"
              className="yard-press flex size-9 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 text-zinc-300"
            >
              <RefreshCw className="size-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Yard selector & desktop tab bar */}
        <div className="border-t border-zinc-800 bg-zinc-900/90">
          <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-2 px-3 py-2 sm:px-5">
            <div className="flex flex-wrap items-center gap-1.5">
              {YARD_PRESETS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handlePresetChange(item.id)}
                  className={`yard-press min-h-8 rounded-md px-2.5 text-xs font-semibold ${
                    sandbox.presetId === item.id
                      ? "bg-amber-500 text-zinc-950"
                      : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"
                  }`}
                >
                  {item.id === "custom-yard" ? "Custom Yard" : item.name}
                </button>
              ))}
            </div>

            {/* Desktop navigation tabs */}
            <nav aria-label="Yard OS workspace" className="hidden items-center gap-1 sm:flex">
              <button
                type="button"
                onClick={() => setTab("checkin")}
                className={`yard-press flex min-h-8 items-center gap-1.5 rounded-md px-3 text-xs font-semibold ${
                  tab === "checkin" ? "bg-white text-zinc-950" : "text-zinc-300 hover:bg-zinc-800"
                }`}
              >
                <ScanBarcode className="size-3.5" aria-hidden="true" />
                Check In
              </button>
              <button
                type="button"
                onClick={() => setTab("lot")}
                className={`yard-press flex min-h-8 items-center gap-1.5 rounded-md px-3 text-xs font-semibold tabular-nums ${
                  tab === "lot" ? "bg-white text-zinc-950" : "text-zinc-300 hover:bg-zinc-800"
                }`}
              >
                <ClipboardList className="size-3.5" aria-hidden="true" />
                Active Lot ({counts.active})
              </button>
              <button
                type="button"
                onClick={() => setTab("preview")}
                className={`yard-press flex min-h-8 items-center gap-1.5 rounded-md px-3 text-xs font-semibold ${
                  tab === "preview" ? "bg-white text-zinc-950" : "text-zinc-300 hover:bg-zinc-800"
                }`}
              >
                <Globe className="size-3.5" aria-hidden="true" />
                Live Site Preview
              </button>
            </nav>
          </div>
        </div>
      </header>

      {/* Main workspace */}
      <main className="mx-auto w-full max-w-4xl flex-1 px-3 pt-3 pb-28 sm:px-5 sm:pb-12">
        {/* Custom yard editor only when Custom Yard preset is selected */}
        {sandbox.presetId === "custom-yard" && (
          <div className="mb-3 rounded-xl border border-zinc-300 bg-white px-3.5 py-2.5 text-xs text-zinc-700 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-zinc-950 dark:text-white">
                {yardName} · {yardCity}, {yardState}
              </span>
              <button
                type="button"
                onClick={() => setEditingYardName((prev) => !prev)}
                className="font-semibold text-amber-700 underline underline-offset-2 dark:text-amber-400"
              >
                {editingYardName ? "Done" : "Edit yard details"}
              </button>
            </div>

            {editingYardName && (
              <div className="mt-2.5 grid gap-2 border-t border-zinc-200 pt-2.5 sm:grid-cols-4 dark:border-zinc-800">
                <label className="sm:col-span-2">
                  <span className="block text-[11px] font-semibold text-zinc-500 uppercase">
                    Yard Name
                  </span>
                  <input
                    type="text"
                    value={sandbox.customYardName}
                    onChange={(event) =>
                      setSandbox((prev) => ({ ...prev, customYardName: event.target.value }))
                    }
                    className="mt-1 min-h-10 w-full rounded-lg border border-zinc-300 bg-zinc-50 px-2.5 text-sm font-medium text-zinc-950 dark:border-zinc-700 dark:bg-zinc-950 dark:text-white"
                  />
                </label>
                <label>
                  <span className="block text-[11px] font-semibold text-zinc-500 uppercase">
                    City
                  </span>
                  <input
                    type="text"
                    value={sandbox.customYardCity}
                    onChange={(event) =>
                      setSandbox((prev) => ({ ...prev, customYardCity: event.target.value }))
                    }
                    className="mt-1 min-h-10 w-full rounded-lg border border-zinc-300 bg-zinc-50 px-2.5 text-sm font-medium text-zinc-950 dark:border-zinc-700 dark:bg-zinc-950 dark:text-white"
                  />
                </label>
                <label>
                  <span className="block text-[11px] font-semibold text-zinc-500 uppercase">
                    State
                  </span>
                  <input
                    type="text"
                    maxLength={2}
                    value={sandbox.customYardState}
                    onChange={(event) =>
                      setSandbox((prev) => ({
                        ...prev,
                        customYardState: event.target.value.toUpperCase(),
                      }))
                    }
                    className="mt-1 min-h-10 w-full rounded-lg border border-zinc-300 bg-zinc-50 px-2.5 font-mono text-sm font-bold text-zinc-950 uppercase dark:border-zinc-700 dark:bg-zinc-950 dark:text-white"
                  />
                </label>
              </div>
            )}
          </div>
        )}

        {/* Offline queue alert bar when queued items exist on Check-In tab */}
        {counts.queued > 0 && tab === "checkin" && (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border-2 border-amber-500 bg-amber-50 px-3.5 py-2.5 text-sm text-zinc-950 dark:bg-amber-950/40 dark:text-amber-100">
            <div className="flex items-center gap-2 font-medium">
              <CloudOff
                className="size-4 shrink-0 text-amber-600 dark:text-amber-400"
                aria-hidden="true"
              />
              <span>
                {counts.queued} {counts.queued === 1 ? "car" : "cars"} safely queued offline.
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                setSimulateOffline(false);
                flushOfflineQueue();
              }}
              className="yard-press min-h-9 rounded-lg bg-zinc-950 px-3 text-xs font-bold text-white dark:bg-amber-500 dark:text-zinc-950"
            >
              Reconnect &amp; Publish Queue
            </button>
          </div>
        )}

        {/* TAB 1: CHECK IN */}
        {tab === "checkin" && (
          <div className="space-y-4">
            {/* Instant Publish Receipt */}
            {receipt && (
              <section
                aria-live="polite"
                className="rounded-xl border-2 border-emerald-600 bg-emerald-50 p-4 text-zinc-950 dark:border-emerald-500 dark:bg-emerald-950/40 dark:text-emerald-50"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5">
                    <CheckCircle2
                      className="mt-0.5 size-5 shrink-0 text-emerald-600 dark:text-emerald-400"
                      aria-hidden="true"
                    />
                    <div>
                      <h2 className="text-base font-bold text-balance">
                        {receipt.queuedOffline
                          ? `Queued offline: ${receipt.vehicle.year} ${receipt.vehicle.make} ${receipt.vehicle.model}`
                          : `Published live: ${receipt.vehicle.year} ${receipt.vehicle.make} ${receipt.vehicle.model}`}
                      </h2>
                      <p className="mt-1 text-xs leading-relaxed text-zinc-700 dark:text-emerald-200">
                        Row {receipt.vehicle.row} ({receipt.vehicle.section})
                        {receipt.vehicle.checkInDurationMs !== null
                          ? ` · Checked in in ${(receipt.vehicle.checkInDurationMs / 1000).toFixed(1)}s`
                          : ""}
                        {!receipt.queuedOffline
                          ? ` · ${receipt.matchedBuyersTotal} simulated local buyer alerts matched`
                          : " · Saved safely in browser queue until signal returns"}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => setTab("preview")}
                    className="yard-press min-h-11 rounded-lg border-2 border-zinc-900 bg-white px-4 text-sm font-bold text-zinc-950 dark:border-emerald-400 dark:bg-zinc-900 dark:text-white"
                  >
                    View Live Storefront
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setReceipt(null);
                      setRow((prev) => stepRowNumber(prev, 1));
                    }}
                    className="yard-press min-h-11 rounded-lg bg-zinc-950 px-4 text-sm font-bold text-white dark:bg-emerald-500 dark:text-zinc-950"
                  >
                    Scan Next Car (Row {stepRowNumber(row, 1)})
                  </button>
                </div>
              </section>
            )}

            {/* STEP 1: VIN SCAN & DECODE */}
            <section className="rounded-2xl border-2 border-zinc-900 bg-white p-4 sm:p-5 dark:border-zinc-700 dark:bg-zinc-900">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="flex size-6 items-center justify-center rounded-full bg-zinc-950 font-mono text-xs font-bold text-amber-400 dark:bg-amber-500 dark:text-zinc-950">
                    1
                  </span>
                  <h1 className="text-base font-bold text-zinc-950 sm:text-lg dark:text-white">
                    Scan or Enter VIN
                  </h1>
                </div>
                <div className="font-mono text-xs font-semibold text-zinc-600 tabular-nums dark:text-zinc-400">
                  {intakeStartedAt !== null
                    ? `${(elapsedMs / 1000).toFixed(1)}s`
                    : `${vinInput.length}/17`}
                </div>
              </div>

              {/* Giant thumb-friendly barcode trigger */}
              <button
                type="button"
                onClick={() => setScannerOpen(true)}
                className="yard-press mt-3 flex min-h-14 w-full items-center justify-center gap-2.5 rounded-xl bg-amber-500 px-4 text-base font-bold text-zinc-950 hover:bg-amber-400"
              >
                <ScanBarcode className="size-6" aria-hidden="true" />
                <span>Scan VIN Barcode with Camera</span>
              </button>

              {/* Manual / paste VIN input */}
              <div className="mt-3">
                <label className="block">
                  <span className="sr-only">17-character VIN</span>
                  <div className="relative">
                    <input
                      type="text"
                      inputMode="text"
                      autoCapitalize="characters"
                      autoComplete="off"
                      autoCorrect="off"
                      spellCheck={false}
                      value={vinInput}
                      onChange={(event) => handleVinChange(event.target.value)}
                      placeholder="Type or paste 17-character VIN..."
                      className="min-h-13 w-full rounded-xl border-2 border-zinc-300 bg-zinc-50 pr-12 pl-3.5 font-mono text-base font-bold text-zinc-950 uppercase placeholder:font-sans placeholder:font-normal placeholder:normal-case placeholder:text-zinc-500 focus:border-zinc-950 focus:bg-white focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-white dark:focus:border-amber-400"
                    />
                    {vinInput.length > 0 && (
                      <button
                        type="button"
                        onClick={() => handleVinChange("")}
                        aria-label="Clear VIN"
                        className="absolute top-1/2 right-2 flex size-9 -translate-y-1/2 items-center justify-center rounded-lg text-zinc-500 hover:bg-zinc-200 dark:hover:bg-zinc-800"
                      >
                        <X className="size-4" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </label>

                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-mono text-zinc-600 tabular-nums dark:text-zinc-400">
                    {vinInput.length}/17 chars
                    {vinValid
                      ? vinCheckDigitOk
                        ? " · Check digit valid"
                        : " · Check digit warning"
                      : ""}
                  </span>
                  {vinValid && decodeState.kind !== "decoding" && (
                    <button
                      type="button"
                      onClick={() => void runVinDecode(vinInput)}
                      className="font-semibold text-amber-700 underline underline-offset-2 dark:text-amber-400"
                    >
                      Re-decode VIN
                    </button>
                  )}
                </div>
              </div>

              {/* 1-tap sample VIN chips for desktop / indoor demos */}
              <div className="mt-3 border-t border-zinc-200 pt-3 dark:border-zinc-800">
                <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-zinc-600 dark:text-zinc-400">
                  <Sparkles
                    className="size-3.5 text-amber-600 dark:text-amber-400"
                    aria-hidden="true"
                  />
                  <span>Quick 1-tap live VIN decode demos:</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {SAMPLE_VINS.map((sample) => (
                    <button
                      key={sample.vin}
                      type="button"
                      onClick={() => handleSampleVin(sample)}
                      className={`yard-press min-h-9 rounded-lg border px-2.5 text-xs font-semibold ${
                        vinInput === sample.vin
                          ? "border-zinc-950 bg-zinc-950 text-amber-400 dark:border-amber-400 dark:bg-amber-500 dark:text-zinc-950"
                          : "border-zinc-300 bg-zinc-50 text-zinc-800 hover:border-zinc-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
                      }`}
                    >
                      {sample.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Live Decoded Spec Card */}
              {decodeState.kind === "decoding" && (
                <div className="mt-4 flex items-center gap-3 rounded-xl border-2 border-zinc-300 bg-zinc-50 p-3.5 dark:border-zinc-700 dark:bg-zinc-950">
                  <Loader2
                    className="size-5 animate-spin text-amber-600 dark:text-amber-400"
                    aria-hidden="true"
                  />
                  <div>
                    <div className="text-sm font-bold text-zinc-950 dark:text-white">
                      Decoding VIN live...
                    </div>
                    <div className="font-mono text-xs text-zinc-600 dark:text-zinc-400">
                      Checking JYI cache + NHTSA vPIC for {decodeState.vin}
                    </div>
                  </div>
                </div>
              )}

              {decodeState.kind === "decoded" && (
                <div className="mt-4 rounded-xl border-2 border-emerald-600 bg-emerald-50/70 p-3.5 dark:border-emerald-500/80 dark:bg-emerald-950/30">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-1.5 font-mono text-xs font-semibold text-emerald-800 dark:text-emerald-300">
                        <Check className="size-3.5" aria-hidden="true" />
                        <span>{decodeSourceLabel(decodeState.result.source)}</span>
                        <span className="tabular-nums">· {decodeState.result.latencyMs}ms</span>
                      </div>
                      <div className="mt-1 text-lg font-extrabold text-zinc-950 dark:text-white">
                        {specs.year} {specs.make} {specs.model}
                        {specs.trim ? ` ${specs.trim}` : ""}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setManualOpen((prev) => !prev)}
                      className="yard-press min-h-9 rounded-lg border border-zinc-300 bg-white px-2.5 text-xs font-semibold text-zinc-800 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
                    >
                      {manualOpen ? "Hide edit" : "Edit specs"}
                    </button>
                  </div>

                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {specs.engine && (
                      <span className="rounded-md bg-white px-2 py-1 font-mono text-xs font-semibold text-zinc-900 dark:bg-zinc-900 dark:text-zinc-100">
                        Engine: {specs.engine}
                      </span>
                    )}
                    {specs.transmission && (
                      <span className="rounded-md bg-white px-2 py-1 font-mono text-xs font-semibold text-zinc-900 dark:bg-zinc-900 dark:text-zinc-100">
                        Trans: {specs.transmission}
                      </span>
                    )}
                    {specs.driveType && (
                      <span className="rounded-md bg-white px-2 py-1 font-mono text-xs font-semibold text-zinc-900 dark:bg-zinc-900 dark:text-zinc-100">
                        {specs.driveType}
                      </span>
                    )}
                    {decodeState.result.bodyClass && (
                      <span className="rounded-md bg-white px-2 py-1 font-mono text-xs text-zinc-700 dark:bg-zinc-900 dark:text-zinc-300">
                        {decodeState.result.bodyClass}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {decodeState.kind === "error" && (
                <div className="mt-4 flex items-start gap-2.5 rounded-xl border-2 border-amber-500 bg-amber-50 p-3.5 text-sm text-zinc-950 dark:bg-amber-950/40 dark:text-amber-100">
                  <AlertCircle
                    className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
                    aria-hidden="true"
                  />
                  <p className="text-pretty">{decodeState.message}</p>
                </div>
              )}

              {/* Editable / manual specs drawer */}
              {(manualOpen || decodeState.kind === "error") && (
                <div className="mt-3 grid grid-cols-2 gap-2.5 rounded-xl border border-zinc-200 bg-zinc-50 p-3 sm:grid-cols-3 dark:border-zinc-800 dark:bg-zinc-950">
                  <label>
                    <span className="block text-xs font-semibold text-zinc-600 dark:text-zinc-400">
                      Year
                    </span>
                    <input
                      type="text"
                      inputMode="numeric"
                      value={specs.year}
                      onChange={(event) =>
                        setSpecs((prev) => ({ ...prev, year: event.target.value }))
                      }
                      placeholder="2015"
                      className="mt-1 min-h-11 w-full rounded-lg border border-zinc-300 bg-white px-2.5 font-mono text-sm font-bold text-zinc-950 dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                    />
                  </label>
                  <label>
                    <span className="block text-xs font-semibold text-zinc-600 dark:text-zinc-400">
                      Make
                    </span>
                    <input
                      type="text"
                      value={specs.make}
                      onChange={(event) =>
                        setSpecs((prev) => ({ ...prev, make: event.target.value }))
                      }
                      placeholder="Honda"
                      className="mt-1 min-h-11 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-sm font-semibold text-zinc-950 dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                    />
                  </label>
                  <label className="col-span-2 sm:col-span-1">
                    <span className="block text-xs font-semibold text-zinc-600 dark:text-zinc-400">
                      Model
                    </span>
                    <input
                      type="text"
                      value={specs.model}
                      onChange={(event) =>
                        setSpecs((prev) => ({ ...prev, model: event.target.value }))
                      }
                      placeholder="Civic"
                      className="mt-1 min-h-11 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-sm font-semibold text-zinc-950 dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                    />
                  </label>
                  <label>
                    <span className="block text-xs font-semibold text-zinc-600 dark:text-zinc-400">
                      Engine
                    </span>
                    <input
                      type="text"
                      value={specs.engine}
                      onChange={(event) =>
                        setSpecs((prev) => ({ ...prev, engine: event.target.value }))
                      }
                      placeholder="2.4L I4"
                      className="mt-1 min-h-11 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-sm text-zinc-950 dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                    />
                  </label>
                  <label>
                    <span className="block text-xs font-semibold text-zinc-600 dark:text-zinc-400">
                      Transmission
                    </span>
                    <input
                      type="text"
                      value={specs.transmission}
                      onChange={(event) =>
                        setSpecs((prev) => ({ ...prev, transmission: event.target.value }))
                      }
                      placeholder="Automatic"
                      className="mt-1 min-h-11 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-sm text-zinc-950 dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                    />
                  </label>
                  <label>
                    <span className="block text-xs font-semibold text-zinc-600 dark:text-zinc-400">
                      Trim
                    </span>
                    <input
                      type="text"
                      value={specs.trim}
                      onChange={(event) =>
                        setSpecs((prev) => ({ ...prev, trim: event.target.value }))
                      }
                      placeholder="EX / XLT"
                      className="mt-1 min-h-11 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-sm text-zinc-950 dark:border-zinc-700 dark:bg-zinc-900 dark:text-white"
                    />
                  </label>
                </div>
              )}
            </section>

            {/* STEP 2: DONOR PHOTOS (1-4, CLIENT COMPRESSED -> R2 READY) */}
            <section className="rounded-2xl border-2 border-zinc-200 bg-white p-4 sm:p-5 dark:border-zinc-800 dark:bg-zinc-900">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="flex size-6 items-center justify-center rounded-full bg-zinc-950 font-mono text-xs font-bold text-amber-400 dark:bg-amber-500 dark:text-zinc-950">
                    2
                  </span>
                  <h2 className="text-base font-bold text-zinc-950 dark:text-white">
                    Snap 1 to 4 Photos
                  </h2>
                </div>
                <span className="shrink-0 font-mono text-xs text-zinc-500 tabular-nums dark:text-zinc-400">
                  {photos.length}/4 · JPEG
                </span>
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                multiple
                className="sr-only"
                onChange={(event) => void handlePhotoFiles(event.target.files)}
              />

              <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                {photos.map((photo, index) => (
                  <div
                    key={photo.id}
                    className="relative overflow-hidden rounded-xl border-2 border-zinc-200 bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-950"
                  >
                    <img
                      src={photo.dataUrl}
                      alt={`Donor photo ${index + 1}`}
                      className="aspect-[4/3] w-full object-cover"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setPhotos((prev) => prev.filter((item) => item.id !== photo.id))
                      }
                      aria-label={`Remove photo ${index + 1}`}
                      className="yard-press absolute top-1.5 right-1.5 flex size-8 items-center justify-center rounded-full bg-zinc-950/85 text-white"
                    >
                      <X className="size-4" aria-hidden="true" />
                    </button>
                    <div className="px-2 py-1 font-mono text-[10px] text-zinc-600 tabular-nums dark:text-zinc-400">
                      {index === 0 ? "PRIMARY · " : ""}
                      {formatKilobytes(photo.originalBytes)} &rarr;{" "}
                      {formatKilobytes(photo.compressedBytes)}
                    </div>
                  </div>
                ))}

                {photos.length < 4 && (
                  <button
                    type="button"
                    disabled={photoBusy}
                    onClick={() => fileInputRef.current?.click()}
                    className="yard-press flex aspect-[4/3] flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed border-zinc-400 bg-zinc-50 p-3 text-center text-zinc-700 hover:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-300"
                  >
                    {photoBusy ? (
                      <Loader2 className="size-6 animate-spin text-amber-600" aria-hidden="true" />
                    ) : (
                      <Camera
                        className="size-6 text-amber-600 dark:text-amber-400"
                        aria-hidden="true"
                      />
                    )}
                    <span className="text-xs font-bold">
                      {photoBusy
                        ? "Compressing..."
                        : photos.length === 0
                          ? "Snap Photo"
                          : "Add Photo"}
                    </span>
                  </button>
                )}
              </div>

              {photoError && (
                <p className="mt-2 text-xs font-medium text-red-600 dark:text-red-400">
                  {photoError}
                </p>
              )}
            </section>

            {/* STEP 3: ROW / SECTION & OPTIONAL DETAILS */}
            <section className="rounded-2xl border-2 border-zinc-200 bg-white p-4 sm:p-5 dark:border-zinc-800 dark:bg-zinc-900">
              <div className="flex items-center gap-2">
                <span className="flex size-6 items-center justify-center rounded-full bg-zinc-950 font-mono text-xs font-bold text-amber-400 dark:bg-amber-500 dark:text-zinc-950">
                  3
                </span>
                <h2 className="text-base font-bold text-zinc-950 dark:text-white">
                  Lot Row &amp; Section
                </h2>
              </div>

              {/* Section quick-pills */}
              <div className="mt-3">
                <span className="block text-xs font-semibold text-zinc-600 uppercase dark:text-zinc-400">
                  Section
                </span>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {preset.sections.map((item) => (
                    <button
                      key={item}
                      type="button"
                      onClick={() => setSection(item)}
                      className={`yard-press min-h-11 rounded-xl border-2 px-3.5 text-sm font-bold ${
                        section === item
                          ? "border-zinc-950 bg-zinc-950 text-amber-400 dark:border-amber-400 dark:bg-amber-500 dark:text-zinc-950"
                          : "border-zinc-300 bg-zinc-50 text-zinc-900 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
                      }`}
                    >
                      {item}
                    </button>
                  ))}
                </div>
              </div>

              {/* Row # input with fast -1 / +1 steppers */}
              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                <div>
                  <span className="block text-xs font-semibold text-zinc-600 uppercase dark:text-zinc-400">
                    Row # (auto-remembers last row)
                  </span>
                  <div className="mt-1.5 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setRow((prev) => stepRowNumber(prev, -1))}
                      aria-label="Decrease row number"
                      className="yard-press flex size-13 shrink-0 items-center justify-center rounded-xl border-2 border-zinc-300 bg-zinc-50 text-zinc-950 dark:border-zinc-700 dark:bg-zinc-950 dark:text-white"
                    >
                      <Minus className="size-5" aria-hidden="true" />
                    </button>
                    <input
                      type="text"
                      inputMode="text"
                      value={row}
                      onChange={(event) => setRow(event.target.value)}
                      placeholder="14"
                      aria-label="Row number"
                      className="min-h-13 w-full rounded-xl border-2 border-zinc-900 bg-white px-3 text-center font-mono text-xl font-extrabold text-zinc-950 tabular-nums focus:border-amber-500 focus:outline-none dark:border-zinc-600 dark:bg-zinc-950 dark:text-white"
                    />
                    <button
                      type="button"
                      onClick={() => setRow((prev) => stepRowNumber(prev, 1))}
                      aria-label="Increase row number"
                      className="yard-press flex size-13 shrink-0 items-center justify-center rounded-xl border-2 border-zinc-300 bg-zinc-50 text-zinc-950 dark:border-zinc-700 dark:bg-zinc-950 dark:text-white"
                    >
                      <Plus className="size-5" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <div>
                  <label className="block">
                    <span className="block text-xs font-semibold text-zinc-600 uppercase dark:text-zinc-400">
                      Stock # (optional)
                    </span>
                    <input
                      type="text"
                      value={stockNumber}
                      onChange={(event) => setStockNumber(event.target.value)}
                      placeholder="e.g. C-1045"
                      className="mt-1.5 min-h-13 w-full rounded-xl border-2 border-zinc-300 bg-zinc-50 px-3.5 font-mono text-base font-semibold text-zinc-950 focus:border-zinc-950 focus:bg-white focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-white"
                    />
                  </label>
                </div>
              </div>

              {/* Color quick-chips */}
              <div className="mt-4">
                <span className="block text-xs font-semibold text-zinc-600 uppercase dark:text-zinc-400">
                  Color (optional)
                </span>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {COLOR_OPTIONS.map((item) => (
                    <button
                      key={item}
                      type="button"
                      onClick={() => setColor((prev) => (prev === item ? "" : item))}
                      className={`yard-press min-h-9 rounded-lg border px-2.5 text-xs font-semibold ${
                        color === item
                          ? "border-zinc-950 bg-zinc-950 text-white dark:border-amber-400 dark:bg-amber-500 dark:text-zinc-950"
                          : "border-zinc-300 bg-zinc-50 text-zinc-800 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
                      }`}
                    >
                      {item}
                    </button>
                  ))}
                </div>
              </div>

              {/* Condition notes */}
              <div className="mt-4">
                <label className="block">
                  <span className="block text-xs font-semibold text-zinc-600 uppercase dark:text-zinc-400">
                    Condition Notes (optional)
                  </span>
                  <input
                    type="text"
                    value={conditionNotes}
                    onChange={(event) => setConditionNotes(event.target.value)}
                    placeholder="e.g. Motor intact, clean front doors, rear hit"
                    className="mt-1.5 min-h-12 w-full rounded-xl border-2 border-zinc-300 bg-zinc-50 px-3.5 text-sm text-zinc-950 focus:border-zinc-950 focus:bg-white focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-white"
                  />
                </label>
              </div>
            </section>

            {/* Inline validation error right above primary CTA */}
            {submitError && (
              <div
                role="alert"
                className="flex items-start gap-2.5 rounded-xl border-2 border-red-600 bg-red-50 p-3.5 text-sm font-medium text-red-900 dark:bg-red-950/60 dark:text-red-200"
              >
                <AlertCircle
                  className="mt-0.5 size-4 shrink-0 text-red-600 dark:text-red-400"
                  aria-hidden="true"
                />
                <span>{submitError}</span>
              </div>
            )}

            {/* Primary Publish CTA */}
            <button
              type="button"
              onClick={handlePublish}
              className="yard-press flex min-h-14 w-full items-center justify-center gap-2 rounded-xl bg-zinc-950 px-5 text-base font-extrabold text-amber-400 hover:bg-zinc-900 dark:bg-amber-500 dark:text-zinc-950 dark:hover:bg-amber-400"
            >
              {isOffline ? (
                <>
                  <CloudOff className="size-5" aria-hidden="true" />
                  <span>SAVE TO OFFLINE QUEUE (ROW {row || "?"})</span>
                </>
              ) : (
                <>
                  <CheckCircle2 className="size-5" aria-hidden="true" />
                  <span>PUBLISH TO LOT &amp; WEB (ROW {row || "?"})</span>
                </>
              )}
            </button>
          </div>
        )}

        {/* TAB 2: ACTIVE LOT & CRUSH LIFECYCLE */}
        {tab === "lot" && (
          <LotManager
            vehicles={sandbox.vehicles}
            sections={preset.sections}
            onCrush={handleCrushVehicle}
            onRestore={handleRestoreVehicle}
            onMoveRow={handleMoveRow}
            onFlushQueue={() => {
              setSimulateOffline(false);
              flushOfflineQueue();
            }}
            isOffline={isOffline}
          />
        )}

        {/* TAB 3: LIVE STOREFRONT + JYI ALERT PREVIEW */}
        {tab === "preview" && (
          <StorefrontPreview
            yardName={yardName}
            yardCity={yardCity}
            yardState={yardState}
            preset={preset}
            vehicles={sandbox.vehicles}
            latestPublishedId={latestPublishedId}
            onSwitchToCheckIn={() => setTab("checkin")}
          />
        )}
      </main>

      {/* Mobile sticky thumb-zone navigation bar */}
      <nav
        aria-label="Yard OS mobile tabs"
        className="yard-safe-bottom fixed right-0 bottom-0 left-0 z-30 border-t-2 border-zinc-900 bg-zinc-950 px-2 pt-2 text-zinc-100 sm:hidden dark:border-zinc-800"
      >
        <div className="mx-auto grid max-w-md grid-cols-3 gap-1.5">
          <button
            type="button"
            onClick={() => setTab("checkin")}
            className={`yard-press flex min-h-12 flex-col items-center justify-center gap-0.5 rounded-xl text-xs font-bold ${
              tab === "checkin" ? "bg-amber-500 text-zinc-950" : "text-zinc-300"
            }`}
          >
            <ScanBarcode className="size-5" aria-hidden="true" />
            <span>Check In</span>
          </button>

          <button
            type="button"
            onClick={() => setTab("lot")}
            className={`yard-press flex min-h-12 flex-col items-center justify-center gap-0.5 rounded-xl text-xs font-bold tabular-nums ${
              tab === "lot" ? "bg-amber-500 text-zinc-950" : "text-zinc-300"
            }`}
          >
            <ClipboardList className="size-5" aria-hidden="true" />
            <span>
              Lot ({counts.active}
              {counts.queued > 0 ? `+${counts.queued}` : ""})
            </span>
          </button>

          <button
            type="button"
            onClick={() => setTab("preview")}
            className={`yard-press flex min-h-12 flex-col items-center justify-center gap-0.5 rounded-xl text-xs font-bold ${
              tab === "preview" ? "bg-amber-500 text-zinc-950" : "text-zinc-300"
            }`}
          >
            <Globe className="size-5" aria-hidden="true" />
            <span>Live Site</span>
          </button>
        </div>
      </nav>

      {/* Full-screen camera barcode scanner overlay */}
      <BarcodeScanner
        open={scannerOpen}
        onDetected={handleBarcodeDetected}
        onClose={() => setScannerOpen(false)}
      />
    </div>
  );
}
