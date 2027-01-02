import {
  Region,
  VehicleResult,
  YardService,
  documentedOverride,
  inventoryVin,
  normalizeCanonicalMake,
  type CensusVehicle,
  type IngestionSource,
  type PageRequest,
  type RawRowObservation,
  type ReadOutcome,
  type RejectedRowObservation,
  type SiteConfig,
  type SourceDefinition,
  type UserAgentProfile,
  type YardDefinition,
  pageContacts,
  type ContactField,
} from "../engine/public.ts";

const TPI_MAX_PAGE = 400;
const TPI_PAGE_SIZE = 25;
const TPI_MAX_TOTAL = 10_000;
const TPI_DOCUMENT_LIMIT = 4 * 1024 * 1024;
const TPI_IMAGE_ORIGIN = "https://images.truckpartsinventory.com";

const TPI_NAMED_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["ndash", "\u2013"],
  ["mdash", "\u2014"],
  ["copy", "\u00a9"],
]);

const utf8Encoder = new TextEncoder();

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

export function tpiDecodeHtml(raw: string): string {
  return raw.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/giu, (entity: string, key: string) => {
    if (!key.startsWith("#")) {
      const value = TPI_NAMED_ENTITIES.get(key.toLowerCase());

      if (value === undefined) throw new Error(`Unsupported truck catalog entity ${entity}.`);

      return value;
    }

    const hex = /^#x/iu.test(key);
    const point = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);

    if (point <= 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) {
      throw new Error("Invalid truck catalog character reference.");
    }

    return String.fromCodePoint(point);
  });
}

export function tpiText(raw: string): string {
  return tpiDecodeHtml(raw.replace(/<[^>]*>/gu, " "))
    .replace(/\s+/gu, " ")
    .trim();
}

export function tpiLooseText(raw: string): string {
  return raw
    .replace(/<[^>]*>/gu, " ")
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/\s+/gu, " ")
    .trim();
}

