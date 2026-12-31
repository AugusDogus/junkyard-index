import { urgiisBrokenModelRoute } from "./urgiis-model-coverage";
import { z } from "zod";
import {
  type UrgiisControl,
  URGIIS_EMPTY_MODEL_MINIMUM,
} from "./urgiis-schema";
import type { UrgiisTenant } from "./urgiis-tenant";
import { urgiisEntryFingerprint, type UrgiisEntry } from "./urgiis-traversal";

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
      "Official ownership claims, literal directory paths or labels changed",
      false,
    );
  if (urgiisEntryFingerprint(opening) !== urgiisEntryFingerprint(closing))
    return drift(
      "Official ownership claims, literal directory paths or labels changed",
      closing.kind === "makes" || closing.kind === "menu",
    );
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
        !observed ||
        !("records" in observed) ||
        control.count >= 500 ||
        observed.records.length + growth >= 500
      )
        return drift(
          "Growing model may cross the native 500-card boundary at " +
            control.path,
          false,
        );
      if (
        observed.records.length === 0 &&
        control.count >= URGIIS_EMPTY_MODEL_MINIMUM &&
        !urgiisBrokenModelRoute(control) &&
        // A deferred, revalidated or unreadable model already failed its page this run.
        !(
          observed.kind === "model" &&
          (observed.freshness.kind === "deferred" ||
            observed.freshness.kind === "revalidated" ||
            observed.freshness.kind === "unreadable")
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

export type UrgiisDirectoryEntry = Extract<UrgiisEntry, { controls: unknown }>;

/** Make paths whose opening menu already differed in model badge counts from
 * `closingModels` before a later menu triggered repairable drift. */
export function urgiisPriorChangedMakePaths(
  entries: readonly UrgiisEntry[],
  closingModels: readonly UrgiisControl[] | undefined,
): string[] {
  if (!closingModels?.length) return [];
  const makes = entries[1];
  if (makes?.kind !== "makes") return [];
  const menus = entries.filter(
    (entry): entry is UrgiisDirectoryEntry => entry.kind === "menu",
  );
  const changed: string[] = [];
  let offset = 0;
  for (const [i, menu] of menus.entries()) {
    const end = offset + menu.controls.length;
    if (end > closingModels.length) break;
    const differed = menu.controls.some((control, j) => {
      const seen = closingModels[offset + j];
      return (
        !seen ||
        seen.path !== control.path ||
        seen.label !== control.label ||
        seen.count !== control.count
      );
    });
    const make = makes.controls[i];
    if (differed && make) changed.push(make.path);
    offset = end;
  }
  return changed;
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

/** Ordered list of makes whose menu pages must be reread during the single
 * closing self-repair round: added makes, makes whose badge or label changed on
 * the fresh `makes` page, and surviving makes already observed drifting during
 * the closing sweep. */
export function urgiisClosingRepairMenus(
  openingEntries: readonly UrgiisEntry[],
  freshMakes: UrgiisDirectoryEntry,
  driftMakePaths: readonly string[],
): UrgiisControl[] {
  const openingMakes = openingEntries[1];
  const openingByPath = new Map(
    openingMakes?.kind === "makes"
      ? openingMakes.controls.map((control) => [control.path, control] as const)
      : [],
  );
  const drifted = new Set(driftMakePaths);
  const pending: UrgiisControl[] = [];
  for (const make of freshMakes.controls) {
    const before = openingByPath.get(make.path);
    if (
      !before ||
      before.count !== make.count ||
      before.label !== make.label ||
      drifted.has(make.path)
    ) {
      pending.push(make);
    }
  }
  return pending;
}

/** Splices the refreshed `makes` and changed `menu` entries into `entries` in
 * exact `urgiisTasks` order. Unchanged menus and unchanged models are kept
 * verbatim with zero duplicate vehicles; added or changed models receive a
 * `"repair"` placeholder so `opening` rereads only them; removed makes and
 * models are dropped cleanly; seller `detail` entries are dropped so they
 * re-derive cleanly once repaired models finish. */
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
} {
  const owner = entries[0];
  if (owner?.kind !== "owner")
    throw new Error("IIS closing repair requires an opening owner entry");
  const arrivals =
    tenant.arrivalsPath && entries[2]?.kind === "arrivals" ? [entries[2]] : [];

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
  };
}
