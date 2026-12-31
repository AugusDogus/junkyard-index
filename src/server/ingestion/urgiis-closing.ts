import { urgiisBrokenModelRoute } from "./urgiis-model-coverage";
import { z } from "zod";
import {
  type UrgiisControl,
  URGIIS_EMPTY_MODEL_MINIMUM,
} from "./urgiis-schema";
import type { UrgiisTenant } from "./urgiis-tenant";
import {
  urgiisEntryFingerprint,
  urgiisTasks,
  type UrgiisEntry,
  type UrgiisTask,
} from "./urgiis-traversal";

/** Maximum closing self-repair rounds per yard in one pass. If a yard still
 * changes during the repeated closing check, it is left alone for this pass
 * and retried on its own about an hour later. */
export const URGIIS_MAX_CLOSING_REPAIRS = 1;

export const UrgiisBadgeDriftSchema = z
  .object({
    makes: z.number().int().nonnegative(),
    models: z.number().int().nonnegative(),
  })
  .strict();
export type UrgiisBadgeDrift = z.infer<typeof UrgiisBadgeDriftSchema>;

export type UrgiisDirectoryEntry = Extract<UrgiisEntry, { controls: unknown }>;
export type UrgiisDetailEntry = Extract<UrgiisEntry, { kind: "detail" }>;

export interface UrgiisRepairDetail {
  readonly entry: UrgiisDetailEntry;
  readonly stock: string;
  readonly vin: string;
}

/** Badges can describe shared pools and part bins, so use the enumerated native
 * model cards, never the advertised totals, for Hollander's 3-or-1% allowance.
 * Track each directory level separately to avoid counting a car twice.
 */
export function urgiisBadgeLimit(entries: readonly UrgiisEntry[]) {
  const cards = entries.reduce(
    (total, entry) =>
      total + (entry.kind === "model" ? entry.records.length : 0),
    0,
  );
  return Math.max(3, Math.floor(cards * 0.01));
}

/** Detects any model on `closing` whose growth or added badge may cross the
 * native 500-card boundary. Matches controls by literal path so an added or
 * removed model on the same menu cannot hide a 500-card breach. */
export function findClosingCapBreach(
  opening: UrgiisEntry | undefined,
  closing: UrgiisDirectoryEntry,
  entries: readonly UrgiisEntry[],
): string | null {
  if (closing.kind !== "menu") return null;
  const openingByPath = new Map(
    opening?.kind === "menu"
      ? opening.controls.map((control) => [control.path, control] as const)
      : [],
  );
  for (const control of closing.controls) {
    const before = openingByPath.get(control.path);
    if (!before) {
      if (control.count >= 500)
        return (
          "Growing model may cross the native 500-card boundary at " +
          control.path
        );
      continue;
    }
    const growth = Math.max(0, control.count - before.count);
    if (growth <= 0) continue;
    const observed = entries.find(
      (entry) =>
        entry.kind === "model" &&
        entry.url === new URL(control.path, closing.url).href,
    );
    if (
      !observed ||
      !("records" in observed) ||
      control.count >= 500 ||
      observed.records.length + growth >= 500
    )
      return (
        "Growing model may cross the native 500-card boundary at " +
        control.path
      );
  }
  return null;
}