export function tpiAttr(tag: string, name: string): string | null {
  const lower = name.toLowerCase();
  let found: string | null = null;
  let count = 0;

  for (const match of tag.matchAll(/([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu)) {
    if (match[1]?.toLowerCase() !== lower) continue;
    count += 1;
    found = match[2] ?? match[3] ?? match[4] ?? "";
  }

  if (count > 1) throw new Error(`Duplicate truck catalog HTML attribute ${name}.`);

  return count === 1 && found !== null ? tpiDecodeHtml(found).trim() : null;
}

export function tpiHasClass(tag: string, className: string): boolean {
  return (tpiAttr(tag, "class") ?? "").split(/\s+/u).includes(className);
}

export function tpiStripRawText(html: string): string {
  const clean = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");

  if (/<!--|<(?:script|style)\b/iu.test(clean)) {
    throw new Error("Unclosed truck catalog comment or raw-text element.");
  }

  return clean;
}

export function tpiBalancedDivs(html: string, matches: (tag: string) => boolean): string[] {
  const blocks: string[] = [];
  let start: number | null = null;
  let depth = 0;

  for (const match of html.matchAll(/<\/?div\b[^>]*>/giu)) {
    const tag = match[0];
    const closing = /^<\//u.test(tag);

    if (start === null) {
      if (!closing && matches(tag)) {
        start = match.index ?? 0;
        depth = 1;
      }
    } else if (closing) {
      depth -= 1;

      if (depth === 0) {
        blocks.push(html.slice(start, (match.index ?? 0) + tag.length));
        start = null;
      }
    } else {
      if (matches(tag)) throw new Error("Nested truck catalog inventory block.");
      depth += 1;
    }
  }

  if (start !== null) throw new Error("Unclosed truck catalog inventory block.");

  return blocks;
}

export interface TpiParsedRecord {
  readonly id: string;
  readonly title: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly vin: string;
  readonly stockNumber: string | null;
  readonly imageUrl: string | null;
  readonly detailsUrl: string;
  readonly condition: "Salvage" | "Complete";
  readonly engine: string | null;
}

export interface TpiParsedPage {
  readonly page: number;
  readonly rangeStart: number;
  readonly rangeEnd: number;
  readonly total: number;
  readonly salvageTotal: number;
  readonly completeTotal: number;
  readonly lastPage: number;
  readonly nextUrl: string | null;
  readonly records: readonly TpiParsedRecord[];
}

export interface TpiSourceConfig {
  readonly source: IngestionSource;
  readonly label: string;
  readonly baseUrl: string;
  readonly listPath: string;
  readonly detailPath: string;
  readonly photoAccount: string;
  readonly filterMode: "salvage-only" | "unfiltered-all";
  readonly userAgentProfile?: UserAgentProfile | undefined;
  readonly pacingProfile?: "end-to-start-4s" | "end-to-start-1600ms" | undefined;
  readonly maxDocumentBytes?: number | undefined;
  readonly requireDetailControl: boolean;
  readonly detailHeadingContainerClass?: string | undefined;
  readonly requireTitleYmmMatch?: boolean | undefined;
  readonly rejectPlaceholderPhotoNames?: boolean | undefined;
  readonly verifyOwnership: (html: string) => string | null;
  /** Yard contact details the first listing page shows. */
  readonly contactFields?: readonly ContactField[] | undefined;
  readonly normalizeStock: (raw: string | null) => string | null;
  readonly normalizeEngine: (raw: string | null) => string | null;
  readonly isMissingMakeOrModel: (value: string) => boolean;
  readonly yard: {
    readonly code: string;
    readonly name: string;
    readonly operator: string | null;
    readonly address: string;
    readonly city: string;
    readonly state: string;
    readonly postalCode: string;
    readonly phone: string | null;
    readonly email: string | null;
    readonly mapUrl?: string | undefined;
    readonly lat: number;
    readonly lng: number;
    readonly websiteUrl: string;
    readonly minimum: number;
  };
}

type TpiControlExpectation = {
  readonly id: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly vin: string;
  readonly stockNumber: string | null;
};

export type TpiPlatformState = {
  readonly total: number | null;
  readonly salvageTotal: number | null;
  readonly lastPage: number | null;
  readonly expectedNextPage: number;
  readonly duplicatesSeen: number;
  readonly completeConflictsQuarantined: number;
  readonly controlCheck: TpiControlExpectation | null;
  readonly seenIds: readonly string[];
  readonly vinSigs: { readonly [vin: string]: string };
};

function tpiListPageUrl(config: TpiSourceConfig, page: number): string {
  const base = `${config.baseUrl}${config.listPath}`;

  if (config.filterMode === "salvage-only") {
    return page === 1 ? `${base}?f-condition=nw` : `${base}?f-condition=nw&page_number=${page}`;
  }

  return page === 1 ? base : `${base}?page_number=${page}`;
}

function validateNavigationUrl(raw: string, page: number, config: TpiSourceConfig): string {
  const url = URL.parse(raw, config.baseUrl);

  if (
    url === null ||
    url.origin !== config.baseUrl ||
    url.pathname !== config.listPath ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.hash.length > 0
  ) {
    throw new Error("Truck catalog pagination left the verified native traversal.");
  }

  if (config.filterMode === "salvage-only") {
    if (
      url.searchParams.getAll("f-condition").length !== 1 ||
      url.searchParams.get("f-condition") !== "nw" ||
      url.searchParams.getAll("page_number").length !== 1 ||
      url.searchParams.get("page_number") !== String(page) ||
      [...url.searchParams.keys()].some((k) => k !== "f-condition" && k !== "page_number")
    ) {
      throw new Error("Truck catalog pagination left the verified native Salvage traversal.");
    }

    return url.href;
  }

  if (page === 1) {
    if (url.search !== "") {
      throw new Error("Truck catalog page 1 pagination left the unfiltered traversal.");
    }

    return url.href;
  }

  if (url.search !== `?page_number=${page}` || page < 2 || page > TPI_MAX_PAGE) {
    throw new Error("Truck catalog pagination left the unfiltered traversal.");
  }

  return url.href;
}

function parseDetailUrlId(raw: string, config: TpiSourceConfig): string | null {
  const url = URL.parse(raw, config.baseUrl);

  if (
    url === null ||
    url.origin !== config.baseUrl ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.hash.length > 0
  ) {
    return null;
  }

  const normalizedDetail = config.detailPath.replace(/\/$/u, "");

  if (url.pathname !== config.detailPath && url.pathname !== normalizedDetail) {
    return null;
  }

  if (
    url.searchParams.getAll("truck").length !== 1 ||
    [...url.searchParams.keys()].some((k) => k !== "truck")
  ) {
    return null;
  }

  const id = url.searchParams.get("truck");

  return id !== null && /^[1-9]\d{0,11}$/u.test(id) ? id : null;
}

function parsePhotoUrl(raw: string | null, config: TpiSourceConfig): string | null {
  if (raw === null || raw.length > 4096) return null;
  const url = URL.parse(raw);

  if (
    url === null ||
    url.origin !== TPI_IMAGE_ORIGIN ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0
  ) {
    return null;
  }

  if (config.rejectPlaceholderPhotoNames === true) {
    if (url.href !== raw) return null;

    const strictPattern = new RegExp(
      `^/trucks/${config.photoAccount}/[a-z0-9][a-z0-9._()-]*\\.(?:jpe?g|png|webp)$`,
      "iu",
    );

    if (!strictPattern.test(url.pathname)) return null;

    if (/(?:placeholder|loading|no[-_]?image)/iu.test(url.pathname)) return null;

    return url.href;
  }

  if (
    !url.pathname.startsWith(`/trucks/${config.photoAccount}/`) ||
    !/\.(?:jpe?g|png|webp)$/iu.test(url.pathname)
  ) {
    return null;
  }

  return url.href;
}

const SALVAGE_ONLY_LABELS = new Set([
  "Truck Make",
  "Truck Model",
  "Vin Number",
  "Lot Number",
  "Condition",
  "Engine Model",
]);

function parseTpiCard(cardHtml: string, config: TpiSourceConfig): TpiParsedRecord {
  const linkIds: string[] = [];

  for (const match of cardHtml.matchAll(/<a\b[^>]*>/giu)) {
    const href = tpiAttr(match[0], "href");
    const id = href !== null ? parseDetailUrlId(href, config) : null;

    if (id === null) {
      throw new Error("Truck donor link left its native detail destination.");
    }

    linkIds.push(id);
  }

  const id = linkIds[0];

  if (linkIds.length !== 3 || id === undefined || linkIds.some((value) => value !== id)) {
    throw new Error("Truck card must publish three consistent native donor links.");
  }

  const headings = [...cardHtml.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2>/giu)];

  if (headings.length !== 1) {
    throw new Error("Truck donor heading is missing or ambiguous.");
  }

  const title = tpiText(headings[0]?.[1] ?? "");
  const year = /^(\d{4})\s/u.exec(title)?.[1] ?? "";
  const fields = new Map<string, string>();

  if (config.filterMode === "unfiltered-all") {
    const labelCount = [...cardHtml.matchAll(/<h6\b[^>]*>([\s\S]*?)<\/h6>/giu)].filter((m) =>
      /:\s*$/u.test(tpiText(m[1] ?? "")),
    ).length;

    for (const pair of cardHtml.matchAll(
      /<div\b[^>]*>\s*<h6\b[^>]*>((?:(?!<\/h6\b)[\s\S])*)<\/h6>\s*<\/div>\s*<div\b[^>]*>([\s\S]*?)<\/div>/giu,
    )) {
      const label = tpiText(pair[1] ?? "").replace(/\s*:\s*$/u, "");

      if (fields.has(label)) throw new Error(`Repeated native truck field ${label}.`);
      fields.set(label, tpiText(pair[2] ?? ""));
    }

    if (fields.size !== labelCount || !fields.has("Condition")) {
      throw new Error("Native labeled truck fields are incomplete or ambiguous.");
    }
  } else {
    for (const pair of cardHtml.matchAll(
      /<div\b[^>]*>\s*<h6\b[^>]*>((?:(?!<\/h6\b)[\s\S])*)<\/h6>\s*<\/div>\s*<div\b[^>]*>\s*<p\b[^>]*>((?:(?!<\/p\b)[\s\S])*)<\/p>\s*<\/div>/giu,
    )) {
      const label = tpiText(pair[1] ?? "").replace(/\s*:\s*$/u, "");

      if (!SALVAGE_ONLY_LABELS.has(label)) continue;

      if (fields.has(label)) throw new Error(`Repeated native truck field ${label}.`);
      fields.set(label, tpiText(pair[2] ?? ""));
    }
  }

  const rawCondition = fields.get("Condition");

  if (config.filterMode === "salvage-only") {
    if (rawCondition !== "Salvage") {
      throw new Error("Non-Salvage donor appeared in the active wrecking catalog.");
    }
  } else if (rawCondition !== "Salvage" && rawCondition !== "Complete") {
    throw new Error("Native condition is outside the qualified Salvage/Complete scope.");
  }

  const condition: "Salvage" | "Complete" = rawCondition === "Complete" ? "Complete" : "Salvage";

  const images = [...cardHtml.matchAll(/<img\b[^>]*>/giu)];

  if (config.filterMode === "unfiltered-all" && images.length > 1) {
    throw new Error("Native card has ambiguous image claims.");
  }

  let imageUrl: string | null = null;

  for (const imgMatch of images) {
    const candidate = parsePhotoUrl(tpiAttr(imgMatch[0], "data-src"), config);

    if (candidate !== null) {
      imageUrl = candidate;
      break;
    }
  }

  return {
    id,
    title,
    year,
    make: fields.get("Truck Make") ?? "",
    model: fields.get("Truck Model") ?? "",
    vin: fields.get("Vin Number") ?? "",
    stockNumber: fields.get("Lot Number") || null,
    imageUrl,
    detailsUrl: `${config.baseUrl}${config.detailPath}?truck=${id}`,
    condition,
    engine: fields.get("Engine Model") || null,
  };
}

export function parseTpiListingPage(
  raw: string,
  requestedPage: number,
  config: TpiSourceConfig,
  expectedTotal?: number | null | undefined,
):
  | { readonly ok: true; readonly page: TpiParsedPage }
  | { readonly ok: false; readonly kind: "owner-changed"; readonly detail: string }
  | { readonly ok: false; readonly kind: "drift"; readonly detail: string } {
  const maxBytes = config.maxDocumentBytes ?? TPI_DOCUMENT_LIMIT;

  if (
    !Number.isSafeInteger(requestedPage) ||
    requestedPage < 1 ||
    requestedPage > TPI_MAX_PAGE ||
    utf8ByteLength(raw) > maxBytes ||
    !/<\/html\s*>\s*$/iu.test(raw)
  ) {
    throw new Error("Truck catalog page budget, size or complete HTML boundary is invalid.");
  }

  const html = tpiStripRawText(raw);
  const ownerError = config.verifyOwnership(html);

  if (ownerError !== null) return { ok: false, kind: "owner-changed", detail: ownerError };

  let salvageTotal = 0;
  let completeTotal = 0;

  if (config.filterMode === "salvage-only") {
    const headings = tpiBalancedDivs(html, (tag) => tpiHasClass(tag, "filter-title")).filter(
      (block) => tpiText(block) === "Current Filters",
    );

    const heading = headings[0];

    if (headings.length !== 1 || heading === undefined) {
      throw new Error("Native current filter heading is missing or ambiguous.");
    }

    const afterHeading = html.slice(html.indexOf(heading) + heading.length);

    const wellMatch = [...afterHeading.matchAll(/<div\b[^>]*>/giu)].find(([tag]) =>
      tpiHasClass(tag, "well"),
    );

    const current = wellMatch === undefined ? null : afterHeading.slice(0, wellMatch.index ?? 0);

    if (
      current === null ||
      tpiBalancedDivs(current, (tag) => tpiHasClass(tag, "filter-list")).length !== 1 ||
      tpiText(current.replace(/<a\b[^>]*>[\s\S]*?<\/a>/giu, "")) !== "Condition: Salvage"
    ) {
      throw new Error(
        "Native current filters must contain only Condition: Salvage; an additional active filter cannot establish complete inventory.",
      );
    }
  } else {
    const filters = tpiBalancedDivs(html, (tag) => tpiAttr(tag, "id") === "truck-filters");
    const filter = filters[0];

    if (filters.length !== 1 || filter === undefined) {
      throw new Error("Native current-filter boundary is missing or ambiguous.");
    }

    const wellMatch = [...filter.matchAll(/<div\b[^>]*>/giu)].find(([tag]) =>
      tpiHasClass(tag, "well"),
    );

    const current = wellMatch === undefined ? null : filter.slice(0, wellMatch.index ?? 0);

    const selections =
      current === null ? [] : tpiBalancedDivs(current, (tag) => tpiHasClass(tag, "filter-list"));

    if (
      current === null ||
      selections.length !== 1 ||
      tpiText(selections[0] ?? "") !== "" ||
      !["", "Current Filters RESET"].includes(tpiText(current))
    ) {
      throw new Error(
        "Additional active native filters cannot establish the complete unfiltered inventory.",
      );
    }

    const conditions = tpiBalancedDivs(html, (tag) => tpiAttr(tag, "id") === "conditionFilter");
    const conditionBlock = conditions[0];

    if (conditions.length !== 1 || conditionBlock === undefined) {
      throw new Error("Native condition census is missing or ambiguous.");
    }

    const facets: { readonly label: string; readonly href: string | null }[] = [];

    for (const match of conditionBlock.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/giu)) {
      facets.push({
        label: tpiText(match[2] ?? ""),
        href: tpiAttr(match[1] ?? "", "href"),
      });
    }

    const salvage = facets.find((f) => /^Salvage \d+$/u.test(f.label));
    const complete = facets.find((f) => /^Complete \d+$/u.test(f.label));

    const facetBase =
      `${config.baseUrl}${config.listPath}?` +
      (requestedPage === 1 ? "" : `page_number=${requestedPage}&`);

    if (
      facets.length !== 2 ||
      salvage?.href !== `${facetBase}f-condition=nw` ||
      complete?.href !== `${facetBase}f-condition=c`
    ) {
      throw new Error("Native unfiltered condition census changed.");
    }

    salvageTotal = Number(salvage.label.split(" ")[1]);
    completeTotal = Number(complete.label.split(" ")[1]);
  }

  const pagers = [...html.matchAll(/<ul\b([^>]*)>([\s\S]*?)<\/ul>/giu)].filter((m) =>
    tpiHasClass(m[1] ?? "", "pagination"),
  );

  if (pagers.length !== 2) {
    throw new Error("Expected native header and footer truck pagination.");
  }

  const ranges: string[] = [];
  const activePages: string[] = [];
  const nextUrlsPerPager: (string | null)[] = [];
  let rangeStart = 0;
  let rangeEnd = 0;
  let total = 0;
  let lastPage = 0;

  for (const pager of pagers) {
    const markup = pager[2] ?? "";

    const pagerRanges: string[] = [];

    for (const m of markup.matchAll(/<span\b([^>]*)>([\s\S]*?)<\/span>/giu)) {
      if (tpiHasClass(m[1] ?? "", "pagination-info")) pagerRanges.push(tpiText(m[2] ?? ""));
    }

    const range = pagerRanges[0];
    const rangeMatch = /^(\d+)-(\d+) of (\d+)$/u.exec(range ?? "");

    if (pagerRanges.length !== 1 || range === undefined || rangeMatch === null) {
      throw new Error("Truck catalog header/footer pagination is missing or inconsistent.");
    }

    ranges.push(range);
    rangeStart = Number(rangeMatch[1]);
    rangeEnd = Number(rangeMatch[2]);
    total = Number(rangeMatch[3]);
    lastPage = Math.ceil(total / TPI_PAGE_SIZE);

    if (total >= 1 && total <= TPI_MAX_TOTAL) {
      if (expectedTotal !== null && expectedTotal !== undefined && total !== expectedTotal) {
        return {
          ok: false,
          kind: "drift",
          detail: `${config.label} advertised total changed mid-crawl (${expectedTotal} -> ${total}).`,
        };
      }

      if (requestedPage > 1 && requestedPage > lastPage) {
        return {
          ok: false,
          kind: "drift",
          detail: `${config.label} catalog shrank past requested page ${requestedPage} (total=${total}, lastPage=${lastPage}).`,
        };
      }
    }

    if (
      total < 1 ||
      total > TPI_MAX_TOTAL ||
      rangeStart !== (requestedPage - 1) * TPI_PAGE_SIZE + 1 ||
      rangeEnd !== Math.min(requestedPage * TPI_PAGE_SIZE, total) ||
      requestedPage > lastPage
    ) {
      throw new Error("Truck catalog pagination range differs from its requested page.");
    }

    if (config.filterMode === "unfiltered-all" && total !== salvageTotal + completeTotal) {
      throw new Error("Native header/footer ranges contradict the condition census.");
    }

    const pagerActive: string[] = [];

    for (const m of markup.matchAll(/<li\b([^>]*)>([\s\S]*?)<\/li>/giu)) {
      if (tpiHasClass(m[1] ?? "", "active")) pagerActive.push(tpiText(m[2] ?? ""));
    }

    if (pagerActive.length !== 1 || pagerActive[0] !== String(requestedPage)) {
      throw new Error("Truck catalog current page selection changed.");
    }

    activePages.push(pagerActive[0]);

    const nextLinks: string[] = [];
    const lastLinks: string[] = [];

    for (const anchor of markup.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/giu)) {
      const label = tpiText(anchor[2] ?? "");

      if (label !== "Next Page" && label !== "Last Page") continue;

      const href = tpiAttr(anchor[1] ?? "", "href");

      if (href === null) throw new Error("Truck pagination link has no destination.");

      const validated = validateNavigationUrl(
        href,
        label === "Next Page" ? requestedPage + 1 : lastPage,
        config,
      );

      if (label === "Next Page") nextLinks.push(validated);
      else lastLinks.push(validated);
    }

    const expected = requestedPage < lastPage ? 1 : 0;

    if (nextLinks.length !== expected) {
      throw new Error("Truck catalog next page does not establish terminal traversal.");
    }

    if (config.filterMode === "unfiltered-all" && lastLinks.length !== expected) {
      throw new Error("Native Next/Last controls do not prove terminal traversal.");
    }

    nextUrlsPerPager.push(nextLinks[0] ?? null);
  }

  if (ranges[0] !== ranges[1] || nextUrlsPerPager[0] !== nextUrlsPerPager[1]) {
    throw new Error("Truck catalog header and footer pagination disagree.");
  }

  const cardBlocks = tpiBalancedDivs(html, (tag) => tpiHasClass(tag, "list-item"));
  const records = cardBlocks.map((card) => parseTpiCard(card, config));

  if (
    records.length !== rangeEnd - rangeStart + 1 ||
    new Set(records.map((r) => r.id)).size !== records.length
  ) {
    throw new Error("Truck donor card count or native identities contradict pagination.");
  }

  if (config.filterMode === "salvage-only") {
    salvageTotal = total;
    completeTotal = 0;
  }

  return {
    ok: true,
    page: {
      page: requestedPage,
      rangeStart,
      rangeEnd,
      total,
      salvageTotal,
      completeTotal,
      lastPage,
      nextUrl: nextUrlsPerPager[0] ?? null,
      records,
    },
  };
}

