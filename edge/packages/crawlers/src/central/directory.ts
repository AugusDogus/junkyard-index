import { attribute, visibleText as centralText } from "../inventory-html.ts";
import { centralClass, centralDivs, inventory, oneText } from "./html.ts";
import { CENTRAL_MAKES, CENTRAL_ORIGIN, centralBrowsePath } from "./paths.ts";
import { centralHash, decodeControl, type CentralControl } from "./records.ts";

export function parseCentralRoot(raw: string): string {
  const html = inventory(raw);
  const text = centralText(html);

  const directory = [...html.matchAll(/<a\b[^>]*>/gi)].some(
    ([tag]) => URL.parse(attribute(tag, "href") ?? "", CENTRAL_ORIGIN)?.href === CENTRAL_MAKES,
  );

  if (
    !text.includes("245 Davis Road") ||
    !text.includes("Franklin") ||
    !text.includes("07416") ||
    !text.includes("On-Site") ||
    !directory
  )
    throw new Error(
      "Central official physical address, on-site catalog scope or directory link changed",
    );

  // A new donor/arrival surface must be classified before it can be omitted.
  if (
    /aps-la-card-premium|card-price/.test(html) ||
    /<a\b[^>]*>[\s\S]*?(?:Latest|Recent) Arrivals/i.test(html)
  )
    throw new Error("Central homepage now publishes an unclassified donor or arrival surface");

  return centralHash(["DD15", "245 Davis Road", "Franklin", "NJ", "07416"]);
}

export function parseCentralDirectory(
  raw: string,
  kind: "makes" | "models",
  parent?: CentralControl,
): CentralControl[] {
  const html = inventory(raw);

  if (
    centralDivs(html, "aps-la-card-premium").length ||
    centralDivs(html, "aps-la-card-wrapper").length
  )
    throw new Error("Central directory publishes an unclassified donor surface");
  const controls: CentralControl[] = [];

  for (const match of html.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/gi)) {
    if (
      centralClass(match[1] ?? "", "iis-center-block") &&
      !centralClass(match[1] ?? "", kind === "makes" ? "aps-make-link" : "aps-model-link")
    )
      throw new Error("Central native directory contains an unclassified control");

    if (!centralClass(match[1] ?? "", kind === "makes" ? "aps-make-link" : "aps-model-link"))
      continue;
    const body = match[2] ?? "";
    const label = oneText(body, "span", "aps-make-link__label");
    const count = oneText(body, "span", "aps-make-link__count");

    const path = centralBrowsePath(
      attribute(match[1] ?? "", "href") ?? "",
      kind === "makes" ? 1 : 2,
    );

    if (
      !path ||
      !/^\d+$/.test(count) ||
      (parent && !path.startsWith(parent.path.replace(/\/$/, "") + "/"))
    )
      throw new Error("Central published directory path, badge or make binding changed");
    controls.push(decodeControl({ path, label, count: Number(count) }));
  }

  if (
    !controls.length ||
    controls.length > (kind === "makes" ? 64 : 128) ||
    new Set(controls.map((control) => control.path)).size !== controls.length
  )
    throw new Error("Central published directory is empty, oversized or repeats a destination");

  return controls;
}