export function urgiisClosingEvidence(
  opening: UrgiisEntry | undefined,
  closing: UrgiisEntry,
  entries: readonly UrgiisEntry[],
  previous: UrgiisBadgeDrift,
):
  | { kind: "valid"; badgeDrift: UrgiisBadgeDrift }
  | { kind: "retry"; models: UrgiisControl[]; badgeDrift: UrgiisBadgeDrift }
  | { kind: "drift"; message: string; repairable: boolean } {
  const drift = (message: string, repairable: boolean) => ({
    kind: "drift" as const,
    message,
    repairable,
  });
  if (!opening || opening.kind !== closing.kind || opening.url !== closing.url)
    return drift(
      closing.kind === "owner"
        ? "Official ownership claims changed"
        : "Opening directory route mismatch during closing",
      false,
    );
  if (closing.kind === "menu") {
    const capBreach = findClosingCapBreach(opening, closing, entries);
    if (capBreach) return drift(capBreach, false);
  }
  if (urgiisEntryFingerprint(opening) !== urgiisEntryFingerprint(closing)) {
    if (closing.kind === "owner")
      return drift("Official ownership claims changed", false);
    if (closing.kind === "makes" || closing.kind === "menu")
      return drift("Literal directory paths or labels changed", true);
    return drift("Closing evidence changed", false);
  }
  if (!("controls" in opening) || !("controls" in closing))
    return { kind: "valid", badgeDrift: previous };
  let changed = 0;
  const retry: UrgiisControl[] = [];
  for (const [i, control] of closing.controls.entries()) {
    const before = opening.controls[i];
    if (!before)
      return drift(
        "Published directory control appeared during closing",
        closing.kind === "makes" || closing.kind === "menu",
      );
    const growth = Math.max(0, control.count - before.count);
    changed += Math.abs(control.count - before.count);
    if (closing.kind === "menu" && growth > 0) {
      const observed = entries.find(
        (entry) =>
          entry.kind === "model" &&
          entry.url === new URL(control.path, closing.url).href,
      );
      if (
        observed?.kind === "model" &&
        observed.records.length === 0 &&
        control.count >= URGIIS_EMPTY_MODEL_MINIMUM &&
        !urgiisBrokenModelRoute(control) &&
        // A deferred, revalidated or unreadable model already failed its page this run.
        !(
          observed.freshness.kind === "deferred" ||
          observed.freshness.kind === "revalidated" ||
          observed.freshness.kind === "unreadable"
        )
      )
        retry.push(control);
    }
  }
  const level = closing.kind === "makes" ? "makes" : "models";
  const badgeDrift = { ...previous, [level]: previous[level] + changed };
  const limit = urgiisBadgeLimit(entries);
  if (badgeDrift[level] > limit)
    return drift(
      `${level} badges changed by ${badgeDrift[level]}, above the tenant limit ${limit}`,
      true,
    );
  return retry.length
    ? { kind: "retry", models: retry, badgeDrift }
    : { kind: "valid", badgeDrift };
}

/** True when a closing menu entry differs in any path, label, order or badge
 * count from its opening counterpart. */
export function urgiisMenuControlsChanged(
  opening: UrgiisEntry | undefined,
  closing: UrgiisEntry,
): boolean {
  if (
    !opening ||
    opening.kind !== "menu" ||
    closing.kind !== "menu" ||
    opening.controls.length !== closing.controls.length
  )
    return true;
  return opening.controls.some((before, i) => {
    const after = closing.controls[i];
    return (
      !after ||
      after.path !== before.path ||
      after.label !== before.label ||
      after.count !== before.count
    );
  });
}

/** Ordered list of makes whose menu pages still need to be fetched during
 * closing self-repair: added makes and makes whose badge or label changed on
 * `freshMakes` that were not already fetched during the closing sweep. */
export function urgiisClosingRepairMenus(
  openingEntries: readonly UrgiisEntry[],
  tenant: UrgiisTenant,
  freshMakes: UrgiisDirectoryEntry,
  fetchedMenus: readonly UrgiisDirectoryEntry[],
): UrgiisControl[] {
  const openingMakes = openingEntries[1];
  const openingByPath = new Map(
    openingMakes?.kind === "makes"
      ? openingMakes.controls.map((control) => [control.path, control] as const)
      : [],
  );
  const fetchedUrls = new Set(fetchedMenus.map((menu) => menu.url));
  const pending: UrgiisControl[] = [];
  for (const make of freshMakes.controls) {
    if (fetchedUrls.has(tenant.origin + make.path)) continue;
    const before = openingByPath.get(make.path);
    if (!before || before.count !== make.count || before.label !== make.label) {
      pending.push(make);
    }
  }
  return pending;
}

