import { createHash } from "node:crypto";
import { Schema } from "effect";
import { inventoryHtmlAttribute, stripInventoryRawText, elements } from "../inventory-html.ts";
import { BIGTRUCKPAGE_CATALOG_PATH, BIGTRUCKPAGE_YARD, bigtruckpageCatalogUrl } from "./yard.ts";
import { anchors, href, sellerLinks, text, readNative } from "./native.ts";
import { TruckCard, readCard } from "./card.ts";

const integer = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

export const Catalog = Schema.Struct({
  page: integer(1, 500),
  lastPage: integer(1, 500),
  total: integer(1, 10_000),
  fingerprint: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  records: Schema.Array(TruckCard).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
}).check(
  Schema.makeFilter(
    (c) =>
      c.lastPage === Math.ceil(c.total / 20) &&
      c.page <= c.lastPage &&
      c.records.length === Math.min(20, c.total - (c.page - 1) * 20) &&
      new Set(c.records.map((r) => r.url)).size === c.records.length,
  ),
);

function parseCatalog(html: string, page: number) {
  const clean = stripInventoryRawText(html);

  if (Buffer.byteLength(html) > 4 * 1024 * 1024 || !/<\/html>\s*$/i.test(clean))
    throw new Error("BigTruckPage document is oversized or truncated");

  // Keep React's explicit text-node boundaries. Removing them would merge
  // multiword native makes with their models.
  const rendered = html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, (comment) => (comment === "<!-- -->" ? comment : ""));

  const mains = [...rendered.matchAll(/<main\b[^>]*>([\s\S]*?)<\/main>/gi)];
  const main = mains[0]?.[1];

  if (mains.length !== 1 || main === undefined || /<main\b/i.test(main))
    throw new Error("BigTruckPage main inventory is missing or incomplete");
  const headings = [...main.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)];

  if (
    headings.length !== 1 ||
    text(headings[0]?.[1] ?? "") !== "Dismantling trucks from " + BIGTRUCKPAGE_YARD.name ||
    sellerLinks(headings[0]?.[1] ?? "") !== 1 ||
    !text(main).includes(
      "Select a donor truck by make, model, or VIN. Click a listing to browse parts from that vehicle.",
    )
  )
    throw new Error("BigTruckPage native seller or donor inventory scope changed");

  const forms = [...main.matchAll(/(<form\b[^>]*>)([\s\S]*?)<\/form>/gi)];

  const filters = [
    ...(forms[0]?.[2] ?? "").matchAll(/<(?:input|select|textarea|button)\b[^>]*>/gi),
  ];

  if (
    forms.length !== 1 ||
    inventoryHtmlAttribute(forms[0]?.[1] ?? "", "method") !== "get" ||
    filters.filter(([tag]) => inventoryHtmlAttribute(tag, "name") !== null).length !== 4 ||
    ![
      ["q", ""],
      ["vin", ""],
      ["make", "ALL"],
      ["model", "ALL"],
    ].every(([name, value]) => {
      const matches = filters.filter(([tag]) => inventoryHtmlAttribute(tag, "name") === name);

      return (
        matches.length === 1 && inventoryHtmlAttribute(matches[0]?.[0] ?? "", "value") === value
      );
    })
  )
    throw new Error(
      "BigTruckPage catalog filters are missing, repeated or active; a filtered subset cannot establish complete inventory",
    );

  const totals = [...main.matchAll(/<span\b[^>]*>(\d+)<!-- --> donor trucks<\/span>/g)];

  const pagination = [
    ...main.matchAll(/<span\b[^>]*>Page <!-- -->(\d+)<!-- -->\/<!-- -->(\d+)<\/span>/g),
  ];

  const total = Number(totals[0]?.[1]);
  const lastPage = Number(pagination[0]?.[2]);

  if (totals.length !== 1 || pagination.length !== 1 || Number(pagination[0]?.[1]) !== page)
    throw new Error("BigTruckPage total or requested page is unverified");

  const selects = [...main.matchAll(/(<select\b[^>]*>)([\s\S]*?)<\/select>/gi)].filter(
    (match) => inventoryHtmlAttribute(match[1] ?? "", "aria-label") === "Items per page",
  );

  if (
    selects.length !== 1 ||
    !/<option value="20" selected="">20<!-- --> \/ page<\/option>/.test(selects[0]?.[2] ?? "")
  )
    throw new Error("BigTruckPage native 20-row page size changed");

  const cards = elements(
    main,
    "div",
    (tag) => inventoryHtmlAttribute(tag, "class")?.split(/\s+/).includes("if-steel-card") ?? false,
  );

  const records = cards.map(({ tag, body }) => readCard(tag + body + "</div>"));

  const donorLinks = anchors(main).filter((match) => {
    const url = URL.parse(href(match[1] ?? "") ?? "");

    return url?.pathname.startsWith(BIGTRUCKPAGE_CATALOG_PATH + "/");
  });

  if (
    donorLinks.length !== records.length ||
    [...main.matchAll(/<h3\b/gi)].length !== records.length
  )
    throw new Error("BigTruckPage donor cards or URLs are incomplete");

  const pageLinks = anchors(main).filter((match) => {
    const url = URL.parse(href(match[1] ?? "") ?? "");

    return url?.pathname === BIGTRUCKPAGE_CATALOG_PATH && text(match[2] ?? "") !== "Reset";
  });

  if (
    pageLinks.length !== lastPage ||
    pageLinks.some(
      (match, index) =>
        href(match[1] ?? "") !== bigtruckpageCatalogUrl(index + 1) ||
        text(match[2] ?? "") !== String(index + 1) ||
        (inventoryHtmlAttribute(match[1] ?? "", "class")
          ?.split(/\s+/)
          .includes("if-molten") ?? false) !==
          (index + 1 === page),
    )
  )
    throw new Error("BigTruckPage native pagination is not a contiguous terminal graph");

  return Schema.decodeUnknownSync(Catalog)({
    page,
    lastPage,
    total,
    records,
    fingerprint: createHash("sha256").update(html).digest("hex"),
  });
}

export const readCatalogPage = (raw: string, page: number) =>
  readNative(bigtruckpageCatalogUrl(page), () => parseCatalog(raw, page));
