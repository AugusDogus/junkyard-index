import { Schema } from "effect";
import {
  attribute as attr,
  hasClass as cls,
  elements,
  singleRegion as region,
  visibleText as text,
} from "../inventory-html.ts";
import { inventory, terminal } from "./documents.ts";
import { UrgiisControl } from "./record.ts";
import { urgiisOwnedUrl, type UrgiisTenant } from "./tenant.ts";

function browsePath(raw: string, depth: number, site: UrgiisTenant) {
  const url = urgiisOwnedUrl(raw, site);
  const parts = url?.pathname.split("/").filter(Boolean);

  if (!url || parts?.length !== depth + 1 || parts[0] !== site.pathStyle) return null;

  // WordPress serves the used-parts make directory with a trailing slash.
  return site.pathStyle === "used-parts" && depth === 1
    ? url.pathname.replace(/\/?$/, "/")
    : url.pathname;
}

export function directory(
  raw: string,
  site: UrgiisTenant,
  parent?: UrgiisControl,
): UrgiisControl[] {
  const html = inventory(raw, site);
  terminal(html);

  const menu = region(html, (t) =>
    parent ? attr(t, "id") === "menumodellist" : cls(t, "iisMakesMenu"),
  );

  const controls = elements(menu, "a").map((a) => {
    const badges = elements(
      a.body,
      "span",
      (t) => cls(t, "badge") || cls(t, "aps-make-link__count"),
    );

    const badge = badges[0];
    const count = text(badge?.body ?? "");
    const labels = elements(a.body, "span", (t) => cls(t, "aps-make-link__label"));

    const cleanLabel = labels.length
      ? text(labels[0]?.body ?? "")
      : text(
          a.body.replace(/(<span\b[^>]*>)[\s\S]*?<\/span\s*>/gi, (literal: string, tag: string) =>
            cls(tag, "badge") || cls(tag, "aps-make-link__count") ? "" : literal,
          ),
        );

    const path = browsePath(attr(a.tag, "href") ?? "", parent ? 2 : 1, site);

    if (
      !path ||
      !cleanLabel ||
      labels.length > 1 ||
      badges.length !== 1 ||
      !/^\d+$/.test(count) ||
      (parent && !path.startsWith(parent.path.replace(/\/$/, "") + "/"))
    )
      throw new Error(
        "IIS published directory control has invalid destination, parent, label or count",
      );

    return Schema.decodeUnknownSync(UrgiisControl)({
      path,
      label: cleanLabel,
      count: Number(count),
    });
  });

  if (
    !controls.length ||
    controls.length > 1024 ||
    new Set(controls.map((c) => c.path)).size !== controls.length
  )
    throw new Error("IIS directory is empty, oversized or repeats a destination");

  return controls;
}