function collectRepairedMenus(
  entries: readonly UrgiisEntry[],
  tenant: UrgiisTenant,
  freshMakes: UrgiisDirectoryEntry,
  fetchedMenus: readonly UrgiisDirectoryEntry[],
) {
  const oldMenusByUrl = new Map<string, UrgiisDirectoryEntry>();
  const oldModelControlsByUrl = new Map<string, UrgiisControl>();
  const oldModelsByUrl = new Map<
    string,
    Extract<UrgiisEntry, { kind: "model" }>
  >();
  for (const entry of entries) {
    if (entry.kind === "menu") {
      oldMenusByUrl.set(entry.url, entry);
      for (const control of entry.controls) {
        oldModelControlsByUrl.set(tenant.origin + control.path, control);
      }
    } else if (entry.kind === "model") {
      oldModelsByUrl.set(entry.url, entry);
    }
  }
  const fetchedMenusByUrl = new Map(
    fetchedMenus.map((menu) => [menu.url, menu] as const),
  );
  const nextMenus: UrgiisDirectoryEntry[] = [];
  for (const make of freshMakes.controls) {
    const url = tenant.origin + make.path;
    const menu = fetchedMenusByUrl.get(url) ?? oldMenusByUrl.get(url);
    if (!menu)
      throw new Error(
        `IIS closing repair is missing refreshed menu for ${make.path}`,
      );
    nextMenus.push(menu);
  }
  return { oldModelControlsByUrl, oldModelsByUrl, nextMenus };
}

/** Opening model paths that vanished from the refreshed makes/menus (whether a
 * single model disappeared from its make menu or an entire make disappeared). */
export function urgiisClosingVanishedModels(
  entries: readonly UrgiisEntry[],
  tenant: UrgiisTenant,
  freshMakes: UrgiisDirectoryEntry,
  fetchedMenus: readonly UrgiisDirectoryEntry[],
): string[] {
  const { oldModelControlsByUrl, nextMenus } = collectRepairedMenus(
    entries,
    tenant,
    freshMakes,
    fetchedMenus,
  );
  const nextModelUrls = new Set<string>();
  for (const menu of nextMenus) {
    for (const model of menu.controls) {
      nextModelUrls.add(tenant.origin + model.path);
    }
  }
  const vanished: string[] = [];
  for (const [url, oldControl] of oldModelControlsByUrl) {
    if (!nextModelUrls.has(url)) vanished.push(oldControl.path);
  }
  return vanished;
}

function cardsAgreeOnVin(
  entries: readonly UrgiisEntry[],
  url: string,
  vin: string,
): boolean {
  const cards = entries.flatMap((entry) =>
    entry.kind === "model" || entry.kind === "arrivals"
      ? entry.records.filter((record) => record.destinations.includes(url))
      : [],
  );
  return (
    cards.length > 0 &&
    cards.every((record) => {
      const vins = new Set(
        record.vins.map((v) => v.trim().toUpperCase()).filter(Boolean),
      );
      return vins.size === 1 && vins.has(vin);
    })
  );
}

/** Captures today's seller detail entries bound to their exact `(url, stock, vin)`
 * so unchanged cars keep their seller evidence across closing self-repair. */
export function extractUrgiisRepairDetails(
  entries: readonly UrgiisEntry[],
  tenant: UrgiisTenant,
): UrgiisRepairDetail[] {
  if (tenant.attribution.kind !== "seller") return [];
  const tasks = urgiisTasks(entries, tenant);
  const preserved: UrgiisRepairDetail[] = [];
  for (const [i, entry] of entries.entries()) {
    const task = tasks[i];
    if (
      entry.kind === "detail" &&
      task?.kind === "detail" &&
      task.url === entry.url &&
      cardsAgreeOnVin(entries, task.url, task.vin)
    ) {
      preserved.push({ entry, stock: task.stock, vin: task.vin });
    }
  }
  return preserved;
}