export function parseTpiDetailControl(
  raw: string,
  expected: TpiControlExpectation,
  config: TpiSourceConfig,
): string | null {
  const maxBytes = config.maxDocumentBytes ?? TPI_DOCUMENT_LIMIT;

  if (utf8ByteLength(raw) > maxBytes || !/<\/html\s*>\s*$/iu.test(raw)) {
    throw new Error(`${config.label} native detail document is oversized or truncated.`);
  }

  const html = tpiStripRawText(raw);
  const ownerError = config.verifyOwnership(html);

  if (ownerError !== null) return ownerError;

  let headingScope = html;

  if (config.detailHeadingContainerClass !== undefined) {
    const className = config.detailHeadingContainerClass;
    const containers = tpiBalancedDivs(html, (tag) => tpiHasClass(tag, className));

    if (containers.length !== 1 || containers[0] === undefined) {
      return `${config.label} native detail heading container is missing or repeated.`;
    }

    headingScope = containers[0];
  }

  const headings = [...headingScope.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/giu)];

  if (headings.length !== 1 || !/^Lot #.* - Now Wrecking$/u.test(tpiText(headings[0]?.[1] ?? ""))) {
    return `${config.label} native detail no longer confirms Now Wrecking.`;
  }

  const fields = new Map<string, string>();

  for (const pair of html.matchAll(
    /<div\b[^>]*class=['"][^'"]*\bdetail-title\b[^'"]*['"][^>]*>([\s\S]*?)<\/div>\s*<div\b[^>]*class=['"][^'"]*\bdetail-description\b[^'"]*['"][^>]*>([\s\S]*?)<\/div>/giu,
  )) {
    const label = tpiText(pair[1] ?? "");

    if (fields.has(label)) {
      return `${config.label} native detail repeats field ${label}.`;
    }

    fields.set(label, tpiText(pair[2] ?? ""));
  }

  const comparable = (v: string) => tpiText(v).toUpperCase();
  const detailVin = inventoryVin(fields.get("VIN") ?? "", fields.get("Year") ?? "");
  const expectedVin = inventoryVin(expected.vin, expected.year);
  const detailLot = fields.get("Lot Number");

  if (
    detailVin === null ||
    detailVin !== expectedVin ||
    fields.get("Year") !== expected.year ||
    comparable(fields.get("Make") ?? "") !== comparable(expected.make) ||
    comparable(fields.get("Model") ?? "") !== comparable(expected.model) ||
    (expected.stockNumber !== null &&
      detailLot !== undefined &&
      detailLot.length > 0 &&
      detailLot !== expected.stockNumber)
  ) {
    return `${config.label} listing and active detail disagree on native VIN, YMM or provided stock.`;
  }

  return null;
}

