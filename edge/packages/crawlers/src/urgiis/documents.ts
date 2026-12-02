import {
  attribute as attr,
  hasClass as cls,
  elements,
  singleRegion as region,
  visibleText as text,
  stripInventoryRawText,
} from "../inventory-html.ts";
import type { UrgiisRecord } from "./record.ts";
import type { UrgiisTenant } from "./tenant.ts";

export function nativeDocument(raw: string, site: UrgiisTenant) {
  if (Buffer.byteLength(raw) > 4 * 1024 * 1024) throw new Error("IIS document exceeds 4 MiB");
  const html = stripInventoryRawText(raw);

  if (
    ![/<html\b/gi, /<body\b/gi, /<\/body\s*>/gi, /<\/html\s*>/gi].every(
      (pattern) => [...html.matchAll(pattern)].length === 1,
    ) ||
    !/<\/body\s*>\s*<\/html\s*>\s*$/i.test(html)
  )
    throw new Error("IIS document is incomplete");

  const ids = [
    ...raw.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi),
  ].flatMap((match) =>
    [...(match[1] ?? "").matchAll(/\bvar\s+urgid\s*=\s*(['"])(.*?)\1\s*;/g)].map((id) => id[2]),
  );

  if (!ids.length || ids.some((id) => id !== site.urgid))
    throw new Error("IIS supplier identity changed for " + site.code);

  return html;
}

export function checkOwner(raw: string, site: UrgiisTenant) {
  const visible = text(nativeDocument(raw, site)).replace(/’/g, "'");

  if (!site.ownerClaims.every((claim) => visible.includes(claim)))
    throw new Error("Official yard ownership or address changed for " + site.code);
}

export function inventory(raw: string, site: UrgiisTenant) {
  return region(nativeDocument(raw, site), (tag) => attr(tag, "id") === "iiscont");
}

function hasContinuation(raw: string) {
  for (const match of raw.matchAll(/<(a|button)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi)) {
    const attrs = match[2] ?? "";

    if (
      /paginat|page-link|page-numbers|load.?more/i.test(attr(attrs, "class") ?? "") ||
      /\b(?:next|prev|last)\b/i.test(attr(attrs, "rel") ?? "") ||
      /[?&](?:page|paged|p|offset|start)=\d+|\/page\/\d+(?:[/?#]|$)/i.test(
        attr(attrs, "href") ?? "",
      ) ||
      /^(?:next(?: page)?|previous(?: page)?|load more|show more)$/i.test(text(match[3] ?? ""))
    )
      return true;
  }

  for (const [tag] of raw.matchAll(/<(?:div|nav|ul|li|button|input)\b[^>]*>/gi))
    if (
      /paginat|page-numbers|load.?more/i.test(attr(tag, "class") ?? "") ||
      ["data-next-page", "data-next-url", "data-next-cursor"].some((key) => attr(tag, key) !== null)
    )
      return true;

  for (const match of text(raw).matchAll(
    /\b(?:displaying|showing)\s+(\d+)(?:\s*-\s*(\d+))?\s+of\s+(\d+)/gi,
  ))
    if (Number(match[2] ?? match[1]) < Number(match[3])) return true;

  return false;
}

export function terminal(html: string) {
  const bounded = html.replace(
    /<button\b[^>]*class=["'][^"']*aps-gallery-carousel-control[^"']*["'][^>]*>[\s\S]*?<\/button\s*>/gi,
    (literal: string) => {
      const tag = literal.slice(0, literal.indexOf(">") + 1);

      return ["#apsPartsGalleryCarousel", "#apsLaGalleryCarousel"].includes(
        attr(tag, "data-bs-target") ?? "",
      ) &&
        ["next", "prev"].includes(attr(tag, "data-bs-slide") ?? "") &&
        ["href", "rel", "data-next-page", "data-next-url", "data-next-cursor"].every(
          (key) => attr(tag, key) === null,
        )
        ? ""
        : literal;
    },
  );

  if (hasContinuation(bounded))
    throw new Error("IIS has unread continuation controls; preserve prior inventory");
}

// An empty arrivals window can omit every listing element while retaining the
// plugin inquiry modal. Model pages always require their own inventory evidence.
function omittedArrivals(html: string) {
  const tags = html.match(/<[a-z][^>]*>/gi) ?? [];

  return (
    tags.filter((tag) => attr(tag, "id") === "inquireModal").length === 1 &&
    !tags.some(
      (tag) =>
        ["dev-table-filter", "vehicleCount", "filteredvehicleCount"].includes(
          attr(tag, "id") ?? "",
        ) ||
        [
          "card-deck",
          "card-price",
          "car-details",
          "aps-la-card-premium",
          "aps-la-car-details",
        ].some((name) => cls(tag, name)),
    )
  );
}

export function cards(raw: string, site: UrgiisTenant, surface: "model" | "arrivals" = "model") {
  const html = surface === "model" ? inventory(raw, site) : nativeDocument(raw, site);

  if (surface === "arrivals") {
    const titles = elements(html, "title");
    const title = text(titles[0]?.body ?? "");

    const higginsTitle =
      site.code === "higgins" && title === "New Arrivals, Recycled Vehicles - Higgins Auto Parts";

    if (
      titles.length !== 1 ||
      (!higginsTitle && !/\b(?:recent|latest)(?: vehicle)? arrivals\b/i.test(title))
    )
      throw new Error("IIS native arrivals title is missing or changed");
  }

  terminal(html);
  const premium = elements(html, "div", (t) => cls(t, "aps-la-card-premium"));
  const legacy = elements(html, "div", (t) => cls(t, "card-price"));

  if (premium.length && legacy.length)
    throw new Error("IIS donor page mixes incompatible card layouts");
  const blocks = premium.length ? premium : legacy;

  const empty =
    /No Results(?: Found)?[.\s]*Try Browsing Our Parts Or Search Again/i.test(text(html)) ||
    (surface === "arrivals" && omittedArrivals(html));

  if ((!blocks.length && !empty) || (blocks.length && empty))
    throw new Error("IIS donor cards missing or contradict explicit empty result");

  const detailsCount = elements(
    html,
    "div",
    (t) => cls(t, "aps-la-car-details") || cls(t, "car-details"),
  ).length;

  if (detailsCount !== blocks.length)
    throw new Error("IIS identity regions exist outside accounted donor cards");

  if (blocks.length >= 500) throw new Error("IIS native 500-card boundary reached");

  const records = blocks.map(({ body }): UrgiisRecord => {
    const details = region(body, (t) =>
      cls(t, premium.length ? "aps-la-car-details" : "car-details"),
    );

    const fields = new Map<string, string[]>();

    const add = (label: string, value: string) => {
      const key = text(label)
        .replace(/\s*:\s*$/, "")
        .toLowerCase();

      fields.set(key, [...(fields.get(key) ?? []), text(value)]);
    };

    for (const m of details.matchAll(
      /<(?:b|strong)\b[^>]*>([\s\S]*?)<\/(?:b|strong)\s*>([\s\S]*?)<br\s*\/?\s*>/gi,
    ))
      add(m[1] ?? "", m[2] ?? "");

    if (premium.length) {
      for (const stat of elements(details, "div", (t) => cls(t, "aps-la-stat-premium")))
        add(
          elements(stat.body, "div", (t) => cls(t, "aps-la-stat-label"))[0]?.body ?? "",
          elements(stat.body, "div", (t) => cls(t, "aps-la-stat-value"))[0]?.body ?? "",
        );

      for (const y of elements(details, "div", (t) => cls(t, "aps-la-right-val-premium")))
        if (text(y.body).startsWith("Year")) add("year", text(y.body).replace(/^Year\s*/, ""));

      for (const title of elements(details, "h3", (t) => cls(t, "aps-la-title-premium")))
        add("make/model", title.body);

      for (const vin of elements(details, "p", (t) => cls(t, "aps-la-subtitle-premium--vin")))
        add("vin", text(vin.body).replace(/^VIN\s*:\s*/i, ""));
    }

    // Some older IIS templates print Vin : outside bold labels.
    if (!fields.has("vin")) {
      const match = text(details).match(/\bVin\s*:\s*([^ ]*)/i);

      if (match) add("vin", match[1] ?? "");
    }

    const optional = (label: string) => {
      const vs = [...new Set(fields.get(label) ?? [])].filter(Boolean);

      return vs.length === 1 ? (vs[0] ?? null) : null;
    };

    const destinations = elements(body, "a")
      .filter(
        (a) =>
          /^See Parts\b/i.test(text(a.body)) ||
          cls(a.tag, "aps-la-card-link-premium") ||
          cls(a.tag, "aps-la-parts-btn"),
      )
      .map((a) => URL.parse(attr(a.tag, "href") ?? "", site.origin)?.href ?? "");

    const inquiries = [...body.matchAll(/<[^/!][^>]*>/g)].flatMap(([t]) => {
      const v = attr(t, "data-vehicle");

      return v === null ? [] : [v];
    });

    const imageBody = elements(body, "div", (t) => cls(t, "card-img"))[0]?.body ?? body;
    const tag = [...imageBody.matchAll(/<img\b[^>]*>/gi)][0]?.[0];

    const record = {
      years: fields.get("year") ?? [],
      titles: fields.get("make/model") ?? [],
      vins: fields.get("vin") ?? [],
      inquiries,
      destinations,
      stock: optional("stock") ?? optional("stock #"),
      image: tag ? optionalImage(tag) : null,
      date: optional("enter date"),
    };

    const purchaseDate = optional("purchase date");

    return purchaseDate === null ? record : { ...record, purchaseDate };
  });

  return records;
}

function optionalImage(tag: string): string | null {
  try {
    return attr(tag, "data-src") ?? attr(tag, "src");
  } catch {
    return null;
  }
}
