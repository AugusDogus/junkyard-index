import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@junkyard-index/marketing/ui/select";
import { ArrowRightLeft, Car, CloudOff, RotateCcw, Search, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatRelativeAge, type YardVehicle } from "./sandbox-state.ts";

export interface LotManagerProps {
  readonly vehicles: readonly YardVehicle[];
  readonly sections: readonly string[];
  readonly onCrush: (vehicleId: string) => void;
  readonly onRestore: (vehicleId: string) => void;
  readonly onMoveRow: (vehicleId: string, nextSection: string, nextRow: string) => void;
  readonly onFlushQueue: () => void;
  readonly isOffline: boolean;
}

type LotFilter = "active" | "queued" | "crushed";

const EMPTY_LOT_COPY: Record<LotFilter, string> = {
  queued: "No vehicles waiting in the offline queue.",
  crushed: "No crushed or removed vehicles logged yet.",
  active: "No vehicles match that filter.",
};

export function LotManager({
  vehicles,
  sections,
  onCrush,
  onRestore,
  onMoveRow,
  onFlushQueue,
  isOffline,
}: LotManagerProps) {
  const [filter, setFilter] = useState<LotFilter>("active");
  const [search, setSearch] = useState("");
  const [movingId, setMovingId] = useState<string | null>(null);
  const [moveSection, setMoveSection] = useState("");
  const [moveRow, setMoveRow] = useState("");
  const [crushCandidate, setCrushCandidate] = useState<YardVehicle | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const nowMs = Date.now();

  useEffect(() => {
    const dialog = dialogRef.current;

    if (!dialog) return;

    if (crushCandidate) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [crushCandidate]);

  const counts = useMemo(() => {
    let active = 0;
    let queued = 0;
    let crushed = 0;

    for (const vehicle of vehicles) {
      if (vehicle.status === "published") active += 1;
      else if (vehicle.status === "queued_offline") queued += 1;
      else crushed += 1;
    }

    return { active, queued, crushed };
  }, [vehicles]);

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    const out: YardVehicle[] = [];

    for (const vehicle of vehicles) {
      if (filter === "active" && vehicle.status !== "published") continue;

      if (filter === "queued" && vehicle.status !== "queued_offline") continue;

      if (filter === "crushed" && vehicle.status !== "crushed") continue;

      if (term) {
        const text = [
          String(vehicle.year),
          vehicle.make,
          vehicle.model,
          vehicle.vin,
          vehicle.row,
          vehicle.section,
          vehicle.stockNumber ?? "",
        ]
          .join(" ")
          .toLowerCase();

        if (!text.includes(term)) continue;
      }

      out.push(vehicle);
    }

    return out.sort((a, b) => b.createdAt - a.createdAt);
  }, [vehicles, filter, search]);

  function beginMove(vehicle: YardVehicle) {
    setMovingId(vehicle.id);
    setMoveSection(vehicle.section);
    setMoveRow(vehicle.row);
  }

  function saveMove(vehicleId: string) {
    const cleanedRow = moveRow.trim();

    if (!cleanedRow) return;

    onMoveRow(vehicleId, moveSection || sections[0] || "Main Lot", cleanedRow);
    setMovingId(null);
  }

  return (
    <div className="space-y-4">
      {/* Compact status filter tabs (omit 0-count vanity cards) */}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => setFilter("active")}
          className={`yard-press min-h-11 rounded-xl border-2 px-4 text-sm font-bold tabular-nums ${
            filter === "active"
              ? "border-zinc-950 bg-zinc-950 text-white dark:border-amber-400 dark:bg-amber-500 dark:text-zinc-950"
              : "border-zinc-200 bg-white text-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100"
          }`}
        >
          On Lot{counts.active > 0 ? ` (${counts.active})` : ""}
        </button>

        {(counts.queued > 0 || filter === "queued") && (
          <button
            type="button"
            onClick={() => setFilter("queued")}
            className={`yard-press min-h-11 rounded-xl border-2 px-4 text-sm font-bold tabular-nums ${
              filter === "queued"
                ? "border-amber-600 bg-amber-500 text-zinc-950"
                : "border-zinc-200 bg-white text-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100"
            }`}
          >
            Offline Queue{counts.queued > 0 ? ` (${counts.queued})` : ""}
          </button>
        )}

        <button
          type="button"
          onClick={() => setFilter("crushed")}
          className={`yard-press min-h-11 rounded-xl border-2 px-4 text-sm font-bold tabular-nums ${
            filter === "crushed"
              ? "border-zinc-950 bg-zinc-950 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-950"
              : "border-zinc-200 bg-white text-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100"
          }`}
        >
          Crushed{counts.crushed > 0 ? ` (${counts.crushed})` : ""}
        </button>
      </div>

      {/* Offline queue sync bar */}
      {counts.queued > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-2 border-amber-500 bg-amber-50 p-3.5 text-zinc-950 dark:bg-amber-950/40 dark:text-amber-100">
          <div className="flex items-center gap-2 text-sm font-medium">
            <CloudOff
              className="size-4 shrink-0 text-amber-600 dark:text-amber-400"
              aria-hidden="true"
            />
            <span>
              {counts.queued} {counts.queued === 1 ? "vehicle" : "vehicles"} queued locally in this
              browser.
            </span>
          </div>
          <button
            type="button"
            disabled={isOffline}
            onClick={onFlushQueue}
            className="yard-press min-h-10 rounded-lg bg-zinc-950 px-3.5 text-xs font-semibold text-white disabled:opacity-45 dark:bg-amber-500 dark:text-zinc-950"
          >
            {isOffline ? "Waiting for signal" : "Sync Queue Now"}
          </button>
        </div>
      )}

      {/* Search box */}
      <label className="relative block">
        <span className="sr-only">Filter lot vehicles</span>
        <Search
          className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-zinc-500"
          aria-hidden="true"
        />
        <input
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Filter by Row #, Make, Model, Stock #, or VIN last 6..."
          className="min-h-12 w-full rounded-xl border-2 border-zinc-300 bg-white pr-3.5 pl-10 text-sm text-zinc-950 placeholder:text-zinc-500 focus:border-zinc-950 focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-50 dark:focus:border-amber-400"
        />
      </label>

      {/* Lot rows */}
      {filtered.length === 0 ? (
        <div className="rounded-xl border-2 border-dashed border-zinc-300 bg-white p-8 text-center dark:border-zinc-700 dark:bg-zinc-900">
          <Car className="mx-auto size-8 text-zinc-400" aria-hidden="true" />
          <p className="mt-2 text-sm font-medium text-zinc-700 dark:text-zinc-300">
            {EMPTY_LOT_COPY[filter]}
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {filtered.map((vehicle) => {
            const isMoving = movingId === vehicle.id;
            const thumb = vehicle.photos[0];

            return (
              <article
                key={vehicle.id}
                className="rounded-xl border-2 border-zinc-200 bg-white p-3.5 dark:border-zinc-800 dark:bg-zinc-900"
              >
                <div className="flex items-start gap-3">
                  {thumb ? (
                    <img
                      src={thumb.dataUrl}
                      alt={`${vehicle.year} ${vehicle.make} ${vehicle.model}`}
                      className="size-16 shrink-0 rounded-lg border border-zinc-200 object-cover dark:border-zinc-700"
                    />
                  ) : (
                    <div className="flex size-16 shrink-0 flex-col items-center justify-center rounded-lg border border-zinc-200 bg-zinc-100 font-mono text-xs font-bold text-zinc-700 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-300">
                      <span>ROW</span>
                      <span className="text-base tabular-nums">{vehicle.row}</span>
                    </div>
                  )}

                  <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="truncate text-base font-bold text-zinc-950 dark:text-zinc-50">
                        {vehicle.year} {vehicle.make} {vehicle.model}
                      </h3>
                      <span className="shrink-0 rounded bg-zinc-950 px-2 py-0.5 font-mono text-xs font-bold text-amber-400 tabular-nums dark:bg-amber-500 dark:text-zinc-950">
                        ROW {vehicle.row}
                      </span>
                    </div>

                    <p className="mt-0.5 truncate text-xs text-zinc-600 dark:text-zinc-400">
                      {vehicle.section}
                      {vehicle.engine ? ` · ${vehicle.engine}` : ""}
                      {vehicle.color ? ` · ${vehicle.color}` : ""}
                      {vehicle.stockNumber ? ` · #${vehicle.stockNumber}` : ""}
                    </p>

                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs text-zinc-500 dark:text-zinc-400">
                      <span className="tabular-nums">VIN ···{vehicle.vin.slice(-6)}</span>
                      <span>
                        {vehicle.status === "crushed" && vehicle.crushedAt
                          ? `Crushed ${formatRelativeAge(vehicle.crushedAt, nowMs)}`
                          : vehicle.status === "queued_offline"
                            ? "Queued offline"
                            : `Live ${formatRelativeAge(vehicle.publishedAt ?? vehicle.createdAt, nowMs)}`}
                      </span>
                    </div>
                  </div>
                </div>

                {isMoving ? (
                  <div className="mt-3 flex flex-wrap items-end gap-2 border-t border-zinc-200 pt-3 dark:border-zinc-800">
                    <div className="flex-1">
                      <span className="block text-xs font-semibold text-zinc-600 dark:text-zinc-400">
                        Section
                      </span>
                      <Select
                        items={sections.map((section) => ({ value: section, label: section }))}
                        value={moveSection}
                        onValueChange={(value) => {
                          if (value !== null) setMoveSection(value);
                        }}
                      >
                        <SelectTrigger
                          aria-label="Section"
                          className="mt-1 h-11 w-full rounded-lg border-2 border-zinc-300 bg-white px-2.5 text-sm font-medium text-zinc-950 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-50"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent align="start">
                          <SelectGroup>
                            {sections.map((section) => (
                              <SelectItem key={section} value={section}>
                                {section}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </div>
                    <label className="w-24">
                      <span className="block text-xs font-semibold text-zinc-600 dark:text-zinc-400">
                        Row #
                      </span>
                      <input
                        type="text"
                        value={moveRow}
                        onChange={(event) => setMoveRow(event.target.value)}
                        className="mt-1 min-h-11 w-full rounded-lg border-2 border-zinc-300 bg-white px-2.5 font-mono text-sm font-bold text-zinc-950 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-50"
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() => setMovingId(null)}
                      className="yard-press min-h-11 rounded-lg border border-zinc-300 px-3 text-sm font-medium text-zinc-700 dark:border-zinc-700 dark:text-zinc-300"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={() => saveMove(vehicle.id)}
                      className="yard-press min-h-11 rounded-lg bg-amber-500 px-3.5 text-sm font-bold text-zinc-950"
                    >
                      Save
                    </button>
                  </div>
                ) : (
                  <div className="mt-3 flex gap-2 border-t border-zinc-200 pt-3 dark:border-zinc-800">
                    {vehicle.status !== "crushed" ? (
                      <>
                        <button
                          type="button"
                          onClick={() => beginMove(vehicle)}
                          className="yard-press flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-lg border-2 border-zinc-300 bg-zinc-50 px-3 text-sm font-semibold text-zinc-900 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
                        >
                          <ArrowRightLeft className="size-4" aria-hidden="true" />
                          Move Row
                        </button>
                        <button
                          type="button"
                          onClick={() => setCrushCandidate(vehicle)}
                          className="yard-press flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-lg border-2 border-red-200 bg-red-50 px-3 text-sm font-semibold text-red-700 dark:border-red-900/70 dark:bg-red-950/50 dark:text-red-300"
                        >
                          <Trash2 className="size-4" aria-hidden="true" />
                          Mark Crushed
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onRestore(vehicle.id)}
                        className="yard-press flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-lg border-2 border-zinc-300 bg-zinc-50 px-3 text-sm font-semibold text-zinc-900 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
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
      )}

      {/* Accessible AlertDialog for destructive Crush / Remove action */}
      <dialog
        ref={dialogRef}
        role="alertdialog"
        aria-labelledby="crush-dialog-title"
        aria-describedby="crush-dialog-desc"
        onCancel={(event) => {
          event.preventDefault();
          setCrushCandidate(null);
        }}
        className="yard-dialog m-auto w-[min(92vw,26rem)] rounded-2xl border-2 border-zinc-900 bg-white p-5 text-zinc-950 shadow-xl dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-50"
      >
        {crushCandidate && (
          <div>
            <h2 id="crush-dialog-title" className="text-lg font-bold text-balance">
              Mark {crushCandidate.year} {crushCandidate.make} {crushCandidate.model} crushed?
            </h2>
            <p
              id="crush-dialog-desc"
              className="mt-2 text-sm leading-relaxed text-pretty text-zinc-600 dark:text-zinc-300"
            >
              Row {crushCandidate.row} (VIN ···{crushCandidate.vin.slice(-6)}) will be removed
              immediately from the hosted yard storefront and Junkyard Index search. You can still
              restore it from the Crushed tab if tapped by mistake.
            </p>
            <div className="mt-5 flex gap-2.5">
              <button
                type="button"
                onClick={() => setCrushCandidate(null)}
                className="yard-press min-h-12 flex-1 rounded-xl border-2 border-zinc-300 px-4 text-sm font-semibold text-zinc-900 dark:border-zinc-700 dark:text-zinc-100"
              >
                Keep on Lot
              </button>
              <button
                type="button"
                onClick={() => {
                  onCrush(crushCandidate.id);
                  setCrushCandidate(null);
                }}
                className="yard-press min-h-12 flex-1 rounded-xl bg-red-600 px-4 text-sm font-bold text-white"
              >
                Confirm Crush
              </button>
            </div>
          </div>
        )}
      </dialog>
    </div>
  );
}