function claimKey(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toLowerCase();
}

function classifyTpiRecord(
  record: TpiParsedRecord,
  config: TpiSourceConfig,
  yard: YardDefinition,
):
  | { readonly kind: "accepted"; readonly vehicle: CensusVehicle }
  | { readonly kind: "rejected"; readonly reason: string; readonly obsVin: string | null } {
  const obsVin = inventoryVin(record.vin, record.year);
  const make = normalizeCanonicalMake(record.make);
  const model = record.model.trim();
  const yearNum = /^\d{4}$/u.test(record.year) ? Number(record.year) : null;

  if (
    obsVin === null ||
    yearNum === null ||
    yearNum < 1886 ||
    yearNum > 2100 ||
    config.isMissingMakeOrModel(make) ||
    !/[A-Z]/iu.test(make) ||
    config.isMissingMakeOrModel(model) ||
    record.detailsUrl !== `${config.baseUrl}${config.detailPath}?truck=${record.id}`
  ) {
    return { kind: "rejected", reason: "required-vehicle-identity", obsVin };
  }

  if (
    config.requireTitleYmmMatch === true &&
    claimKey(record.title) !== claimKey(`${record.year} ${record.make} ${model}`)
  ) {
    return { kind: "rejected", reason: "conflicting-native-title-ymm", obsVin };
  }

  return {
    kind: "accepted",
    vehicle: {
      source: config.source,
      vin: obsVin,
      year: yearNum,
      make,
      model,
      color: null,
      stockNumber: config.normalizeStock(record.stockNumber),
      imageUrl: record.imageUrl,
      availableDate: null,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? config.yard.lat,
      lng: yard.lng ?? config.yard.lng,
      section: null,
      row: null,
      space: null,
      detailsUrl: record.detailsUrl,
      partsUrl: null,
      pricesUrl: null,
      engine: config.normalizeEngine(record.engine),
      trim: null,
      transmission: null,
    },
  };
}

