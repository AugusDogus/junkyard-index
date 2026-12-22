import {
  CreateYardInviteResponse,
  UploadedPhotoResponse,
  YardOsVin,
  YardOsVinDecodeError,
  YardOsVinDecodeResult,
  YardOsWorkspaceResponse,
  type PublishVehicleInput,
  type YardOsLiveVehicle,
  type YardOsPhotoInput,
  type YardOsRole,
  type YardOsServiceType,
  type YardOsYardStatus,
} from "@junkyard-index/hosted-cloud-web/yard-os";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@junkyard-index/marketing/ui/select";
import { Option, Schema } from "effect";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRightLeft,
  Camera,
  Check,
  CheckCircle2,
  ClipboardList,
  CloudOff,
  Copy,
  Loader2,
  Minus,
  Plus,
  QrCode,
  RefreshCw,
  RotateCcw,
  ScanBarcode,
  Search,
  Trash2,
  Users,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BarcodeScanner } from "./barcode-scanner.tsx";
import { compressDonorPhotoForUpload, formatKilobytes } from "./photo-compress.ts";
import { encodeQrMatrix, qrSvgPath } from "./qr-svg.ts";
import { COLOR_OPTIONS, stepRowNumber } from "./sandbox-state.ts";
import "./yard-os.css";

const decodeWorkspace = Schema.decodeUnknownOption(YardOsWorkspaceResponse);
const decodeVinSuccess = Schema.decodeUnknownOption(YardOsVinDecodeResult);
const decodeVinError = Schema.decodeUnknownOption(YardOsVinDecodeError);
const decodePhotoUpload = Schema.decodeUnknownOption(UploadedPhotoResponse);
const decodeInviteCreated = Schema.decodeUnknownOption(CreateYardInviteResponse);
const decodeApiError = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }));

const OFFLINE_QUEUE_KEY = "jyi:yard-os:live-queue:v1";

type LiveTab = "checkin" | "lot" | "team";

interface UploadedDraftPhoto {
  readonly sha256: string;
  readonly url: string;
  readonly contentType: "image/jpeg" | "image/png" | "image/webp";
  readonly originalBytes: number;
  readonly compressedBytes: number;
  readonly width: number;
  readonly height: number;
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

const OfflineQueueSchema = Schema.Array(
  Schema.Struct({
    yardId: Schema.String,
    vin: Schema.String,
    year: Schema.Int,
    make: Schema.String,
    model: Schema.String,
    trim: Schema.NullOr(Schema.String),
    engine: Schema.NullOr(Schema.String),
    transmission: Schema.NullOr(Schema.String),
    driveType: Schema.NullOr(Schema.String),
    bodyClass: Schema.NullOr(Schema.String),
    color: Schema.NullOr(Schema.String),
    stockNumber: Schema.NullOr(Schema.String),
    section: Schema.NullOr(Schema.String),
    row: Schema.String,
    space: Schema.NullOr(Schema.String),
    conditionNotes: Schema.NullOr(Schema.String),
    decodeSource: Schema.Literals(["vin_decode_cache", "vpic_live", "manual"]),
    clientIdempotencyKey: Schema.String,
    photos: Schema.Array(
      Schema.Struct({
        sha256: Schema.String,
        contentType: Schema.Literals(["image/jpeg", "image/png", "image/webp"]),
        bytes: Schema.Int,
        width: Schema.NullOr(Schema.Int),
        height: Schema.NullOr(Schema.Int),
      }),
    ),
  }),
);

function loadOfflineQueue(): PublishVehicleInput[] {
  if (!("localStorage" in globalThis)) return [];

  try {
    const raw = globalThis.localStorage.getItem(OFFLINE_QUEUE_KEY);

    if (!raw) return [];

    const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(OfflineQueueSchema))(raw);

    return Option.isSome(parsed) ? [...parsed.value] : [];
  } catch {
    return [];
  }
}

function saveOfflineQueue(items: readonly PublishVehicleInput[]): void {
  if (!("localStorage" in globalThis)) return;

  try {
    globalThis.localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(items));
  } catch {
    // Ignore storage quota issues; in-memory queue stays intact.
  }
}

