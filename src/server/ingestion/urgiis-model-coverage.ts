import { urgiisModelRoute } from "./urgiis-model-route";
import type { UrgiisControl } from "./urgiis-schema";
import type { UrgiisTenant } from "./urgiis-tenant";
import { urgiisTasks, type UrgiisEntry } from "./urgiis-traversal";

export const URGIIS_UNREADABLE_MODEL_LIMIT_PERCENT = 30;

/** Extracts `<MAKE>/<MODEL>` from a tenant's model path (works for `/parts/` and `/used-parts/`). */
export function urgiisModelSlug(path: string, tenant: UrgiisTenant): string {
  const donorPath = urgiisModelRoute(path, tenant).donorPath;
  const segments = donorPath.split("/").filter(Boolean);
  return segments.slice(1, 3).join("/");
}

/** IIS publishes ampersands as -and, and leaves periods/parentheses in model
 * slugs. Saved native routes and encoding probes establish this broken shape.
 * Ordinary names (including the word AND) never qualify by tenant or model list. */
export function urgiisBrokenModelRoute(model: UrgiisControl) {
  const slug = model.path.split("/").filter(Boolean).at(-1) ?? "";
  return (
    /[&.(]/.test(model.label) ||
    /(?:(?:^|_)-and(?:_|$)|[&.(]|%26|%2e|%28)/i.test(slug)
  );
}

export function urgiisModelCoverage(
  entries: readonly UrgiisEntry[],
  closingModels?: readonly UrgiisControl[],
) {
  const models =
    closingModels ??
    entries.flatMap((e) => (e.kind === "menu" ? e.controls : []));
  const advertised = models.reduce((n, m) => n + m.count, 0);
  const unreachable = models.filter(
    (model) =>
      model.count > 0 &&
      urgiisBrokenModelRoute(model) &&
      entries.some(
        (e) =>
          e.kind === "model" &&
          new URL(e.url).pathname === model.path &&
          e.records.length === 0 &&
          e.freshness.kind !== "retry",
      ),
  );
  const count = unreachable.reduce((n, m) => n + m.count, 0);
  return {
    advertised,
    unreachable,
    count,
    blocked: count * 100 > advertised,
    message: `${count}/${advertised} advertised donors are platform-unreachable (${unreachable.map((m) => `${m.label}: ${m.count} [${m.path}]`).join(", ")}); maximum is 1%`,
  };
}

/** Evaluates badged models that stayed explicitly empty after retry (`unreadable`)
 * against the 30% yard-wide cap, and collects donor slugs + fully-read models. */
export function urgiisUnreadableModelCoverage(
  entries: readonly UrgiisEntry[],
  tenant: UrgiisTenant,
  closingModels?: readonly UrgiisControl[],
  extraUnreadableUrl?: string,
) {
  const models =
    closingModels ??
    entries.flatMap((e) => (e.kind === "menu" ? e.controls : []));
  const advertised = models.reduce((n, m) => n + m.count, 0);
  const unreadableUrls = new Set(
    entries.flatMap((e) =>
      e.kind === "model" && e.freshness.kind === "unreadable" ? [e.url] : [],
    ),
  );
  if (extraUnreadableUrl) unreadableUrls.add(extraUnreadableUrl);

  const unreadable = models.filter(
    (model) =>
      model.count > 0 && unreadableUrls.has(tenant.origin + model.path),
  );
  const count = unreadable.reduce((n, m) => n + m.count, 0);
  const slugs = [
    ...new Set(
      unreadable
        .map((m) => urgiisModelSlug(m.path, tenant))
        .filter((slug) => slug.includes("/")),
    ),
  ];

  const tasks = urgiisTasks(entries, tenant);
  const readModels: { make: string; model: string }[] = [];
  if (slugs.length > 0) {
    const seen = new Set<string>();
    entries.forEach((entry, i) => {
      const task = tasks[i];
      if (
        entry.kind !== "model" ||
        task?.kind !== "model" ||
        entry.freshness.kind !== "read"
      )
        return;
      const key = `${task.make.label}\0${task.model.label}`;
      if (seen.has(key)) return;
      seen.add(key);
      readModels.push({ make: task.make.label, model: task.model.label });
    });
  }

  return {
    advertised,
    unreadable,
    count,
    slugs,
    readModels,
    blocked:
      advertised === 0
        ? count > 0
        : count * 100 > advertised * URGIIS_UNREADABLE_MODEL_LIMIT_PERCENT,
    message: `${count}/${advertised} advertised donors are in unreadable models (${unreadable.map((m) => `${m.label}: ${m.count} [${m.path}]`).join(", ")}); maximum is ${URGIIS_UNREADABLE_MODEL_LIMIT_PERCENT}%`,
  };
}