/** Reuses a seller detail entry preserved from earlier in this run when the
 * car's link, stock, and VIN still match unambiguously. */
export function reuseUrgiisRepairDetail(
  task: Extract<UrgiisTask, { kind: "detail" }>,
  entries: readonly UrgiisEntry[],
  repairDetails: readonly {
    readonly entry: UrgiisEntry;
    readonly stock: string;
    readonly vin: string;
  }[],
): UrgiisDetailEntry | undefined {
  const saved = repairDetails.find(
    (item) =>
      item.entry.kind === "detail" &&
      item.entry.url === task.url &&
      item.stock === task.stock &&
      item.vin === task.vin,
  );
  if (!saved || saved.entry.kind !== "detail") return undefined;
  if (!cardsAgreeOnVin(entries, task.url, task.vin)) return undefined;
  if (saved.entry.bytes === 0 && saved.entry.seller === null) {
    const freshModel = entries.some(
      (entry) =>
        entry.kind === "model" &&
        entry.freshness.kind === "read" &&
        entry.records.some((record) => record.destinations.includes(task.url)),
    );
    if (freshModel) return undefined;
  }
  return saved.entry;
}

/** Splices the refreshed `makes` and changed `menu` entries into `entries` in
 * exact `urgiisTasks` order. Unchanged menus and unchanged models are kept
 * verbatim with zero duplicate vehicles; added or changed models receive a
 * `"repair"` placeholder so `opening` rereads only them; removed makes and
 * models are dropped cleanly; seller `detail` entries whose link, stock, and
 * VIN are unchanged are preserved across repair. */
export function applyUrgiisClosingRepair(
  entries: readonly UrgiisEntry[],
  tenant: UrgiisTenant,
  freshMakes: UrgiisDirectoryEntry,
  fetchedMenus: readonly UrgiisDirectoryEntry[],
  now: number,
): {
  entries: UrgiisEntry[];
  addedModels: string[];
  changedModels: string[];
  removedModels: string[];
  repairDetails: UrgiisRepairDetail[];
} {
  const owner = entries[0];
  if (owner?.kind !== "owner")
    throw new Error("IIS closing repair requires an opening owner entry");
  const arrivals =
    tenant.arrivalsPath && entries[2]?.kind === "arrivals" ? [entries[2]] : [];

  const preservedDetails = extractUrgiisRepairDetails(entries, tenant);
  const { oldModelControlsByUrl, oldModelsByUrl, nextMenus } =
    collectRepairedMenus(entries, tenant, freshMakes, fetchedMenus);

  const nextModels: Extract<UrgiisEntry, { kind: "model" }>[] = [];
  const nextModelUrls = new Set<string>();
  const addedModels: string[] = [];
  const changedModels: string[] = [];

  for (const menu of nextMenus) {
    for (const model of menu.controls) {
      const url = tenant.origin + model.path;
      nextModelUrls.add(url);
      const oldModel = oldModelsByUrl.get(url);
      const oldControl = oldModelControlsByUrl.get(url);
      if (
        oldModel &&
        oldControl &&
        oldControl.count === model.count &&
        oldControl.label === model.label &&
        oldModel.freshness.kind !== "repair"
      ) {
        nextModels.push(oldModel);
      } else {
        if (!oldModel) addedModels.push(model.path);
        else changedModels.push(model.path);
        nextModels.push({
          url,
          bytes: 0,
          kind: "model",
          records: [],
          freshness: { kind: "repair", readAt: now },
        });
      }
    }
  }

  const removedModels: string[] = [];
  for (const [url, oldControl] of oldModelControlsByUrl) {
    if (!nextModelUrls.has(url)) removedModels.push(oldControl.path);
  }

  return {
    entries: [owner, freshMakes, ...arrivals, ...nextMenus, ...nextModels],
    addedModels,
    changedModels,
    removedModels,
    repairDetails: preservedDetails,
  };
}