export function YardOsLive() {
  const [loading, setLoading] = useState(true);
  const [workspace, setWorkspace] = useState<YardOsWorkspaceResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedYardId, setSelectedYardId] = useState<string | null>(null);
  const [tab, setTab] = useState<LiveTab>("checkin");
  const [online, setOnline] = useState(true);
  const [offlineQueue, setOfflineQueue] = useState<PublishVehicleInput[]>([]);
  const [flushingQueue, setFlushingQueue] = useState(false);

  // Check-in form state
  const [scannerOpen, setScannerOpen] = useState(false);
  const [vinInput, setVinInput] = useState("");
  const [decoding, setDecoding] = useState(false);
  const [decodedResult, setDecodedResult] = useState<YardOsVinDecodeResult | null>(null);
  const [decodeError, setDecodeError] = useState<string | null>(null);
  const [specs, setSpecs] = useState<EditableSpecs>(EMPTY_SPECS);
  const [manualOpen, setManualOpen] = useState(false);
  const [photos, setPhotos] = useState<UploadedDraftPhoto[]>([]);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [section, setSection] = useState("Fresh Drop");
  const [row, setRow] = useState("1");
  const [color, setColor] = useState("");
  const [stockNumber, setStockNumber] = useState("");
  const [conditionNotes, setConditionNotes] = useState("");
  const [publishing, setPublishing] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [publishNotice, setPublishNotice] = useState<string | null>(null);

  // Lot management state
  const [lotSearch, setLotSearch] = useState("");
  const [lotFilter, setLotFilter] = useState<"on_lot" | "crushed">("on_lot");
  const [movingId, setMovingId] = useState<string | null>(null);
  const [moveSection, setMoveSection] = useState("");
  const [moveRow, setMoveRow] = useState("");
  const [crushCandidate, setCrushCandidate] = useState<YardOsLiveVehicle | null>(null);
  const crushDialogRef = useRef<HTMLDialogElement | null>(null);

  // Team / QR Invite state
  const [inviteRole, setInviteRole] = useState<YardOsRole>("intake");
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteBusy, setInviteBusy] = useState(false);
  const [createdInvite, setCreatedInvite] = useState<CreateYardInviteResponse | null>(null);
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [teamError, setTeamError] = useState<string | null>(null);

  // Admin Yard Bootstrap modal state
  const [showNewYard, setShowNewYard] = useState(false);
  const [newYardName, setNewYardName] = useState("");
  const [newYardSlug, setNewYardSlug] = useState("");
  const [newYardCity, setNewYardCity] = useState("");
  const [newYardState, setNewYardState] = useState("IL");
  const [newYardLat, setNewYardLat] = useState("");
  const [newYardLng, setNewYardLng] = useState("");
  const [newYardService, setNewYardService] = useState<YardOsServiceType>("self_service");
  const [newYardStatus, setNewYardStatus] = useState<YardOsYardStatus>("draft");
  const [creatingYard, setCreatingYard] = useState(false);
  const [newYardError, setNewYardError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const decodeAbortRef = useRef<AbortController | null>(null);
  const lastDecodedVinRef = useRef("");

  const fetchWorkspace = useCallback(async (yardId: string | null) => {
    setLoadError(null);

    try {
      const qs = yardId ? `?yard=${encodeURIComponent(yardId)}` : "";
      const res = await fetch(`/api/yard-os/workspace${qs}`, { cache: "no-store" });
      const raw: unknown = await res.json().catch(() => null);
      const parsed = decodeWorkspace(raw);

      if (Option.isSome(parsed)) {
        setWorkspace(parsed.value);

        if (parsed.value.selectedYard) {
          setSelectedYardId(parsed.value.selectedYard.profile.id);
          const firstSection = parsed.value.selectedYard.profile.sections[0];

          if (firstSection) setSection((prev) => prev || firstSection);
        }
      } else {
        setLoadError("Could not read Yard OS workspace response.");
      }
    } catch {
      setLoadError("Network error loading Yard OS workspace.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setOnline(navigator.onLine);
    setOfflineQueue(loadOfflineQueue());
    void fetchWorkspace(null);

    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);

    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);

    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [fetchWorkspace]);

  useEffect(() => {
    const dialog = crushDialogRef.current;

    if (!dialog) return;

    if (crushCandidate) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [crushCandidate]);

  const flushQueue = useCallback(
    async (items: readonly PublishVehicleInput[]) => {
      if (items.length === 0 || flushingQueue) return;

      setFlushingQueue(true);
      const remaining: PublishVehicleInput[] = [];
      let syncedCount = 0;

      for (const item of items) {
        try {
          const res = await fetch("/api/yard-os/vehicles/publish", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(item),
          });

          if (res.ok) syncedCount += 1;
          else remaining.push(item);
        } catch {
          remaining.push(item);
        }
      }

      setOfflineQueue(remaining);
      saveOfflineQueue(remaining);
      setFlushingQueue(false);

      if (syncedCount > 0) {
        setPublishNotice(
          `Synced ${syncedCount} queued ${syncedCount === 1 ? "vehicle" : "vehicles"} to your lot.`,
        );
        void fetchWorkspace(selectedYardId);
      }
    },
    [flushingQueue, fetchWorkspace, selectedYardId],
  );

  useEffect(() => {
    if (online && offlineQueue.length > 0 && workspace?.authenticated) {
      void flushQueue(offlineQueue);
    }
  }, [online, offlineQueue, workspace?.authenticated, flushQueue]);

  const runVinDecode = useCallback(async (normalizedVin: string) => {
    if (!YardOsVin.isValidFormat(normalizedVin)) return;

    decodeAbortRef.current?.abort();
    const controller = new AbortController();
    decodeAbortRef.current = controller;
    lastDecodedVinRef.current = normalizedVin;

    setDecoding(true);
    setDecodeError(null);
    setDecodedResult(null);

    try {
      const res = await fetch(`/api/yard-os/vin-decode?vin=${encodeURIComponent(normalizedVin)}`, {
        cache: "no-store",
        signal: controller.signal,
      });

      const raw: unknown = await res.json().catch(() => null);

      if (controller.signal.aborted) return;

      if (res.ok) {
        const parsed = decodeVinSuccess(raw);

        if (Option.isSome(parsed)) {
          const result = parsed.value;
          setDecodedResult(result);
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
          setDecoding(false);

          return;
        }
      }

      const err = decodeVinError(raw);
      setDecodeError(
        Option.isSome(err)
          ? err.value.error
          : "Could not decode VIN right now. Enter specs manually below.",
      );
      const inferred = YardOsVin.inferModelYear(normalizedVin);
      setSpecs((prev) => ({ ...prev, year: inferred ? String(inferred) : prev.year }));
      setManualOpen(true);
    } catch {
      if (!controller.signal.aborted) {
        setDecodeError("Offline or network error during VIN decode. Enter specs manually.");
        setManualOpen(true);
      }
    } finally {
      if (!controller.signal.aborted) setDecoding(false);
    }
  }, []);

  function handleVinChange(raw: string) {
    const cleaned = YardOsVin.normalize(raw).slice(0, 17);
    setVinInput(cleaned);
    setSubmitError(null);
    setPublishNotice(null);

    if (cleaned.length === 0) {
      decodeAbortRef.current?.abort();
      lastDecodedVinRef.current = "";
      setDecodedResult(null);
      setDecodeError(null);
      setSpecs(EMPTY_SPECS);

      return;
    }

    if (YardOsVin.isValidFormat(cleaned) && cleaned !== lastDecodedVinRef.current) {
      void runVinDecode(cleaned);
    }
  }

  const handleBarcodeDetected = useCallback(
    (vin: string) => {
      setScannerOpen(false);
      setVinInput(vin);
      void runVinDecode(vin);
    },
    [runVinDecode],
  );

  async function handlePhotoFiles(files: FileList | null) {
    const yard = workspace?.selectedYard;

    if (!yard || !files || files.length === 0) return;

    const remaining = 4 - photos.length;

    if (remaining <= 0) return;

    setPhotoBusy(true);
    setPhotoError(null);

    const uploaded: UploadedDraftPhoto[] = [];
    const batch = Array.from(files).slice(0, remaining);

    for (const file of batch) {
      try {
        const compressed = await compressDonorPhotoForUpload(file);

        const res = await fetch(
          `/api/yard-os/photos?yardId=${encodeURIComponent(yard.profile.id)}`,
          {
            method: "POST",
            headers: { "content-type": "image/jpeg" },
            body: compressed.blob,
          },
        );

        const raw: unknown = await res.json().catch(() => null);
        const parsed = decodePhotoUpload(raw);

        if (res.ok && Option.isSome(parsed)) {
          uploaded.push({
            sha256: parsed.value.sha256,
            url: parsed.value.url,
            contentType: parsed.value.contentType,
            originalBytes: compressed.preview.originalBytes,
            compressedBytes: parsed.value.bytes,
            width: compressed.preview.width,
            height: compressed.preview.height,
          });
        } else {
          const err = decodeApiError(raw);
          setPhotoError(
            Option.isSome(err) ? err.value.error : "Photo upload failed. Retry when online.",
          );
        }
      } catch {
        setPhotoError("Photo compression or upload failed. Try taking another photo.");
      }
    }

    if (uploaded.length > 0) {
      setPhotos((prev) => [...prev, ...uploaded].slice(0, 4));
    }

    setPhotoBusy(false);

    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  async function handlePublish() {
    const yard = workspace?.selectedYard;

    if (!yard) return;

    setSubmitError(null);
    setPublishNotice(null);

    const normalizedVin = YardOsVin.normalize(vinInput);

    if (!YardOsVin.isValidFormat(normalizedVin)) {
      setSubmitError("Scan or enter a valid 17-character VIN.");

      return;
    }

    const parsedYear = Number(specs.year.trim());

    if (!Number.isInteger(parsedYear) || parsedYear < 1900 || parsedYear > 2100) {
      setSubmitError("Enter a valid 4-digit year.");
      setManualOpen(true);

      return;
    }

    if (!specs.make.trim() || !specs.model.trim()) {
      setSubmitError("Make and Model are required.");
      setManualOpen(true);

      return;
    }

    if (!row.trim()) {
      setSubmitError("Enter the Row # for this vehicle.");

      return;
    }

    const photoPayload: YardOsPhotoInput[] = photos.map((p) => ({
      sha256: p.sha256,
      contentType: p.contentType,
      bytes: p.compressedBytes,
      width: p.width,
      height: p.height,
    }));

    const decodeSource =
      decodedResult?.source === "cache_only"
        ? "vin_decode_cache"
        : decodedResult !== null
          ? "vpic_live"
          : "manual";

    const payload: PublishVehicleInput = {
      yardId: yard.profile.id,
      vin: normalizedVin,
      year: parsedYear,
      make: specs.make.trim(),
      model: specs.model.trim(),
      trim: specs.trim.trim() || null,
      engine: specs.engine.trim() || null,
      transmission: specs.transmission.trim() || null,
      driveType: specs.driveType.trim() || null,
      bodyClass: decodedResult?.bodyClass ?? null,
      color: color.trim() || null,
      stockNumber: stockNumber.trim() || null,
      section: section.trim() || null,
      row: row.trim(),
      space: null,
      conditionNotes: conditionNotes.trim() || null,
      decodeSource,
      clientIdempotencyKey: `intake-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      photos: photoPayload,
    };

    if (!online) {
      const next = [payload, ...offlineQueue];
      setOfflineQueue(next);
      saveOfflineQueue(next);
      setPublishNotice(
        `Queued offline: ${payload.year} ${payload.make} ${payload.model} (Row ${payload.row}). Will auto-publish when signal returns.`,
      );
      setVinInput("");
      setDecodedResult(null);
      setSpecs(EMPTY_SPECS);
      setPhotos([]);
      setColor("");
      setStockNumber("");
      setConditionNotes("");

      return;
    }

    setPublishing(true);

    try {
      const res = await fetch("/api/yard-os/vehicles/publish", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });

      const raw: unknown = await res.json().catch(() => null);

      if (!res.ok) {
        const err = decodeApiError(raw);
        setSubmitError(
          Option.isSome(err) ? err.value.error : "Could not publish vehicle. Please retry.",
        );

        return;
      }

      setPublishNotice(
        yard.profile.livePublishingEnabled
          ? `Published live to Junkyard Index search & lot: ${payload.year} ${payload.make} ${payload.model} (Row ${payload.row}).`
          : `Saved to ${yard.profile.name} draft lot: ${payload.year} ${payload.make} ${payload.model} (Row ${payload.row}).`,
      );
      setVinInput("");
      setDecodedResult(null);
      setSpecs(EMPTY_SPECS);
      setPhotos([]);
      setColor("");
      setStockNumber("");
      setConditionNotes("");
      lastDecodedVinRef.current = "";
      void fetchWorkspace(yard.profile.id);
    } catch {
      const next = [payload, ...offlineQueue];
      setOfflineQueue(next);
      saveOfflineQueue(next);
      setPublishNotice(
        `Network interrupted; safely queued ${payload.year} ${payload.make} ${payload.model} for automatic retry.`,
      );
    } finally {
      setPublishing(false);
    }
  }

  async function handleMoveRow(vehicleId: string) {
    const yard = workspace?.selectedYard;

    if (!yard || !moveRow.trim()) return;

    const res = await fetch("/api/yard-os/vehicles/move", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        yardId: yard.profile.id,
        vehicleId,
        section: moveSection.trim() || null,
        row: moveRow.trim(),
        space: null,
      }),
    });

    if (res.ok) {
      setMovingId(null);
      void fetchWorkspace(yard.profile.id);
    }
  }

  async function handleCrush(vehicleId: string) {
    const yard = workspace?.selectedYard;

    if (!yard) return;

    const res = await fetch("/api/yard-os/vehicles/crush", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        yardId: yard.profile.id,
        vehicleId,
        reason: "crushed",
      }),
    });

    if (res.ok) {
      setCrushCandidate(null);
      void fetchWorkspace(yard.profile.id);
    }
  }

  async function handleRestore(vehicleId: string) {
    const yard = workspace?.selectedYard;

    if (!yard) return;

    const res = await fetch("/api/yard-os/vehicles/restore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ yardId: yard.profile.id, vehicleId }),
    });

    if (res.ok) void fetchWorkspace(yard.profile.id);
  }

  async function handleCreateInvite() {
    const yard = workspace?.selectedYard;

    if (!yard) return;

    setInviteBusy(true);
    setTeamError(null);
    setCreatedInvite(null);
    setCopiedInvite(false);

    try {
      const res = await fetch("/api/yard-os/invites", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          yardId: yard.profile.id,
          role: inviteRole,
          email: inviteEmail.trim() || null,
          expiresInHours: 72,
        }),
      });

      const raw: unknown = await res.json().catch(() => null);

      if (res.ok) {
        const parsed = decodeInviteCreated(raw);

        if (Option.isSome(parsed)) {
          setCreatedInvite(parsed.value);
          setInviteEmail("");
          void fetchWorkspace(yard.profile.id);
        }
      } else {
        const err = decodeApiError(raw);
        setTeamError(Option.isSome(err) ? err.value.error : "Could not generate invite.");
      }
    } finally {
      setInviteBusy(false);
    }
  }

  async function handleRevokeMember(memberId: string) {
    const yard = workspace?.selectedYard;

    if (!yard) return;

    setTeamError(null);

    const res = await fetch("/api/yard-os/members/revoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ yardId: yard.profile.id, memberId }),
    });

    if (res.ok) {
      void fetchWorkspace(yard.profile.id);
    } else {
      const raw: unknown = await res.json().catch(() => null);
      const err = decodeApiError(raw);
      setTeamError(Option.isSome(err) ? err.value.error : "Could not revoke operator.");
    }
  }

  async function handleRevokeInvite(inviteId: string) {
    const yard = workspace?.selectedYard;

    if (!yard) return;

    const res = await fetch("/api/yard-os/invites/revoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ yardId: yard.profile.id, inviteId }),
    });

    if (res.ok) void fetchWorkspace(yard.profile.id);
  }

  async function handleCreateYard() {
    setCreatingYard(true);
    setNewYardError(null);

    const latNum = newYardLat.trim() ? Number(newYardLat.trim()) : null;
    const lngNum = newYardLng.trim() ? Number(newYardLng.trim()) : null;

    try {
      const res = await fetch("/api/yard-os/yards", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          slug: newYardSlug.trim().toLowerCase(),
          name: newYardName.trim(),
          serviceType: newYardService,
          address: null,
          city: newYardCity.trim(),
          state: newYardState.trim().toUpperCase(),
          postalCode: null,
          lat: latNum !== null && Number.isFinite(latNum) ? latNum : null,
          lng: lngNum !== null && Number.isFinite(lngNum) ? lngNum : null,
          phone: null,
          websiteUrl: null,
          status: newYardStatus,
          sections: ["Fresh Drop", "Import", "Domestic", "Trucks & SUV", "Euro"],
        }),
      });

      const raw: unknown = await res.json().catch(() => null);

      if (res.ok) {
        setShowNewYard(false);
        setNewYardName("");
        setNewYardSlug("");
        setNewYardCity("");
        setNewYardLat("");
        setNewYardLng("");
        void fetchWorkspace(null);
      } else {
        const err = decodeApiError(raw);
        setNewYardError(Option.isSome(err) ? err.value.error : "Could not create yard profile.");
      }
    } finally {
      setCreatingYard(false);
    }
  }

  const selectedYard = workspace?.selectedYard ?? null;

  const filteredVehicles = useMemo(() => {
    if (!selectedYard) return [];

    const term = lotSearch.trim().toLowerCase();
    const out: YardOsLiveVehicle[] = [];

    for (const vehicle of selectedYard.vehicles) {
      if (lotFilter === "on_lot" && vehicle.status !== "on_lot") continue;

      if (lotFilter === "crushed" && vehicle.status === "on_lot") continue;

      if (term) {
        const hay = [
          String(vehicle.year),
          vehicle.make,
          vehicle.model,
          vehicle.vin,
          vehicle.row ?? "",
          vehicle.section ?? "",
          vehicle.stockNumber ?? "",
        ]
          .join(" ")
          .toLowerCase();

        if (!hay.includes(term)) continue;
      }

      out.push(vehicle);
    }

    return out;
  }, [selectedYard, lotFilter, lotSearch]);

  const activeLotCount = useMemo(() => {
    if (!selectedYard) return 0;

    let count = 0;

    for (const vehicle of selectedYard.vehicles) {
      if (vehicle.status === "on_lot") count += 1;
    }

    return count;
  }, [selectedYard]);

  const inviteUrl =
    createdInvite && "location" in globalThis
      ? `${globalThis.location.origin}${createdInvite.invitePath}`
      : (createdInvite?.invitePath ?? "");

  const qrMatrix = useMemo(() => (inviteUrl ? encodeQrMatrix(inviteUrl) : null), [inviteUrl]);

  return (
    <div className="flex min-h-dvh flex-col bg-zinc-100 text-zinc-950 dark:bg-zinc-950 dark:text-zinc-50">
      <header className="sticky top-0 z-30 border-b-2 border-zinc-900 bg-zinc-950 text-zinc-50 dark:border-zinc-800">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-2 px-3 py-2.5 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <a
              href="/"
              aria-label="Back to Junkyard Index"
              className="yard-press flex size-9 shrink-0 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 text-zinc-200"
            >
              <ArrowLeft className="size-4" aria-hidden="true" />
            </a>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="rounded bg-amber-500 px-1.5 py-0.5 font-mono text-[11px] font-bold text-zinc-950 uppercase">
                  Yard OS
                </span>
                <span className="font-mono text-[11px] text-zinc-400 uppercase">
                  {selectedYard?.profile.livePublishingEnabled
                    ? "Live Search Feed"
                    : "Operator Workspace"}
                </span>
              </div>
              <div className="truncate text-sm font-bold text-white">
                {selectedYard?.profile.name ?? "Mobile Scan-to-Web Intake"}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span
              className={`inline-flex min-h-9 items-center gap-1.5 rounded-lg border px-2.5 font-mono text-xs font-semibold ${
                online
                  ? "border-zinc-700 bg-zinc-900 text-emerald-400"
                  : "border-amber-400 bg-amber-500 text-zinc-950"
              }`}
            >
              {online ? (
                <>
                  <Wifi className="size-3.5" aria-hidden="true" />
                  <span>Online</span>
                </>
              ) : (
                <>
                  <WifiOff className="size-3.5" aria-hidden="true" />
                  <span>Offline</span>
                </>
              )}
            </span>

            {workspace?.isAdmin && (
              <button
                type="button"
                onClick={() => setShowNewYard((prev) => !prev)}
                className="yard-press min-h-9 rounded-lg border border-amber-500 bg-amber-500/15 px-2.5 text-xs font-bold text-amber-300"
              >
                + Yard
              </button>
            )}

            <a
              href="/yard-os/demo"
              className="yard-press inline-flex min-h-9 items-center rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 text-xs font-semibold text-zinc-200"
            >
              Sandbox Demo
            </a>
          </div>
        </div>

        {/* Yard switcher + desktop tabs */}
        {selectedYard && (
          <div className="border-t border-zinc-800 bg-zinc-900/90">
            <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-2 px-3 py-2 sm:px-5">
              <div className="flex flex-wrap items-center gap-1.5">
                {workspace?.yards.map((yard) => (
                  <button
                    key={yard.id}
                    type="button"
                    onClick={() => {
                      setSelectedYardId(yard.id);
                      void fetchWorkspace(yard.id);
                    }}
                    className={`yard-press min-h-8 rounded-md px-2.5 text-xs font-semibold ${
                      selectedYard.profile.id === yard.id
                        ? "bg-amber-500 text-zinc-950"
                        : "bg-zinc-800 text-zinc-300"
                    }`}
                  >
                    {yard.name}
                  </button>
                ))}
              </div>

              <nav aria-label="Yard OS live tabs" className="hidden items-center gap-1 sm:flex">
                <button
                  type="button"
                  onClick={() => setTab("checkin")}
                  className={`yard-press flex min-h-8 items-center gap-1.5 rounded-md px-3 text-xs font-semibold ${
                    tab === "checkin" ? "bg-white text-zinc-950" : "text-zinc-300"
                  }`}
                >
                  <ScanBarcode className="size-3.5" aria-hidden="true" />
                  Check In
                </button>
                <button
                  type="button"
                  onClick={() => setTab("lot")}
                  className={`yard-press flex min-h-8 items-center gap-1.5 rounded-md px-3 text-xs font-semibold tabular-nums ${
                    tab === "lot" ? "bg-white text-zinc-950" : "text-zinc-300"
                  }`}
                >
                  <ClipboardList className="size-3.5" aria-hidden="true" />
                  Active Lot ({activeLotCount})
                </button>
                <button
                  type="button"
                  onClick={() => setTab("team")}
                  className={`yard-press flex min-h-8 items-center gap-1.5 rounded-md px-3 text-xs font-semibold ${
                    tab === "team" ? "bg-white text-zinc-950" : "text-zinc-300"
                  }`}
                >
                  <Users className="size-3.5" aria-hidden="true" />
                  Demand &amp; Team
                </button>
              </nav>
            </div>
          </div>
        )}
      </header>

      <main className="mx-auto w-full max-w-4xl flex-1 px-3 pt-4 pb-28 sm:px-5 sm:pb-12">
        {loading && (
          <div className="flex items-center gap-3 rounded-2xl border-2 border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-900">
            <Loader2 className="size-5 animate-spin text-amber-600" aria-hidden="true" />
            <span className="text-sm font-semibold">Loading Yard OS workspace...</span>
          </div>
        )}

        {!loading && loadError && (
          <div className="rounded-2xl border-2 border-red-600 bg-red-50 p-5 text-red-900 dark:bg-red-950/50 dark:text-red-200">
            <p className="text-sm font-semibold">{loadError}</p>
            <button
              type="button"
              onClick={() => void fetchWorkspace(selectedYardId)}
              className="yard-press mt-3 inline-flex min-h-10 items-center gap-1.5 rounded-lg bg-zinc-950 px-3 text-xs font-bold text-white"
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              Retry
            </button>
          </div>
        )}

        {/* Guest Sign-In Gate */}
        {!loading && workspace && !workspace.authenticated && (
          <section className="mx-auto max-w-lg rounded-2xl border-2 border-zinc-900 bg-white p-6 dark:border-zinc-700 dark:bg-zinc-900">
            <h1 className="text-2xl font-extrabold text-balance">Yard OS Scan-to-Web</h1>
            <p className="mt-2 text-sm text-pretty text-zinc-600 dark:text-zinc-300">
              Scan VIN barcodes, snap photos, and publish live lot inventory.
            </p>
            <div className="mt-6 flex flex-col gap-2.5 sm:flex-row">
              <a
                href="/yard-os/demo"
                className="yard-press flex min-h-13 flex-1 items-center justify-center rounded-xl border-2 border-zinc-300 px-4 text-sm font-bold text-zinc-900 dark:border-zinc-700 dark:text-zinc-100"
              >
                Try Interactive Demo
              </a>
              <a
                href="/auth/sign-in?returnTo=%2Fyard-os"
                className="yard-press flex min-h-13 flex-1 items-center justify-center rounded-xl bg-zinc-950 px-4 text-sm font-extrabold text-amber-400 dark:bg-amber-500 dark:text-zinc-950"
              >
                Sign In to Live Workspace
              </a>
            </div>
          </section>
        )}

        {/* Admin New Yard Bootstrap Form */}
        {!loading &&
          workspace?.authenticated &&
          workspace.isAdmin &&
          (showNewYard || !selectedYard) && (
            <section className="mb-5 rounded-2xl border-2 border-amber-500 bg-white p-5 dark:bg-zinc-900">
              <h2 className="text-lg font-extrabold">Create Yard OS Profile (Admin)</h2>
              <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
                Start in Draft mode for internal testing, or set Active with lat/lng to publish
                vehicles directly to live search under{" "}
                <code className="font-mono">source = yard_os</code>.
              </p>
              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                <label>
                  <span className="block text-xs font-semibold">Yard Name</span>
                  <input
                    type="text"
                    value={newYardName}
                    onChange={(e) => {
                      const next = e.target.value;
                      setNewYardName(next);

                      if (!newYardSlug) {
                        setNewYardSlug(
                          next
                            .toLowerCase()
                            .replace(/[^a-z0-9]+/gu, "-")
                            .replace(/^-|-$/gu, ""),
                        );
                      }
                    }}
                    placeholder="Circus Auto Parts"
                    className="mt-1 min-h-11 w-full rounded-lg border-2 border-zinc-300 bg-zinc-50 px-3 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </label>
                <label>
                  <span className="block text-xs font-semibold">
                    Slug (URL &amp; location code)
                  </span>
                  <input
                    type="text"
                    value={newYardSlug}
                    onChange={(e) => setNewYardSlug(e.target.value)}
                    placeholder="circus-auto-parts"
                    className="mt-1 min-h-11 w-full rounded-lg border-2 border-zinc-300 bg-zinc-50 px-3 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </label>
                <label>
                  <span className="block text-xs font-semibold">City</span>
                  <input
                    type="text"
                    value={newYardCity}
                    onChange={(e) => setNewYardCity(e.target.value)}
                    placeholder="Riverdale"
                    className="mt-1 min-h-11 w-full rounded-lg border-2 border-zinc-300 bg-zinc-50 px-3 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </label>
                <label>
                  <span className="block text-xs font-semibold">State (2-letter)</span>
                  <input
                    type="text"
                    maxLength={2}
                    value={newYardState}
                    onChange={(e) => setNewYardState(e.target.value.toUpperCase())}
                    className="mt-1 min-h-11 w-full rounded-lg border-2 border-zinc-300 bg-zinc-50 px-3 font-mono text-sm uppercase dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </label>
                <label>
                  <span className="block text-xs font-semibold">
                    Latitude (for search &amp; demand)
                  </span>
                  <input
                    type="text"
                    value={newYardLat}
                    onChange={(e) => setNewYardLat(e.target.value)}
                    placeholder="41.633"
                    className="mt-1 min-h-11 w-full rounded-lg border-2 border-zinc-300 bg-zinc-50 px-3 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </label>
                <label>
                  <span className="block text-xs font-semibold">Longitude</span>
                  <input
                    type="text"
                    value={newYardLng}
                    onChange={(e) => setNewYardLng(e.target.value)}
                    placeholder="-87.633"
                    className="mt-1 min-h-11 w-full rounded-lg border-2 border-zinc-300 bg-zinc-50 px-3 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </label>
                <div>
                  <span className="block text-xs font-semibold">Service Type</span>
                  <Select
                    items={[
                      { value: "self_service", label: "Self-service (U-Pull-It)" },
                      { value: "full_service", label: "Full-service" },
                      { value: "both", label: "Both" },
                    ]}
                    value={newYardService}
                    onValueChange={(value) => {
                      if (
                        value === "self_service" ||
                        value === "full_service" ||
                        value === "both"
                      ) {
                        setNewYardService(value);
                      }
                    }}
                  >
                    <SelectTrigger
                      aria-label="Service Type"
                      className="mt-1 h-11 w-full rounded-lg border-2 border-zinc-300 bg-zinc-50 px-3 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="start">
                      <SelectGroup>
                        <SelectItem value="self_service">Self-service (U-Pull-It)</SelectItem>
                        <SelectItem value="full_service">Full-service</SelectItem>
                        <SelectItem value="both">Both</SelectItem>
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <span className="block text-xs font-semibold">Initial Status</span>
                  <Select
                    items={[
                      { value: "draft", label: "Draft (isolated, no search publish)" },
                      { value: "preview", label: "Preview" },
                      { value: "active", label: "Active (publishes to live search)" },
                    ]}
                    value={newYardStatus}
                    onValueChange={(value) => {
                      if (
                        value === "draft" ||
                        value === "preview" ||
                        value === "active" ||
                        value === "paused"
                      ) {
                        setNewYardStatus(value);
                      }
                    }}
                  >
                    <SelectTrigger
                      aria-label="Initial Status"
                      className="mt-1 h-11 w-full rounded-lg border-2 border-zinc-300 bg-zinc-50 px-3 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="start">
                      <SelectGroup>
                        <SelectItem value="draft">Draft (isolated, no search publish)</SelectItem>
                        <SelectItem value="preview">Preview</SelectItem>
                        <SelectItem value="active">Active (publishes to live search)</SelectItem>
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              {newYardError && (
                <p className="mt-3 text-xs font-semibold text-red-600 dark:text-red-400">
                  {newYardError}
                </p>
              )}
              <div className="mt-4 flex gap-2">
                {selectedYard && (
                  <button
                    type="button"
                    onClick={() => setShowNewYard(false)}
                    className="yard-press min-h-11 rounded-xl border border-zinc-300 px-4 text-sm font-semibold dark:border-zinc-700"
                  >
                    Cancel
                  </button>
                )}
                <button
                  type="button"
                  disabled={creatingYard}
                  onClick={() => void handleCreateYard()}
                  className="yard-press min-h-11 rounded-xl bg-zinc-950 px-4 text-sm font-bold text-amber-400 dark:bg-amber-500 dark:text-zinc-950"
                >
                  {creatingYard ? "Creating..." : "Create Yard Profile"}
                </button>
              </div>
            </section>
          )}

        {/* Signed in non-admin with no yard membership */}
        {!loading && workspace?.authenticated && !workspace.isAdmin && !selectedYard && (
          <section className="mx-auto max-w-lg rounded-2xl border-2 border-zinc-900 bg-white p-6 dark:border-zinc-700 dark:bg-zinc-900">
            <h1 className="text-xl font-extrabold text-balance">No yard assigned yet</h1>
            <p className="mt-2 text-sm text-pretty text-zinc-600 dark:text-zinc-300">
              Signed in as <strong>{workspace.user?.email}</strong>. Scan a yard QR invite to join.
            </p>
            <div className="mt-5 flex flex-wrap gap-2">
              <a
                href="/yard-os/demo"
                className="yard-press inline-flex min-h-12 items-center rounded-xl bg-amber-500 px-4 text-sm font-extrabold text-zinc-950"
              >
                Open Interactive Demo
              </a>
            </div>
          </section>
        )}

        {/* ACTIVE AUTHENTICATED YARD WORKSPACE */}
        {!loading && selectedYard && (
          <>
            {offlineQueue.length > 0 && (
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border-2 border-amber-500 bg-amber-50 p-3 text-sm text-zinc-950 dark:bg-amber-950/40 dark:text-amber-100">
                <div className="flex items-center gap-2 font-medium">
                  <CloudOff className="size-4 shrink-0 text-amber-600" aria-hidden="true" />
                  <span>
                    {offlineQueue.length} {offlineQueue.length === 1 ? "vehicle" : "vehicles"}{" "}
                    queued locally waiting for upload.
                  </span>
                </div>
                <button
                  type="button"
                  disabled={!online || flushingQueue}
                  onClick={() => void flushQueue(offlineQueue)}
                  className="yard-press min-h-9 rounded-lg bg-zinc-950 px-3 text-xs font-bold text-white disabled:opacity-45 dark:bg-amber-500 dark:text-zinc-950"
                >
                  {flushingQueue ? "Syncing..." : "Sync Now"}
                </button>
              </div>
            )}

            {/* TAB 1: LIVE CHECK IN */}
            {tab === "checkin" && (
              <div className="space-y-4">
                {publishNotice && (
                  <div
                    aria-live="polite"
                    className="flex items-start gap-2.5 rounded-xl border-2 border-emerald-600 bg-emerald-50 p-3.5 text-sm font-semibold text-zinc-950 dark:bg-emerald-950/40 dark:text-emerald-100"
                  >
                    <CheckCircle2
                      className="mt-0.5 size-5 shrink-0 text-emerald-600"
                      aria-hidden="true"
                    />
                    <span>{publishNotice}</span>
                  </div>
                )}

                <section className="rounded-2xl border-2 border-zinc-900 bg-white p-4 sm:p-5 dark:border-zinc-700 dark:bg-zinc-900">
                  <div className="flex items-center justify-between gap-2">
                    <h1 className="text-base font-bold sm:text-lg">1. Scan or Enter VIN</h1>
                    <span className="font-mono text-xs text-zinc-500 tabular-nums">
                      {vinInput.length}/17
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={() => setScannerOpen(true)}
                    className="yard-press mt-3 flex min-h-14 w-full items-center justify-center gap-2.5 rounded-xl bg-amber-500 px-4 text-base font-bold text-zinc-950"
                  >
                    <ScanBarcode className="size-6" aria-hidden="true" />
                    <span>Scan VIN Barcode with Camera</span>
                  </button>

                  <input
                    type="text"
                    autoCapitalize="characters"
                    autoComplete="off"
                    spellCheck={false}
                    value={vinInput}
                    onChange={(e) => handleVinChange(e.target.value)}
                    placeholder="Type or paste 17-character VIN..."
                    className="mt-3 min-h-13 w-full rounded-xl border-2 border-zinc-300 bg-zinc-50 px-3.5 font-mono text-base font-bold uppercase focus:border-zinc-950 focus:bg-white focus:outline-none dark:border-zinc-700 dark:bg-zinc-950"
                  />

                  {decoding && (
                    <div className="mt-3 flex items-center gap-2 text-sm font-semibold text-amber-700 dark:text-amber-400">
                      <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                      <span>Decoding VIN via JYI cache + NHTSA vPIC...</span>
                    </div>
                  )}

                  {decodedResult && (
                    <div className="mt-3 rounded-xl border-2 border-emerald-600 bg-emerald-50/70 p-3.5 dark:bg-emerald-950/30">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="font-mono text-xs font-semibold text-emerald-800 dark:text-emerald-300">
                            Decoded in {decodedResult.latencyMs}ms
                          </div>
                          <div className="mt-0.5 text-lg font-extrabold">
                            {specs.year} {specs.make} {specs.model}
                            {specs.trim ? ` ${specs.trim}` : ""}
                          </div>
                          <div className="mt-1 font-mono text-xs text-zinc-700 dark:text-zinc-300">
                            {[specs.engine, specs.transmission, specs.driveType]
                              .filter(Boolean)
                              .join(" · ")}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setManualOpen((prev) => !prev)}
                          className="min-h-9 rounded-lg border border-zinc-300 bg-white px-2.5 text-xs font-semibold dark:border-zinc-700 dark:bg-zinc-900"
                        >
                          {manualOpen ? "Hide edit" : "Edit"}
                        </button>
                      </div>
                    </div>
                  )}

                  {decodeError && (
                    <p className="mt-3 text-xs font-medium text-amber-700 dark:text-amber-300">
                      {decodeError}
                    </p>
                  )}

                  {(manualOpen || decodeError) && (
                    <div className="mt-3 grid grid-cols-2 gap-2.5 rounded-xl border border-zinc-200 bg-zinc-50 p-3 sm:grid-cols-3 dark:border-zinc-800 dark:bg-zinc-950">
                      <label>
                        <span className="block text-xs font-semibold">Year</span>
                        <input
                          type="text"
                          value={specs.year}
                          onChange={(e) => setSpecs((prev) => ({ ...prev, year: e.target.value }))}
                          className="mt-1 min-h-10 w-full rounded-lg border border-zinc-300 bg-white px-2.5 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-900"
                        />
                      </label>
                      <label>
                        <span className="block text-xs font-semibold">Make</span>
                        <input
                          type="text"
                          value={specs.make}
                          onChange={(e) => setSpecs((prev) => ({ ...prev, make: e.target.value }))}
                          className="mt-1 min-h-10 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                        />
                      </label>
                      <label className="col-span-2 sm:col-span-1">
                        <span className="block text-xs font-semibold">Model</span>
                        <input
                          type="text"
                          value={specs.model}
                          onChange={(e) => setSpecs((prev) => ({ ...prev, model: e.target.value }))}
                          className="mt-1 min-h-10 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                        />
                      </label>
                      <label>
                        <span className="block text-xs font-semibold">Engine</span>
                        <input
                          type="text"
                          value={specs.engine}
                          onChange={(e) =>
                            setSpecs((prev) => ({ ...prev, engine: e.target.value }))
                          }
                          className="mt-1 min-h-10 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                        />
                      </label>
                      <label>
                        <span className="block text-xs font-semibold">Transmission</span>
                        <input
                          type="text"
                          value={specs.transmission}
                          onChange={(e) =>
                            setSpecs((prev) => ({ ...prev, transmission: e.target.value }))
                          }
                          className="mt-1 min-h-10 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                        />
                      </label>
                      <label>
                        <span className="block text-xs font-semibold">Trim</span>
                        <input
                          type="text"
                          value={specs.trim}
                          onChange={(e) => setSpecs((prev) => ({ ...prev, trim: e.target.value }))}
                          className="mt-1 min-h-10 w-full rounded-lg border border-zinc-300 bg-white px-2.5 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                        />
                      </label>
                    </div>
                  )}
                </section>

                {/* Step 2: Live R2 Donor Photos */}
                <section className="rounded-2xl border-2 border-zinc-200 bg-white p-4 sm:p-5 dark:border-zinc-800 dark:bg-zinc-900">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-base font-bold">2. Donor Photos (R2 Storage)</h2>
                    <span className="font-mono text-xs text-zinc-500 tabular-nums">
                      {photos.length}/4 uploaded
                    </span>
                  </div>

                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    capture="environment"
                    multiple
                    className="sr-only"
                    onChange={(e) => void handlePhotoFiles(e.target.files)}
                  />

                  <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                    {photos.map((photo, index) => (
                      <div
                        key={photo.sha256}
                        className="relative overflow-hidden rounded-xl border-2 border-zinc-200 dark:border-zinc-700"
                      >
                        <img
                          src={photo.url}
                          alt={`Uploaded donor photo ${index + 1}`}
                          className="aspect-[4/3] w-full object-cover"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setPhotos((prev) => prev.filter((item) => item.sha256 !== photo.sha256))
                          }
                          aria-label={`Remove photo ${index + 1}`}
                          className="absolute top-1.5 right-1.5 flex size-8 items-center justify-center rounded-full bg-zinc-950/85 text-white"
                        >
                          <X className="size-4" aria-hidden="true" />
                        </button>
                        <div className="px-2 py-1 font-mono text-[10px] text-zinc-600 tabular-nums dark:text-zinc-400">
                          R2 · {formatKilobytes(photo.compressedBytes)}
                        </div>
                      </div>
                    ))}

                    {photos.length < 4 && (
                      <button
                        type="button"
                        disabled={photoBusy || !online}
                        onClick={() => fileInputRef.current?.click()}
                        className="yard-press flex aspect-[4/3] flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed border-zinc-400 bg-zinc-50 p-3 text-center disabled:opacity-45 dark:border-zinc-700 dark:bg-zinc-950"
                      >
                        {photoBusy ? (
                          <Loader2
                            className="size-6 animate-spin text-amber-600"
                            aria-hidden="true"
                          />
                        ) : (
                          <Camera className="size-6 text-amber-600" aria-hidden="true" />
                        )}
                        <span className="text-xs font-bold">
                          {photoBusy ? "Uploading..." : "Snap Photo"}
                        </span>
                      </button>
                    )}
                  </div>

                  {photoError && (
                    <p className="mt-2 text-xs font-semibold text-red-600 dark:text-red-400">
                      {photoError}
                    </p>
                  )}
                </section>

                {/* Step 3: Row & Section */}
                <section className="rounded-2xl border-2 border-zinc-200 bg-white p-4 sm:p-5 dark:border-zinc-800 dark:bg-zinc-900">
                  <h2 className="text-base font-bold">3. Lot Row &amp; Details</h2>

                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {selectedYard.profile.sections.map((item) => (
                      <button
                        key={item}
                        type="button"
                        onClick={() => setSection(item)}
                        className={`yard-press min-h-11 rounded-xl border-2 px-3.5 text-sm font-bold ${
                          section === item
                            ? "border-zinc-950 bg-zinc-950 text-amber-400 dark:border-amber-400 dark:bg-amber-500 dark:text-zinc-950"
                            : "border-zinc-300 bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-950"
                        }`}
                      >
                        {item}
                      </button>
                    ))}
                  </div>

                  <div className="mt-4 grid gap-3 sm:grid-cols-2">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setRow((prev) => stepRowNumber(prev, -1))}
                        aria-label="Decrease row number"
                        className="yard-press flex size-13 shrink-0 items-center justify-center rounded-xl border-2 border-zinc-300 bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-950"
                      >
                        <Minus className="size-5" aria-hidden="true" />
                      </button>
                      <input
                        type="text"
                        value={row}
                        onChange={(e) => setRow(e.target.value)}
                        aria-label="Row number"
                        className="min-h-13 w-full rounded-xl border-2 border-zinc-900 bg-white px-3 text-center font-mono text-xl font-extrabold tabular-nums dark:border-zinc-600 dark:bg-zinc-950"
                      />
                      <button
                        type="button"
                        onClick={() => setRow((prev) => stepRowNumber(prev, 1))}
                        aria-label="Increase row number"
                        className="yard-press flex size-13 shrink-0 items-center justify-center rounded-xl border-2 border-zinc-300 bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-950"
                      >
                        <Plus className="size-5" aria-hidden="true" />
                      </button>
                    </div>

                    <input
                      type="text"
                      value={stockNumber}
                      onChange={(e) => setStockNumber(e.target.value)}
                      placeholder="Stock # (optional)"
                      className="min-h-13 w-full rounded-xl border-2 border-zinc-300 bg-zinc-50 px-3.5 font-mono text-base font-semibold dark:border-zinc-700 dark:bg-zinc-950"
                    />
                  </div>

                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {COLOR_OPTIONS.map((item) => (
                      <button
                        key={item}
                        type="button"
                        onClick={() => setColor((prev) => (prev === item ? "" : item))}
                        className={`yard-press min-h-9 rounded-lg border px-2.5 text-xs font-semibold ${
                          color === item
                            ? "border-zinc-950 bg-zinc-950 text-white dark:border-amber-400 dark:bg-amber-500 dark:text-zinc-950"
                            : "border-zinc-300 bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-950"
                        }`}
                      >
                        {item}
                      </button>
                    ))}
                  </div>

                  <input
                    type="text"
                    value={conditionNotes}
                    onChange={(e) => setConditionNotes(e.target.value)}
                    placeholder="Condition notes (optional)"
                    className="mt-3 min-h-12 w-full rounded-xl border-2 border-zinc-300 bg-zinc-50 px-3.5 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </section>

                {submitError && (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-xl border-2 border-red-600 bg-red-50 p-3.5 text-sm font-semibold text-red-900 dark:bg-red-950/60 dark:text-red-200"
                  >
                    <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                    <span>{submitError}</span>
                  </div>
                )}

                <button
                  type="button"
                  disabled={publishing}
                  onClick={() => void handlePublish()}
                  className="yard-press flex min-h-14 w-full items-center justify-center gap-2 rounded-xl bg-zinc-950 px-5 text-base font-extrabold text-amber-400 disabled:opacity-50 dark:bg-amber-500 dark:text-zinc-950"
                >
                  {publishing ? (
                    <>
                      <Loader2 className="size-5 animate-spin" aria-hidden="true" />
                      <span>PUBLISHING...</span>
                    </>
                  ) : !online ? (
                    <>
                      <CloudOff className="size-5" aria-hidden="true" />
                      <span>QUEUE OFFLINE (ROW {row || "?"})</span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="size-5" aria-hidden="true" />
                      <span>
                        {selectedYard.profile.livePublishingEnabled
                          ? `PUBLISH LIVE TO LOT & SEARCH (ROW ${row || "?"})`
                          : `SAVE TO DRAFT LOT (ROW ${row || "?"})`}
                      </span>
                    </>
                  )}
                </button>
              </div>
            )}

            {/* TAB 2: LIVE ACTIVE LOT */}
            {tab === "lot" && (
              <div className="space-y-4">
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => setLotFilter("on_lot")}
                    className={`yard-press min-h-11 rounded-xl border-2 px-4 text-sm font-bold tabular-nums ${
                      lotFilter === "on_lot"
                        ? "border-zinc-950 bg-zinc-950 text-white dark:border-amber-400 dark:bg-amber-500 dark:text-zinc-950"
                        : "border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900"
                    }`}
                  >
                    On Lot{activeLotCount > 0 ? ` (${activeLotCount})` : ""}
                  </button>
                  <button
                    type="button"
                    onClick={() => setLotFilter("crushed")}
                    className={`yard-press min-h-11 rounded-xl border-2 px-4 text-sm font-bold tabular-nums ${
                      lotFilter === "crushed"
                        ? "border-zinc-950 bg-zinc-950 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-950"
                        : "border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900"
                    }`}
                  >
                    Crushed
                    {selectedYard.vehicles.length - activeLotCount > 0
                      ? ` (${selectedYard.vehicles.length - activeLotCount})`
                      : ""}
                  </button>
                </div>

                <label className="relative block">
                  <span className="sr-only">Filter lot vehicles</span>
                  <Search
                    className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-zinc-500"
                    aria-hidden="true"
                  />
                  <input
                    type="search"
                    value={lotSearch}
                    onChange={(e) => setLotSearch(e.target.value)}
                    placeholder="Filter by Row #, Make, Model, or VIN..."
                    className="min-h-12 w-full rounded-xl border-2 border-zinc-300 bg-white pr-3.5 pl-10 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                  />
                </label>

                <div className="space-y-3">
                  {filteredVehicles.map((vehicle) => {
                    const isMoving = movingId === vehicle.id;
                    const primaryPhoto = vehicle.photos[0];

                    return (
                      <article
                        key={vehicle.id}
                        className="rounded-xl border-2 border-zinc-200 bg-white p-3.5 dark:border-zinc-800 dark:bg-zinc-900"
                      >
                        <div className="flex items-start gap-3">
                          {primaryPhoto ? (
                            <img
                              src={primaryPhoto.url}
                              alt={`${vehicle.year} ${vehicle.make} ${vehicle.model}`}
                              className="size-16 shrink-0 rounded-lg object-cover"
                            />
                          ) : (
                            <div className="flex size-16 shrink-0 flex-col items-center justify-center rounded-lg bg-zinc-100 font-mono text-xs font-bold dark:bg-zinc-950">
                              <span>ROW</span>
                              <span className="text-base tabular-nums">{vehicle.row ?? "-"}</span>
                            </div>
                          )}

                          <div className="min-w-0 flex-1">
                            <div className="flex items-start justify-between gap-2">
                              <h3 className="truncate text-base font-bold">
                                {vehicle.year} {vehicle.make} {vehicle.model}
                              </h3>
                              <span className="shrink-0 rounded bg-zinc-950 px-2 py-0.5 font-mono text-xs font-bold text-amber-400 tabular-nums dark:bg-amber-500 dark:text-zinc-950">
                                ROW {vehicle.row ?? "-"}
                              </span>
                            </div>
                            <p className="mt-0.5 truncate text-xs text-zinc-600 dark:text-zinc-400">
                              {[vehicle.section, vehicle.engine, vehicle.color]
                                .filter(Boolean)
                                .join(" · ")}
                            </p>
                            <div className="mt-1 font-mono text-xs text-zinc-500 tabular-nums">
                              VIN ···{vehicle.vin.slice(-6)}
                            </div>
                          </div>
                        </div>

                        {isMoving ? (
                          <div className="mt-3 flex flex-wrap items-end gap-2 border-t border-zinc-200 pt-3 dark:border-zinc-800">
                            <Select
                              items={selectedYard.profile.sections.map((s) => ({
                                value: s,
                                label: s,
                              }))}
                              value={moveSection}
                              onValueChange={(value) => {
                                if (value !== null) setMoveSection(value);
                              }}
                            >
                              <SelectTrigger
                                aria-label="Section"
                                className="h-11 flex-1 rounded-lg border-2 border-zinc-300 bg-white px-2.5 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                              >
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent align="start">
                                <SelectGroup>
                                  {selectedYard.profile.sections.map((s) => (
                                    <SelectItem key={s} value={s}>
                                      {s}
                                    </SelectItem>
                                  ))}
                                </SelectGroup>
                              </SelectContent>
                            </Select>
                            <input
                              type="text"
                              value={moveRow}
                              onChange={(e) => setMoveRow(e.target.value)}
                              className="min-h-11 w-24 rounded-lg border-2 border-zinc-300 bg-white px-2.5 font-mono text-sm font-bold dark:border-zinc-700 dark:bg-zinc-950"
                            />
                            <button
                              type="button"
                              onClick={() => setMovingId(null)}
                              className="min-h-11 rounded-lg border border-zinc-300 px-3 text-sm dark:border-zinc-700"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleMoveRow(vehicle.id)}
                              className="yard-press min-h-11 rounded-lg bg-amber-500 px-3.5 text-sm font-bold text-zinc-950"
                            >
                              Save
                            </button>
                          </div>
                        ) : (
                          <div className="mt-3 flex gap-2 border-t border-zinc-200 pt-3 dark:border-zinc-800">
                            {vehicle.status === "on_lot" ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setMovingId(vehicle.id);
                                    setMoveSection(
                                      vehicle.section ?? selectedYard.profile.sections[0] ?? "",
                                    );
                                    setMoveRow(vehicle.row ?? "");
                                  }}
                                  className="yard-press flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-lg border-2 border-zinc-300 bg-zinc-50 text-sm font-semibold dark:border-zinc-700 dark:bg-zinc-950"
                                >
                                  <ArrowRightLeft className="size-4" aria-hidden="true" />
                                  Move Row
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setCrushCandidate(vehicle)}
                                  className="yard-press flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-lg border-2 border-red-200 bg-red-50 text-sm font-semibold text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300"
                                >
                                  <Trash2 className="size-4" aria-hidden="true" />
                                  Mark Crushed
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                onClick={() => void handleRestore(vehicle.id)}
                                className="yard-press flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-lg border-2 border-zinc-300 bg-zinc-50 text-sm font-semibold dark:border-zinc-700 dark:bg-zinc-950"
                              >
                                <RotateCcw className="size-4" aria-hidden="true" />
                                Restore to Lot
                              </button>
                            )}
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              </div>
            )}

            {/* TAB 3: REAL ANONYMIZED LOCAL BUYER DEMAND + TEAM & QR INVITES */}
            {tab === "team" && (
              <div className="space-y-5">
                {/* Real Local Buyer Demand */}
                <section className="rounded-2xl border-2 border-zinc-900 bg-white p-5 dark:border-zinc-700 dark:bg-zinc-900">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-base font-extrabold">
                      Local Buyer Demand Near {selectedYard.profile.city},{" "}
                      {selectedYard.profile.state}
                    </h2>
                    <span className="rounded bg-emerald-100 px-2 py-0.5 font-mono text-xs font-semibold text-emerald-900 dark:bg-emerald-950 dark:text-emerald-300">
                      Live Aggregate · Zero PII
                    </span>
                  </div>

                  {selectedYard.demand.buyersWithin50Mi > 0 ||
                  selectedYard.demand.buyersWithin100Mi > 0 ||
                  selectedYard.demand.activeAlertsWithin50Mi > 0 ||
                  selectedYard.demand.activeAlertsWithin100Mi > 0 ? (
                    <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
                      {selectedYard.demand.buyersWithin50Mi > 0 && (
                        <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950">
                          <div className="font-mono text-2xl font-extrabold tabular-nums">
                            {selectedYard.demand.buyersWithin50Mi}
                          </div>
                          <div className="text-xs text-zinc-600 dark:text-zinc-400">
                            Buyers within 50 mi
                          </div>
                        </div>
                      )}
                      {selectedYard.demand.buyersWithin100Mi > 0 && (
                        <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950">
                          <div className="font-mono text-2xl font-extrabold tabular-nums">
                            {selectedYard.demand.buyersWithin100Mi}
                          </div>
                          <div className="text-xs text-zinc-600 dark:text-zinc-400">
                            Buyers within 100 mi
                          </div>
                        </div>
                      )}
                      {selectedYard.demand.activeAlertsWithin50Mi > 0 && (
                        <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950">
                          <div className="font-mono text-2xl font-extrabold text-amber-600 tabular-nums dark:text-amber-400">
                            {selectedYard.demand.activeAlertsWithin50Mi}
                          </div>
                          <div className="text-xs text-zinc-600 dark:text-zinc-400">
                            Alerts within 50 mi
                          </div>
                        </div>
                      )}
                      {selectedYard.demand.activeAlertsWithin100Mi > 0 && (
                        <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950">
                          <div className="font-mono text-2xl font-extrabold text-amber-600 tabular-nums dark:text-amber-400">
                            {selectedYard.demand.activeAlertsWithin100Mi}
                          </div>
                          <div className="text-xs text-zinc-600 dark:text-zinc-400">
                            Alerts within 100 mi
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <p className="mt-3 text-xs text-zinc-600 dark:text-zinc-400">
                      Local buyer demand appears once yard coordinates have nearby buyer activity.
                    </p>
                  )}

                  {selectedYard.demand.topMakes.length > 0 && (
                    <div className="mt-4">
                      <div className="text-xs font-semibold text-zinc-500 uppercase">
                        Top Watched Makes Within 100 mi
                      </div>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {selectedYard.demand.topMakes.map((item) => (
                          <span
                            key={item.make}
                            className="rounded-lg border border-zinc-300 bg-zinc-50 px-2.5 py-1 font-mono text-xs font-bold tabular-nums dark:border-zinc-700 dark:bg-zinc-950"
                          >
                            {item.make} ({item.count})
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </section>

                {/* QR Operator Invites & Team Management */}
                {(workspace?.isAdmin ||
                  selectedYard.profile.role === "owner" ||
                  selectedYard.profile.role === "manager") && (
                  <section className="rounded-2xl border-2 border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
                    <div className="flex items-center gap-2">
                      <QrCode
                        className="size-5 text-amber-600 dark:text-amber-400"
                        aria-hidden="true"
                      />
                      <h2 className="text-base font-extrabold">Invite Lot Worker via QR Code</h2>
                    </div>
                    <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
                      Generate a single-use 72-hour invite link &amp; scannable QR code so a yard
                      worker can start checking in cars from their phone in 10 seconds.
                    </p>

                    <div className="mt-4 flex flex-col gap-2.5 sm:flex-row">
                      <Select
                        items={[
                          { value: "intake", label: "Intake Worker (Scan & Crush)" },
                          { value: "manager", label: "Manager (Intake + Invite Staff)" },
                          { value: "owner", label: "Owner (Full Control)" },
                        ]}
                        value={inviteRole}
                        onValueChange={(value) => {
                          if (value === "owner" || value === "manager" || value === "intake") {
                            setInviteRole(value);
                          }
                        }}
                      >
                        <SelectTrigger
                          aria-label="Invite role"
                          className="h-11 w-full rounded-xl border-2 border-zinc-300 bg-zinc-50 px-3 text-sm font-semibold sm:w-auto dark:border-zinc-700 dark:bg-zinc-950"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent align="start">
                          <SelectGroup>
                            <SelectItem value="intake">Intake Worker (Scan &amp; Crush)</SelectItem>
                            <SelectItem value="manager">Manager (Intake + Invite Staff)</SelectItem>
                            <SelectItem value="owner">Owner (Full Control)</SelectItem>
                          </SelectGroup>
                        </SelectContent>
                      </Select>

                      <input
                        type="email"
                        value={inviteEmail}
                        onChange={(e) => setInviteEmail(e.target.value)}
                        placeholder="Optional: pin to email"
                        className="min-h-11 flex-1 rounded-xl border-2 border-zinc-300 bg-zinc-50 px-3 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                      />

                      <button
                        type="button"
                        disabled={inviteBusy}
                        onClick={() => void handleCreateInvite()}
                        className="yard-press min-h-11 rounded-xl bg-amber-500 px-4 text-sm font-extrabold text-zinc-950"
                      >
                        {inviteBusy ? "Generating..." : "Create QR Invite"}
                      </button>
                    </div>

                    {teamError && (
                      <p className="mt-2.5 text-xs font-semibold text-red-600 dark:text-red-400">
                        {teamError}
                      </p>
                    )}

                    {/* Scannable QR Display */}
                    {createdInvite && (
                      <div className="mt-4 flex flex-col items-center gap-4 rounded-xl border-2 border-amber-500 bg-zinc-50 p-4 sm:flex-row dark:bg-zinc-950">
                        {qrMatrix && (
                          <div className="shrink-0 rounded-lg border border-zinc-200 bg-white p-3">
                            <svg
                              viewBox={`-2 -2 ${qrMatrix.size + 4} ${qrMatrix.size + 4}`}
                              width={168}
                              height={168}
                              role="img"
                              aria-label="Yard OS operator invite QR code"
                            >
                              <rect
                                x={-2}
                                y={-2}
                                width={qrMatrix.size + 4}
                                height={qrMatrix.size + 4}
                                fill="#ffffff"
                              />
                              <path d={qrSvgPath(qrMatrix)} fill="#09090b" />
                            </svg>
                          </div>
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="font-mono text-xs font-bold text-amber-700 uppercase dark:text-amber-400">
                            Single-Use {createdInvite.invite.role} Invite Ready
                          </div>
                          <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
                            Have your worker scan this QR code with their phone camera, or copy the
                            link below. The raw token is shown once.
                          </p>
                          <div className="mt-2.5 flex items-center gap-2">
                            <input
                              type="text"
                              readOnly
                              value={inviteUrl}
                              className="min-h-10 min-w-0 flex-1 rounded-lg border border-zinc-300 bg-white px-2.5 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-900"
                            />
                            <button
                              type="button"
                              onClick={() => {
                                void navigator.clipboard.writeText(inviteUrl);
                                setCopiedInvite(true);
                              }}
                              className="yard-press inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-lg bg-zinc-950 px-3 text-xs font-bold text-white dark:bg-amber-500 dark:text-zinc-950"
                            >
                              {copiedInvite ? (
                                <>
                                  <Check className="size-3.5" aria-hidden="true" />
                                  Copied
                                </>
                              ) : (
                                <>
                                  <Copy className="size-3.5" aria-hidden="true" />
                                  Copy
                                </>
                              )}
                            </button>
                          </div>
                        </div>
                      </div>
                    )}

                    {/* Active Members */}
                    <div className="mt-5 border-t border-zinc-200 pt-4 dark:border-zinc-800">
                      <h3 className="text-xs font-bold text-zinc-500 uppercase">
                        Active Operators ({selectedYard.members.length})
                      </h3>
                      <div className="mt-2 space-y-2">
                        {selectedYard.members.map((member) => (
                          <div
                            key={member.id}
                            className="flex items-center justify-between gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 dark:border-zinc-800 dark:bg-zinc-950"
                          >
                            <div className="min-w-0">
                              <div className="truncate text-sm font-bold">{member.name}</div>
                              <div className="truncate font-mono text-xs text-zinc-500">
                                {member.email} · {member.role}
                              </div>
                            </div>
                            {(workspace?.isAdmin || selectedYard.profile.role === "owner") && (
                              <button
                                type="button"
                                onClick={() => void handleRevokeMember(member.id)}
                                className="min-h-9 rounded-lg border border-red-200 px-2.5 text-xs font-semibold text-red-700 dark:border-red-900 dark:text-red-300"
                              >
                                Revoke
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>

                    {/* Pending Invites */}
                    {selectedYard.invites.length > 0 && (
                      <div className="mt-4 border-t border-zinc-200 pt-4 dark:border-zinc-800">
                        <h3 className="text-xs font-bold text-zinc-500 uppercase">
                          Pending Invites ({selectedYard.invites.length})
                        </h3>
                        <div className="mt-2 space-y-2">
                          {selectedYard.invites.map((invite) => (
                            <div
                              key={invite.id}
                              className="flex items-center justify-between gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs dark:border-zinc-800 dark:bg-zinc-950"
                            >
                              <div>
                                <span className="font-mono font-bold uppercase">{invite.role}</span>
                                {invite.email ? ` · ${invite.email}` : " · Open QR invite"}
                              </div>
                              <button
                                type="button"
                                onClick={() => void handleRevokeInvite(invite.id)}
                                className="min-h-8 rounded-lg border border-zinc-300 px-2.5 font-semibold dark:border-zinc-700"
                              >
                                Revoke
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </section>
                )}
              </div>
            )}
          </>
        )}
      </main>

      {/* Mobile bottom nav */}
      {selectedYard && (
        <nav
          aria-label="Yard OS live mobile tabs"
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
              <span>Lot ({activeLotCount})</span>
            </button>
            <button
              type="button"
              onClick={() => setTab("team")}
              className={`yard-press flex min-h-12 flex-col items-center justify-center gap-0.5 rounded-xl text-xs font-bold ${
                tab === "team" ? "bg-amber-500 text-zinc-950" : "text-zinc-300"
              }`}
            >
              <Users className="size-5" aria-hidden="true" />
              <span>Team</span>
            </button>
          </div>
        </nav>
      )}

      {/* Crush confirmation dialog */}
      <dialog
        ref={crushDialogRef}
        role="alertdialog"
        aria-labelledby="live-crush-title"
        onCancel={(event) => {
          event.preventDefault();
          setCrushCandidate(null);
        }}
        className="yard-dialog m-auto w-[min(92vw,26rem)] rounded-2xl border-2 border-zinc-900 bg-white p-5 text-zinc-950 shadow-xl dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-50"
      >
        {crushCandidate && (
          <div>
            <h2 id="live-crush-title" className="text-lg font-bold text-balance">
              Mark {crushCandidate.year} {crushCandidate.make} {crushCandidate.model} crushed?
            </h2>
            <p className="mt-2 text-sm text-pretty text-zinc-600 dark:text-zinc-300">
              This removes the vehicle from live Junkyard Index search immediately and logs a
              departure record. You can restore it from the Crushed tab if needed.
            </p>
            <div className="mt-5 flex gap-2.5">
              <button
                type="button"
                onClick={() => setCrushCandidate(null)}
                className="yard-press min-h-12 flex-1 rounded-xl border-2 border-zinc-300 text-sm font-semibold dark:border-zinc-700"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleCrush(crushCandidate.id)}
                className="yard-press min-h-12 flex-1 rounded-xl bg-red-600 text-sm font-bold text-white"
              >
                Confirm Crush
              </button>
            </div>
          </div>
        )}
      </dialog>

      <BarcodeScanner
        open={scannerOpen}
        onDetected={handleBarcodeDetected}
        onClose={() => setScannerOpen(false)}
      />
    </div>
  );
}
