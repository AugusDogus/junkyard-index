import { Schema } from "effect";
import {
  attribute,
  hasClass,
  elements,
  visibleText,
  stripInventoryRawText,
} from "../inventory-html.ts";
import { calendarDate } from "../vinplus/date.ts";
import { ALSAUTO_API, ALSAUTO_CATALOG, ALSAUTO_MAX_BODY_BYTES } from "./yard.ts";

const decodeResponse = Schema.decodeUnknownSync(Schema.Struct({ html: Schema.NonEmptyString }), {
  onExcessProperty: "error",
});

const decodeMakes = Schema.decodeUnknownSync(
  Schema.Array(Schema.NonEmptyString.check(Schema.isMaxLength(100))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(128),
  ),
);

function vehiclePhoto(raw: string | null): string | null {
  if (!raw) return null;
  const url = URL.parse(raw);

  return url &&
    url.origin === "https://cs.copart.com" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    /^\/v1\/AUTH_svc\.pdoc\d+\/lpp\/\d{4}\/[a-f0-9]+_thb\.jpg$/i.test(url.pathname)
    ? url.href
    : null;
}

export interface AlsautoRecord {
  year: number;
  make: string;
  model: string;
  vin: string;
  lot: string;
  acquired: string;
  imageUrl: string | null;
}

export interface AlsautoPage {
  page: number;
  total: number;
  makes: string[];
  next: number | null;
  records: AlsautoRecord[];
}

const text = (html: string, tag: string, name: string): string => {
  const matches = elements(html, tag, (opening) => hasClass(opening, name));

  if (matches.length !== 1) throw new Error(`Expected one Al's ${name}`);

  return visibleText(matches[0]?.body ?? "");
};

function widget(raw: string): string {
  const clean = stripInventoryRawText(raw);
  const regions = elements(clean, "div", (tag) => attribute(tag, "id") === "als-vehicles-widget");
  const region = regions[0];

  if (
    regions.length !== 1 ||
    !region ||
    attribute(region.tag, "data-ajax-url") !== ALSAUTO_API ||
    attribute(region.tag, "data-month-base") !== "/latest-inventory"
  )
    throw new Error("Al's public inventory widget or endpoint changed");
  const visible = visibleText(region.body);

  if (
    !visible.includes("AL'S AUTO SALVAGE / PARTS INVENTORY") ||
    !visible.includes("Dismantled for used parts, not sold complete. Call to confirm availability.")
  )
    throw new Error("Al's active own-yard parts inventory assertion changed");

  return region.body;
}

function makes(html: string): string[] {
  const selects = elements(html, "select", (tag) => attribute(tag, "name") === "make");

  if (selects.length !== 1) throw new Error("Al's make directory is missing or ambiguous");

  const result = elements(selects[0]?.body ?? "", "option")
    .map(({ tag }) => attribute(tag, "value"))
    .filter((value) => value !== "");

  const parsed = [...decodeMakes(result)];

  if (new Set(parsed).size !== parsed.length)
    throw new Error("Al's make directory repeats a selector");

  return parsed;
}

export function parseAlsautoOwner(raw: string): string[] {
  if (
    Buffer.byteLength(raw) > ALSAUTO_MAX_BODY_BYTES ||
    !/<\/body\s*>\s*<\/html\s*>\s*$/i.test(raw)
  )
    throw new Error("Al's owner document is oversized or incomplete");

  const html = stripInventoryRawText(raw),
    visible = visibleText(html);

  const canonicals = [...html.matchAll(/<link\b[^>]*>/gi)].filter(
    ([tag]) => attribute(tag, "rel") === "canonical",
  );

  if (
    canonicals.length !== 1 ||
    attribute(canonicals[0]?.[0] ?? "", "href") !== ALSAUTO_CATALOG ||
    !["Al's Auto Salvage", "10942 S 124th Street", "Franklin, WI 53132", "(414) 425-1890"].every(
      (claim) => visible.includes(claim),
    )
  )
    throw new Error("Al's inventory destination or physical yard ownership changed");

  return makes(widget(html));
}

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function date(value: string): string {
  const match = /^([A-Z][a-z]{2}) (\d{1,2}), (\d{4})$/.exec(value);

  const parsed = match
    ? calendarDate(Number(match[3]), months.indexOf(match[1] ?? "") + 1, Number(match[2]))
    : null;

  if (!parsed) throw new Error("Al's acquisition date is invalid: " + value);

  return parsed;
}

/** The cached HTML route ignores query pagination. Only the published AJAX
 * filter endpoint supplies the requested page and an explicit active total. */