function makeListingPageRequest(config: TpiSourceConfig, page: number): PageRequest {
  return {
    key: `tpi:${config.source}:page:${page}`,
    kind: "listing",
    url: tpiListPageUrl(config, page),
    expectedMime: "text/html",
    followRedirects: false,
    deferrableStatuses: [503],
    yardCode: config.yard.code,
  };
}

function makeControlPageRequest(config: TpiSourceConfig, record: TpiParsedRecord): PageRequest {
  return {
    key: `tpi:${config.source}:control:${record.id}`,
    kind: "owner-guard",
    url: record.detailsUrl,
    expectedMime: "text/html",
    followRedirects: false,
    deferrableStatuses: [503],
    yardCode: config.yard.code,
  };
}

export function createTruckPartsInventorySource(
  config: TpiSourceConfig,
): SourceDefinition<TpiParsedRecord, TpiPlatformState> {
  const region = Region.fromAbbr(config.yard.state);

  if (region === null) {
    throw new Error(`Unknown state abbreviation "${config.yard.state}" for ${config.source}.`);
  }

  const yard: YardDefinition = {
    code: config.yard.code,
    name: config.yard.name,
    operator: config.yard.operator,
    address: config.yard.address,
    city: config.yard.city,
    state: region.abbr,
    stateName: region.name,
    postalCode: config.yard.postalCode,
    lat: config.yard.lat,
    lng: config.yard.lng,
    websiteUrl: config.yard.websiteUrl,
    phone: config.yard.phone,
    email: config.yard.email,
    mapUrl: config.yard.mapUrl ?? null,
    service: YardService.resolve(config.source, config.yard.code),
    initialMinimumCount: config.yard.minimum,
  };

  let site: SiteConfig = {
    baseUrl: config.baseUrl,
    platform: "truckpartsinventory",
    transport: "http",
  };

  if (config.userAgentProfile !== undefined) {
    site = { ...site, userAgentProfile: config.userAgentProfile };
  }

  if (config.pacingProfile === "end-to-start-4s") {
    site = {
      ...site,
      pacing: "end-to-start",
      limits: {
        spacingMs: documentedOverride(
          4_000,
          "Cloudflare edge rate-limits faster sequential requests on this TPI host.",
        ),
      },
    };
  } else if (config.pacingProfile === "end-to-start-1600ms") {
    site = {
      ...site,
      pacing: "end-to-start",
      limits: {
        spacingMs: documentedOverride(
          1_600,
          "RMMDTP requires a 1.6s end-to-start crawl gap between requests.",
        ),
      },
    };
  }

  return {
    source: config.source,
    realVinConflictPolicy:
      config.filterMode === "unfiltered-all" ? "quarantine-on-identity-mismatch" : undefined,
    yards: { kind: "static", yards: [yard] },
    site,

    start() {
      return {
        pages: [makeListingPageRequest(config, 1)],
        initialState: {
          total: null,
          salvageTotal: null,
          lastPage: null,
          expectedNextPage: 1,
          duplicatesSeen: 0,
          completeConflictsQuarantined: 0,
          controlCheck: null,
          seenIds: [],
          vinSigs: {},
        },
      };
    },

    read(page, body, ctx): ReadOutcome<TpiParsedRecord, TpiPlatformState> {
      const state = ctx.state;

      if (page.kind === "owner-guard") {
        if (state.controlCheck === null) {
          throw new Error(`${config.label} active donor control expectation missing.`);
        }

        const controlError = parseTpiDetailControl(body.body, state.controlCheck, config);

        if (controlError !== null) {
          return {
            yardGuardFailure: {
              yardCode: yard.code,
              reason: "owner-or-config-changed",
              detail: controlError,
            },
          };
        }

        return { state: { ...state, controlCheck: null } };
      }

      const pageNumber = state.expectedNextPage;
      const parsedRes = parseTpiListingPage(body.body, pageNumber, config, state.total);

      if (!parsedRes.ok) {
        if (parsedRes.kind === "drift") {
          return {
            retryable: {
              kind: "census-drift",
              reason: parsedRes.detail,
            },
          };
        }

        return {
          yardGuardFailure: {
            yardCode: yard.code,
            reason: "owner-or-config-changed",
            detail: parsedRes.detail,
          },
        };
      }

      const parsed = parsedRes.page;

      if (state.total !== null && parsed.total !== state.total) {
        return {
          retryable: {
            kind: "census-drift",
            reason: `${config.label} advertised total changed mid-crawl (${state.total} -> ${parsed.total}).`,
          },
        };
      }

      if (
        config.filterMode === "unfiltered-all" &&
        state.salvageTotal !== null &&
        parsed.salvageTotal !== state.salvageTotal
      ) {
        return {
          retryable: {
            kind: "census-drift",
            reason: `${config.label} advertised Salvage total changed mid-crawl (${state.salvageTotal} -> ${parsed.salvageTotal}).`,
          },
        };
      }

      const seenIdSet = new Set(state.seenIds);
      const nextSeenIds = [...state.seenIds];
      const vinSigMap = new Map(Object.entries(state.vinSigs));
      let duplicatesSeen = state.duplicatesSeen;
      let completeConflictsQuarantined = state.completeConflictsQuarantined;
      const cars: RawRowObservation<TpiParsedRecord>[] = [];
      const rejected: RejectedRowObservation[] = [];
      let controlCandidate: TpiParsedRecord | null = null;

      const recordContext = (record: TpiParsedRecord) => ({
        stockNumber: config.normalizeStock(record.stockNumber),
        partialVin: record.vin || null,
        year: /^\d{4}$/u.test(record.year) ? Number(record.year) : null,
        make: record.make || null,
        model: record.model || null,
      });

      for (const record of parsed.records) {
        if (seenIdSet.has(record.id)) {
          return {
            retryable: {
              kind: "census-drift",
              reason: `${config.label} native donor ${record.id} repeated across pages; inventory moved during traversal.`,
            },
          };
        }

        seenIdSet.add(record.id);
        nextSeenIds.push(record.id);

        if (record.condition === "Complete") {
          const obsVin = inventoryVin(record.vin, record.year);

          if (obsVin !== null) {
            const sig = `Complete|${record.year}|${normalizeCanonicalMake(record.make).toUpperCase()}|${record.model.trim().toUpperCase()}`;
            const priorSig = vinSigMap.get(obsVin);

            if (priorSig === "CONFLICT" || priorSig === "CONFLICT_COMPLETE") {
              completeConflictsQuarantined += 1;
              rejected.push({
                yardCode: yard.code,
                vin: obsVin,
                reason: "conflicting-complete-and-salvage-vin",
                context: recordContext(record),
              });
            } else if (priorSig !== undefined && priorSig !== sig) {
              vinSigMap.set(obsVin, "CONFLICT_COMPLETE");
              completeConflictsQuarantined += 1;
              const ctxObj = recordContext(record);

              if (priorSig.startsWith("Complete|")) {
                completeConflictsQuarantined += 1;
                rejected.push({
                  yardCode: yard.code,
                  vin: obsVin,
                  reason: "conflicting-complete-and-salvage-vin",
                  context: ctxObj,
                });
              }

              rejected.push({
                yardCode: yard.code,
                vin: obsVin,
                reason: "conflicting-complete-and-salvage-vin",
                context: ctxObj,
              });
            } else {
              vinSigMap.set(obsVin, sig);
            }
          }

          continue;
        }

        const classified = classifyTpiRecord(record, config, yard);

        if (classified.kind === "rejected") {
          const obsVin = classified.obsVin;
          const ctxObj = recordContext(record);

          if (obsVin !== null && config.filterMode === "unfiltered-all") {
            const priorSig = vinSigMap.get(obsVin);

            if (priorSig !== undefined && priorSig.startsWith("Complete|")) {
              vinSigMap.set(obsVin, "CONFLICT_COMPLETE");
              completeConflictsQuarantined += 1;
              rejected.push({
                yardCode: yard.code,
                vin: obsVin,
                reason: "conflicting-complete-and-salvage-vin",
                context: ctxObj,
              });
            } else if (priorSig !== undefined && priorSig.startsWith("Salvage|")) {
              vinSigMap.set(obsVin, "CONFLICT");
            } else if (priorSig === undefined) {
              vinSigMap.set(obsVin, "REJECTED");
            }
          }

          rejected.push({
            yardCode: yard.code,
            vin: obsVin,
            reason: classified.reason,
            context: ctxObj,
          });
          continue;
        }

        const { vehicle } = classified;
        const sig = `Salvage|${vehicle.year}|${vehicle.make.toUpperCase()}|${vehicle.model.toUpperCase()}`;
        const priorSig = vinSigMap.get(vehicle.vin);

        if (priorSig === "CONFLICT" || priorSig === "CONFLICT_COMPLETE") {
          rejected.push({
            yardCode: yard.code,
            vin: vehicle.vin,
            reason:
              priorSig === "CONFLICT_COMPLETE"
                ? "conflicting-complete-and-salvage-vin"
                : "conflicting-native-vin-identity",
            context: recordContext(record),
          });
          continue;
        }

        if (priorSig !== undefined && priorSig !== sig) {
          if (config.filterMode === "unfiltered-all") {
            const fromComplete = priorSig.startsWith("Complete|");
            vinSigMap.set(vehicle.vin, fromComplete ? "CONFLICT_COMPLETE" : "CONFLICT");
            const ctxObj = recordContext(record);

            const reason = fromComplete
              ? "conflicting-complete-and-salvage-vin"
              : "conflicting-native-vin-identity";

            if (fromComplete) {
              completeConflictsQuarantined += 1;
              rejected.push({
                yardCode: yard.code,
                vin: vehicle.vin,
                reason,
                context: ctxObj,
              });
            }

            rejected.push({
              yardCode: yard.code,
              vin: vehicle.vin,
              reason,
              context: ctxObj,
            });
            continue;
          }

          throw new Error(
            `${config.label} canonical VIN ${vehicle.vin} has conflicting native year, make, model or condition.`,
          );
        }

        if (priorSig !== undefined) {
          duplicatesSeen += 1;
          continue;
        }

        vinSigMap.set(vehicle.vin, sig);

        if (controlCandidate === null) controlCandidate = record;

        cars.push({
          yardCode: yard.code,
          identityKey: record.id,
          row: record,
        });
      }

      const vinSigs = Object.fromEntries(vinSigMap);

      const next: PageRequest[] = [];
      let controlCheck = state.controlCheck;

      if (pageNumber === 1 && config.requireDetailControl) {
        if (controlCandidate === null) {
          throw new Error(
            `${config.label} first native page has no complete donor for a source-linked Now Wrecking detail control.`,
          );
        }

        controlCheck = {
          id: controlCandidate.id,
          year: controlCandidate.year,
          make: controlCandidate.make,
          model: controlCandidate.model,
          vin: controlCandidate.vin,
          stockNumber: controlCandidate.stockNumber,
        };
        next.push(makeControlPageRequest(config, controlCandidate));
      }

      const isTerminal = parsed.nextUrl === null;

      if (!isTerminal) {
        next.push(makeListingPageRequest(config, pageNumber + 1));
      } else if (nextSeenIds.length !== parsed.total) {
        return {
          retryable: {
            kind: "census-drift",
            reason: `${config.label} terminal row count (${nextSeenIds.length}) differs from advertised total (${parsed.total}).`,
          },
        };
      }

      return {
        contacts:
          pageNumber === 1 ? pageContacts(yard.code, body.body, config.contactFields) : undefined,
        cars,
        rejected,
        empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
        claimedTotal: isTerminal
          ? {
              scope: "yard",
              count: Math.max(
                0,
                parsed.salvageTotal - duplicatesSeen + completeConflictsQuarantined,
              ),
            }
          : undefined,
        next: next.length > 0 ? next : undefined,
        nextPlacement: "front",
        state: {
          total: parsed.total,
          salvageTotal: parsed.salvageTotal,
          lastPage: parsed.lastPage,
          expectedNextPage: pageNumber + 1,
          duplicatesSeen,
          completeConflictsQuarantined,
          controlCheck,
          seenIds: nextSeenIds,
          vinSigs,
        },
      };
    },

    toVehicle(record, activeYard) {
      const classified = classifyTpiRecord(record, config, activeYard);

      if (classified.kind === "rejected") {
        return VehicleResult.rejected(classified.reason, classified.obsVin ?? undefined, {
          stockNumber: config.normalizeStock(record.stockNumber),
          partialVin: record.vin || null,
          year: /^\d{4}$/u.test(record.year) ? Number(record.year) : null,
          make: record.make || null,
          model: record.model || null,
        });
      }

      return VehicleResult.accepted(classified.vehicle);
    },
  };
}