export function parseAlsautoPage(raw: string, page: number): AlsautoPage {
  if (Buffer.byteLength(raw) > ALSAUTO_MAX_BODY_BYTES)
    throw new Error("Al's inventory response exceeds 256 KiB");
  const response = decodeResponse(JSON.parse(raw));

  const html = widget(response.html),
    selectors = makes(html);

  const totalMatch = /^([\d,]+) vehicles$/.exec(text(html, "span", "als-results-count"));
  const total = Number(totalMatch?.[1]?.replaceAll(",", ""));

  if (!Number.isSafeInteger(total) || total < 1 || total > 960)
    throw new Error("Al's total is missing or exceeds the qualified 40-page bound");
  const last = Math.ceil(total / 24);

  if (page < 1 || page > last)
    throw new Error("Al's requested page is outside the active inventory");
  const navs = elements(html, "nav", (tag) => hasClass(tag, "als-widget-pages"));

  if (navs.length !== 1) throw new Error("Al's complete pagination control is missing");
  const anchors = elements(navs[0]?.body ?? "", "a");
  const current = anchors.filter(({ tag }) => attribute(tag, "aria-current") === "page");

  if (current.length !== 1 || visibleText(current[0]?.body ?? "") !== String(page))
    throw new Error("Al's endpoint returned the wrong current page");

  for (const anchor of anchors) {
    if (!/^\/latest-inventory\?page=[1-9]\d*$/.test(attribute(anchor.tag, "href") ?? ""))
      throw new Error("Al's pagination gained an unclassified filter or destination");
  }

  const next = anchors.filter(({ body }) => visibleText(body) === "Next");

  if (
    page < last
      ? next.length !== 1 ||
        attribute(next[0]?.tag ?? "", "href") !== `/latest-inventory?page=${page + 1}`
      : next.length !== 0
  )
    throw new Error("Al's pagination ends early or does not advance by one page");
  const articles = elements(html, "article");

  if (
    articles.length !== (page === last ? total - (page - 1) * 24 : 24) ||
    articles.some(({ tag }) => !hasClass(tag, "als-widget-card"))
  )
    throw new Error("Al's page has missing, extra or unclassified donor cards");

  const records = articles.map(({ body }): AlsautoRecord => {
    const headings = elements(body, "h3");

    if (headings.length !== 1) throw new Error("Al's donor title is missing or ambiguous");

    const title = visibleText(headings[0]?.body ?? ""),
      yearMatch = /^(\d{4}) (.+)$/.exec(title);

    const remainder = yearMatch?.[2] ?? "";

    // Two native Nissan titles use the acquisition abbreviation NISS.
    const make = [...selectors, ...(selectors.includes("NISSAN") ? ["NISS"] : [])]
      .sort((a, b) => b.length - a.length)
      .find((label) => remainder.startsWith(label + " "));

    if (!yearMatch || !make)
      throw new Error("Al's donor title does not match its published make directory: " + title);
    const definitions = elements(body, "dl");

    if (definitions.length !== 1) throw new Error("Al's donor metadata is missing");
    const labels = elements(definitions[0]?.body ?? "", "dt").map(({ body }) => visibleText(body));
    const values = elements(definitions[0]?.body ?? "", "dd");

    if (
      JSON.stringify(labels) !== JSON.stringify(["VIN", "Lot #", "Acquired"]) ||
      values.length !== 3
    )
      throw new Error("Al's donor fields changed");

    const vinBody = values[0]?.body ?? "",
      vins = elements(vinBody, "span", (tag) => hasClass(tag, "als-vin-text"));

    // Missing VINs are explicitly displayed as 'Not listed', without a span.
    const vin = vins.length === 1 ? visibleText(vins[0]?.body ?? "") : visibleText(vinBody);

    if (vins.length > 1 || (!vins.length && vin !== "Not listed"))
      throw new Error("Al's donor VIN field is ambiguous");
    const lot = visibleText(values[1]?.body ?? "");

    if (!/^\d{8}$/.test(lot)) throw new Error("Al's native lot identity changed");

    return {
      imageUrl:
        elements(body, "div", (tag) => hasClass(tag, "als-widget-image"))
          .flatMap(({ body }) => [...body.matchAll(/<img\b[^>]*>/gi)])
          .filter(([tag]) => attribute(tag, "alt") === title)
          .map(([tag]) => vehiclePhoto(attribute(tag, "src")))
          .find((url) => url !== null) ?? null,
      year: Number(yearMatch[1]),
      make,
      model: remainder.slice(make.length + 1),
      vin,
      lot,
      acquired: date(visibleText(values[2]?.body ?? "")),
    };
  });

  return {
    page,
    total,
    makes: selectors,
    next: page < last ? page + 1 : null,
    records,
  };
}
