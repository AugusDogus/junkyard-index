import {
  Region,
  VehicleResult,
  YardService,
  documentedOverride,
  inventoryVin,
  normalizeCanonicalColor,
  normalizeCanonicalMake,
  pageContacts,
  type CensusVehicle,
  type PageRequest,
  type RawRowObservation,
  type RejectedRowObservation,
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

export const WEBERBROTHERS_ORIGIN = "https://www.weberbrothersauto.com";
export const WEBERBROTHERS_CATALOG_URL = `${WEBERBROTHERS_ORIGIN}/product-category/vehicles/?perpage=36`;

const PAGE_SIZE = 36;
const MAX_LISTING_PAGES = 256;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/u;

const PA_REGION = Region.fromAbbr("PA");

export const WEBERBROTHERS_YARD: YardDefinition = {
  code: "annville",
  name: "Weber Brothers Auto",
  operator: "Weber Brothers Auto, Inc.",
  address: "1325 East Main Street Unit 1",
  city: "Annville",
  state: PA_REGION?.abbr ?? "PA",
  stateName: PA_REGION?.name ?? "Pennsylvania",
  postalCode: "17003-1612",
  lat: 40.3456,
  lng: -76.5447,
  websiteUrl: `${WEBERBROTHERS_ORIGIN}/`,
  phone: "800-222-2528",
  email: "info@weberbrothersauto.com",
  service: YardService.resolve("weberbrothers", "annville"),
  initialMinimumCount: 1_920,
};

const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["nbsp", " "],
  ["quot", '"'],
  ["apos", "'"],
  ["lt", "<"],
  ["gt", ">"],
  ["rsquo", "'"],
  ["lsquo", "'"],
  ["rdquo", '"'],
  ["ldquo", '"'],
  ["ndash", "-"],
  ["mdash", "-"],
  ["hellip", "…"],
  ["copy", "©"],
  ["reg", "®"],
  ["trade", "™"],
]);

const NATIVE_MAKES: readonly string[] = [
  "ACURA",
  "ALFA ROMEO",
  "AUDI",
  "BMW",
  "BUICK",
  "CADILLAC",
  "CHEVROLET",
  "CHRYSLER",
  "DODGE",
  "FIAT",
  "FORD",
  "GENESIS",
  "GMC",
  "HINO",
  "HONDA",
  "HUMMER",
  "HYUNDAI",
  "INFINITI",
  "ISUZU",
  "JAGUAR",
  "JEEP",
  "KIA",
  "LAND ROVER",
  "LANDROVER",
  "LEXUS",
  "LINCOLN",
  "MASERATI",
  "MAZDA",
  "MERCEDES-BENZ",
  "MERCEDES BENZ",
  "MERCEDES",
  "MINI",
  "MITSUBISHI",
  "NISSAN",
  "POLESTAR",
  "PORSCHE",
  "RAM",
  "SATURN",
  "SCION",
  "SUBARU",
  "SUZUKI",
  "TESLA",
  "TOYOTA",
  "VOLKSWAGEN",
  "VOLVO",
  "WAGONEER",
  "CHEVY",
  "VW",
].sort((a, b) => b.length - a.length);

const MAKE_ALIASES: ReadonlyMap<string, string> = new Map([
  ["MERCEDES BENZ", "Mercedes-Benz"],
  ["MERCEDES", "Mercedes-Benz"],
  ["LANDROVER", "Land Rover"],
  ["CHEVY", "Chevrolet"],
  ["VW", "Volkswagen"],
]);

const INACTIVE_DONOR_RE =
  /\b(?:whole\s+(?:vehicle|car|donor)\s+(?:is\s+)?sold|(?:vehicle|car|donor)\s+(?:(?:has\s+been|is|was)\s+)?(?:sold|scrapped|removed))\b/iu;

const ACCESS_DENIED_TITLE_RE =
  /<title\b[^>]*>[^<]*(?:access denied|just a moment|captcha|security check)/iu;

const DETAIL_REFRESH_COHORT_DAYS = 90;
const MS_PER_UTC_DAY = 86_400_000;
const PRIOR_REUSE_GUARD_MIN_PRIOR = 100;
const PRIOR_REUSE_MIN_RATIO = 0.05;
const MAX_TOLERATED_MISSING_DETAILS = 5;

export type WeberbrothersListingPost = {
  readonly url: string;
  readonly title: string;
  readonly stock: string;
  readonly nativePostId: string;
};

interface WeberbrothersCatalogPost extends WeberbrothersListingPost {
  readonly cardHasPhotoGallery: boolean;
  readonly cardPhotoFilename: string | null;
}

interface WeberbrothersCatalogPage {
  readonly url: string;
  readonly page: number;
  readonly lastPage: number;
  readonly next: string | null;
  readonly links: readonly { readonly page: number; readonly url: string }[];
  readonly posts: readonly WeberbrothersCatalogPost[];
}

export interface WeberbrothersDetailRecord {
  readonly post: WeberbrothersListingPost;
  readonly heading: string;
  readonly stock: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly imageUrl: string | null;
}

export type WeberbrothersRow =
  | {
      readonly kind: "vehicle";
      readonly vin: string;
      readonly year: number;
      readonly make: string;
      readonly model: string;
      readonly color: string | null;
      readonly stockNumber: string | null;
      readonly imageUrl: string | null;
      readonly availableDate: string | null;
      readonly detailsUrl: string;
    }
  | {
      readonly kind: "rejected";
      readonly reason:
        | "invalid_required_identity"
        | "conflicting_native_vin"
        | "inactive_donor"
        | "missing_detail_page";
      readonly vin: string | null;
      readonly stockNumber: string | null;
      readonly partialVin: string | null;
    };

export type WeberbrothersState = {
  readonly pagesRead: number;
  readonly lastPage: number | null;
  readonly seenPostIds: readonly number[];
  readonly pageAliases: Readonly<Record<string, string>>;
  readonly pendingDetails: Readonly<Record<string, WeberbrothersListingPost>>;
  readonly missingDetailCount: number;
  readonly eligibleReuseChecked: number;
  readonly warmReusedCount: number;
};

interface DivBlock {
  readonly tag: string;
  readonly body: string;
}

function stripRawText(html: string): string {
  const clean = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");

  if (/<!--|<(?:script|style)\b/iu.test(clean)) {
    throw new Error("Weber Brothers document has an unclosed comment or raw-text element.");
  }

  return clean;
}

function htmlAttribute(tag: string, name: string): string | null {
  const matches = [
    ...tag.matchAll(/([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu),
  ].filter((match) => match[1]?.toLowerCase() === name);

  if (matches.length > 1) {
    throw new Error(`Duplicate Weber Brothers HTML attribute "${name}".`);
  }

  const first = matches[0];

  return first ? (first[2] ?? first[3] ?? first[4] ?? "") : null;
}

function hasClass(tag: string, className: string): boolean {
  return (htmlAttribute(tag, "class") ?? "").split(/\s+/u).includes(className);
}

export function decodeWeberbrothersText(html: string): string {
  return html
    .replace(/<[^>]*>/gu, " ")
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/giu, (raw: string, key: string) => {
      if (!key.startsWith("#")) {
        const value = NAMED_ENTITIES.get(key.toLowerCase());

        if (value === undefined) {
          throw new Error(`Unsupported Weber Brothers HTML entity "${raw}".`);
        }

        return value;
      }

      const hex = /^#x/iu.test(key);
      const code = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);

      if (
        !Number.isSafeInteger(code) ||
        code <= 0 ||
        code > 0x10ffff ||
        (code >= 0xd800 && code <= 0xdfff)
      ) {
        throw new Error(`Invalid Weber Brothers character reference "${raw}".`);
      }

      return String.fromCodePoint(code);
    })
    .replace(/\s+/gu, " ")
    .trim();
}

function extractDivs(html: string, className: string, allowNested = false): readonly DivBlock[] {
  const blocks: DivBlock[] = [];
  let current: { readonly bodyStart: number; readonly tag: string } | null = null;
  let depth = 0;

  for (const match of html.matchAll(/<\/?div\b[^>]*>/giu)) {
    const tag = match[0];

    if (current === null) {
      if (!tag.startsWith("</") && hasClass(tag, className)) {
        current = { bodyStart: match.index + tag.length, tag };
        depth = 1;
      }
    } else if (tag.startsWith("</")) {
      depth -= 1;

      if (depth === 0) {
        blocks.push({
          tag: current.tag,
          body: html.slice(current.bodyStart, match.index),
        });
        current = null;
      }
    } else {
      if (!allowNested && hasClass(tag, className)) {
        throw new Error(`Unexpected nested Weber Brothers div.${className}.`);
      }

      depth += 1;
    }
  }

  if (current !== null) {
    throw new Error(`Unclosed Weber Brothers div.${className}.`);
  }

  return blocks;
}

function extractOneDiv(html: string, className: string, allowNested = false): DivBlock {
  const blocks = extractDivs(html, className, allowNested);
  const first = blocks[0];

  if (blocks.length !== 1 || first === undefined) {
    throw new Error(`Expected exactly one Weber Brothers div.${className}, got ${blocks.length}.`);
  }

  return first;
}

function validateDocument(raw: string): string {
  const clean = stripRawText(raw);

  if (!/<\/html\s*>\s*$/iu.test(clean)) {
    throw new Error("Weber Brothers HTML document is truncated.");
  }

  const footers = [...clean.matchAll(/<footer\b[^>]*>([\s\S]*?)<\/footer\s*>/giu)];
  const footerText = decodeWeberbrothersText(footers[0]?.[1] ?? "");

  if (
    footers.length !== 1 ||
    !footerText.includes("Weber Brothers Auto") ||
    ACCESS_DENIED_TITLE_RE.test(clean)
  ) {
    throw new Error("Weber Brothers native owner footer or access content changed.");
  }

  return clean;
}

function parseNativeUrl(raw: string): URL | null {
  if (raw.length > 1_000) return null;
  const url = URL.parse(raw);

  return url !== null &&
    url.origin === WEBERBROTHERS_ORIGIN &&
    url.username.length === 0 &&
    url.password.length === 0 &&
    url.hash.length === 0
    ? url
    : null;
}

export function parseWeberbrothersListingPageNumber(raw: string): number | null {
  const url = parseNativeUrl(raw);

  if (url === null || url.search !== "?perpage=36") return null;

  if (url.href === WEBERBROTHERS_CATALOG_URL) return 1;

  const match = /^\/product-category\/vehicles\/page\/([1-9]\d*)\/$/u.exec(url.pathname);
  const page = Number(match?.[1]);

  return match !== null && page >= 2 && page <= MAX_LISTING_PAGES ? page : null;
}

export function isWeberbrothersDonorUrl(raw: string): boolean {
  const url = parseNativeUrl(raw);

  return url !== null && url.search.length === 0 && /^\/product\/[a-z0-9-]+\/$/u.test(url.pathname);
}

function extractAnchors(html: string) {
  const matches = [...html.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a\s*>/giu)];

  if (matches.length !== [...html.matchAll(/<a\b[^>]*>/giu)].length) {
    throw new Error("Weber Brothers page contains an incomplete anchor element.");
  }

  return matches.map((match) => ({
    tag: match[1] ?? "",
    text: decodeWeberbrothersText(match[2] ?? ""),
    url: decodeWeberbrothersText(htmlAttribute(match[1] ?? "", "href") ?? ""),
  }));
}

function extractOptionalStock(html: string, label: string): string {
  const blocks = extractDivs(html, "sku");

  if (blocks.length > 1) {
    throw new Error("Weber Brothers stock element is ambiguous.");
  }

  const block = blocks[0];

  if (block === undefined) return "";

  const text = decodeWeberbrothersText(block.body);

  if (!text.startsWith(label)) {
    throw new Error(`Weber Brothers stock label changed (expected "${label}").`);
  }

  const stock = text.slice(label.length).trim();

  if (stock.length > 100) {
    throw new Error("Weber Brothers stock value exceeds length bound.");
  }

  return stock;
}

export function parseWeberbrothersCatalogPage(html: string, url: string): WeberbrothersCatalogPage {
  const expectedPage = parseWeberbrothersListingPageNumber(url);

  if (expectedPage === null) {
    throw new Error(`Weber Brothers catalog URL outside vehicles pagination: ${url}`);
  }

  const clean = validateDocument(html);
  const loop = extractOneDiv(clean, "products-loop");

  const posts: WeberbrothersCatalogPost[] = extractDivs(loop.body, "product-loop-item").map(
    (item) => {
      if (!hasClass(item.tag, "product_cat-vehicles")) {
        throw new Error("Weber Brothers listing contains a non-vehicle product.");
      }

      const ids = (htmlAttribute(item.tag, "class") ?? "")
        .split(/\s+/u)
        .flatMap((value) => /^post-([1-9]\d*)$/u.exec(value)?.slice(1) ?? []);

      const titleAnchors = extractAnchors(extractOneDiv(item.body, "title").body);
      const stock = extractOptionalStock(item.body, "Stock #:");
      const firstTitle = titleAnchors[0];
      const nativePostId = ids[0];

      if (
        ids.length !== 1 ||
        nativePostId === undefined ||
        titleAnchors.length !== 1 ||
        firstTitle === undefined ||
        firstTitle.text.length === 0 ||
        firstTitle.text.length > 500 ||
        !isWeberbrothersDonorUrl(firstTitle.url) ||
        extractAnchors(item.body).some((anchor) => anchor.url !== firstTitle.url)
      ) {
        throw new Error("Weber Brothers donor native ID, title, stock, or links conflict.");
      }

      const cardPhotos = extractCardPhotoUrls(item.body);

      const firstBoundPhoto =
        cardPhotos.find((image) => weberbrothersImageBound(image, stock)) ?? null;

      return {
        url: firstTitle.url,
        title: firstTitle.text,
        stock,
        nativePostId,
        cardHasPhotoGallery: cardPhotos.length > 0 || /\bloop-img-wrap\b|<img\b/iu.test(item.body),
        cardPhotoFilename: firstBoundPhoto !== null ? extractPhotoFilename(firstBoundPhoto) : null,
      };
    },
  );

  const navs = [...clean.matchAll(/(<nav\b[^>]*>)([\s\S]*?)<\/nav\s*>/giu)].filter((match) =>
    hasClass(match[1] ?? "", "woocommerce-pagination"),
  );

  const nav = navs[0]?.[2] ?? "";

  const currentSpans = [...nav.matchAll(/(<span\b[^>]*>)([\s\S]*?)<\/span\s*>/giu)].filter(
    (match) => htmlAttribute(match[1] ?? "", "aria-current") === "page",
  );

  if (navs.length !== 1 || currentSpans.length !== 1) {
    throw new Error("Weber Brothers pagination nav or current page marker missing or ambiguous.");
  }

  const page = Number(decodeWeberbrothersText(currentSpans[0]?.[2] ?? ""));
  const allLinks = extractAnchors(nav);

  const links = allLinks
    .filter((link) => /^\d+$/u.test(link.text))
    .map((link) => ({ page: Number(link.text), url: link.url }));

  const nextLinks = allLinks.filter((link) => hasClass(link.tag, "next"));
  const prevLinks = allLinks.filter((link) => hasClass(link.tag, "prev"));
  const lastPage = Math.max(page, ...links.map((link) => link.page));
  const nextUrl = nextLinks[0]?.url ?? null;

  if (
    !Number.isSafeInteger(page) ||
    page !== expectedPage ||
    !Number.isSafeInteger(lastPage) ||
    lastPage < 1 ||
    lastPage > MAX_LISTING_PAGES ||
    page > lastPage ||
    nextLinks.length > 1 ||
    prevLinks.length !== (page > 1 ? 1 : 0) ||
    (page > 1 && parseWeberbrothersListingPageNumber(prevLinks[0]?.url ?? "") !== page - 1) ||
    posts.length < 1 ||
    posts.length > PAGE_SIZE ||
    (page < lastPage &&
      (posts.length !== PAGE_SIZE ||
        parseWeberbrothersListingPageNumber(nextUrl ?? "") !== page + 1 ||
        !links.some((link) => link.page === lastPage))) ||
    (page === lastPage && nextUrl !== null) ||
    links.length > 20 ||
    links.some(
      (link) => parseWeberbrothersListingPageNumber(link.url) !== link.page || link.page > lastPage,
    ) ||
    new Set(posts.map((post) => post.url)).size !== posts.length ||
    new Set(posts.map((post) => post.nativePostId)).size !== posts.length
  ) {
    throw new Error(
      `Weber Brothers pagination or donor membership is incomplete on page ${expectedPage}.`,
    );
  }

  return { url, page, lastPage, next: nextUrl, links, posts };
}

export function weberbrothersImageBound(raw: string, stock: string): boolean {
  if (!/^[A-Z0-9]+$/iu.test(stock)) return false;
  const url = URL.parse(raw);

  if (
    url === null ||
    url.protocol !== "https:" ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.hash.length > 0
  ) {
    return false;
  }

  const direct = url.hostname === "weberbrothersauto.s3.amazonaws.com" && url.search.length === 0;

  const proxy =
    /^i[0-3]\.wp\.com$/u.test(url.hostname) &&
    url.pathname.startsWith("/weberbrothersauto.s3.amazonaws.com/") &&
    [...url.searchParams.keys()].every((key) => key === "fit" || key === "ssl" || key === "resize");

  if (!direct && !proxy) return false;

  const path = proxy
    ? url.pathname.replace("/weberbrothersauto.s3.amazonaws.com", "")
    : url.pathname;

  if (!/^\/\d{4}\/\d{2}\/[a-z0-9_.-]+\.(?:jpe?g|png|webp)$/iu.test(path)) return false;

  const name = path.slice(path.lastIndexOf("/") + 1);

  return new RegExp(`(?:^|[-_])${stock}[-_](?:0|[1-9]\\d*)(?:[-_.])`, "iu").test(name);
}

export function parseWeberbrothersDetailPage(
  html: string,
  post: WeberbrothersListingPost,
): WeberbrothersDetailRecord {
  const clean = validateDocument(html);
  const product = extractOneDiv(clean, "product", true);

  if (
    htmlAttribute(product.tag, "id") !== `product-${post.nativePostId}` ||
    !hasClass(product.tag, "product_cat-vehicles") ||
    !hasClass(product.tag, `post-${post.nativePostId}`)
  ) {
    throw new Error("Weber Brothers detail native product ID or vehicle taxonomy changed.");
  }

  const summary = extractOneDiv(product.body, "summary");

  const headings = [...summary.body.matchAll(/(<h1\b[^>]*>)([\s\S]*?)<\/h1\s*>/giu)].filter(
    (match) => hasClass(match[1] ?? "", "product_title"),
  );

  const heading = decodeWeberbrothersText(headings[0]?.[2] ?? "");
  const detailStock = extractOptionalStock(summary.body, "Stock Number:");
  const stock = detailStock || post.stock;

  if (
    headings.length !== 1 ||
    heading !== post.title ||
    (detailStock.length > 0 && post.stock.length > 0 && detailStock !== post.stock)
  ) {
    throw new Error("Weber Brothers listing/detail heading or stock changed during traversal.");
  }

  const fields: Record<string, string> = {};
  let section = "";

  for (const attr of extractDivs(extractOneDiv(summary.body, "attr-box").body, "attr")) {
    const text = decodeWeberbrothersText(attr.body);
    const split = /^([^:]+):\s*(.*)$/u.exec(text);
    const label = split?.[1]?.trim();

    if (!label) {
      throw new Error("Weber Brothers detail attribute lacks native label.");
    }

    const isSub = hasClass(attr.tag, "sub");

    if (isSub && section.length === 0) {
      throw new Error("Weber Brothers nested detail attribute lacks native section.");
    }

    if (!isSub) {
      section = label === "Exterior" || label === "Interior" ? label : "";
    }

    const key = isSub ? `${section} ${label}` : label;

    if (Object.hasOwn(fields, key)) {
      throw new Error(`Duplicate Weber Brothers native field "${key}".`);
    }

    fields[key] = split?.[2] ?? "";
  }

  const gallery = extractOneDiv(product.body, "woocommerce-product-gallery");

  const imageUrl =
    [...gallery.body.matchAll(/<img\b[^>]*>/giu)]
      .flatMap(([tag]) => {
        const src = htmlAttribute(tag, "src");

        return src ? [decodeWeberbrothersText(src)] : [];
      })
      .find((image) => image.length <= 2_000 && weberbrothersImageBound(image, stock)) ?? null;

  return { post, heading, stock, fields, imageUrl };
}

export function parseWeberbrothersIdentity(heading: string): {
  readonly year: number;
  readonly make: string;
  readonly model: string;
} | null {
  const match = /^(\d{4})\s+(.+)$/u.exec(heading.trim());
  const year = Number(match?.[1]);
  const rest = match?.[2]?.toUpperCase() ?? "";
  const nativeMake = NATIVE_MAKES.find((make) => rest.startsWith(`${make} `));
  const model = nativeMake !== undefined ? rest.slice(nativeMake.length).trim() : "";

  return year >= 1886 && year <= 2100 && nativeMake !== undefined && /[A-Z0-9]/u.test(model)
    ? {
        year,
        make: MAKE_ALIASES.get(nativeMake) ?? normalizeCanonicalMake(nativeMake),
        model,
      }
    : null;
}

function optionalField(raw: string | undefined): string | null {
  const value = raw?.trim() ?? "";

  return !/[A-Z0-9]/iu.test(value) ||
    /^(?:other|unknown|none|null|na|notavailable)$/u.test(
      value.toLowerCase().replace(/[\s/_.-]+/gu, ""),
    )
    ? null
    : value;
}

function extractRecordVins(
  heading: string,
  fields: Readonly<Record<string, string>>,
): readonly string[] {
  const nativeYear = /^(\d{4})\s/u.exec(heading)?.[1] ?? "";

  const claims = [
    fields.VIN ?? "",
    ...[...(fields.Comments ?? "").matchAll(/\bVIN\s*[:#]\s*([A-Z0-9]{5,17})\b/giu)].map(
      (match) => match[1] ?? "",
    ),
  ];

  return [
    ...new Set(
      claims.flatMap((value) => {
        const vin = inventoryVin(value, nativeYear);

        return vin !== null ? [vin] : [];
      }),
    ),
  ];
}

function parseArrivalDate(raw: string | undefined): string | null {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/u.exec(raw?.trim() ?? "");

  if (match === null) return null;

  const iso = `${match[3]}-${match[1]}-${match[2]}`;
  const date = new Date(`${iso}T00:00:00Z`);

  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : null;
}

export function assessWeberbrothersDetail(record: WeberbrothersDetailRecord): WeberbrothersRow {
  const observedVins = extractRecordVins(record.heading, record.fields);
  const identity = parseWeberbrothersIdentity(record.heading);
  const nativeYear = /^(\d{4})\s/u.exec(record.heading)?.[1] ?? "";
  const vin = inventoryVin(record.fields.VIN ?? "", nativeYear);
  const stockNumber = optionalField(record.stock);

  if (observedVins.length > 1) {
    return {
      kind: "rejected",
      reason: "conflicting_native_vin",
      vin: null,
      stockNumber,
      partialVin: record.fields.VIN?.trim() || null,
    };
  }

  if (INACTIVE_DONOR_RE.test(record.fields.Comments ?? "")) {
    // Confirmed-sold donors omit vin/stock so the engine does not keep them forever in keptVehicles.
    // Check before blank-VIN rejection so sold vehicles with blank VINs are not miscounted as bad VINs.
    return {
      kind: "rejected",
      reason: "inactive_donor",
      vin: null,
      stockNumber: null,
      partialVin: null,
    };
  }

  if (identity === null || vin === null) {
    return {
      kind: "rejected",
      reason: "invalid_required_identity",
      vin: observedVins.length === 1 ? (observedVins[0] ?? null) : null,
      stockNumber,
      partialVin: record.fields.VIN?.trim() || null,
    };
  }

  return {
    kind: "vehicle",
    vin,
    year: identity.year,
    make: identity.make,
    model: identity.model,
    color: normalizeCanonicalColor(optionalField(record.fields["Exterior Color"])),
    stockNumber,
    imageUrl:
      record.imageUrl !== null && weberbrothersImageBound(record.imageUrl, record.stock)
        ? record.imageUrl
        : null,
    availableDate: parseArrivalDate(record.fields["Arrival Date"]),
    detailsUrl: record.post.url,
  };
}

function fnv1a32(value: string): number {
  let hash = 0x811c9dc5;

  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }

  return hash >>> 0;
}

export function shouldRefreshWeberbrothersDetail(detailsUrl: string, fetchedAtMs: number): boolean {
  const utcDay = Math.floor(fetchedAtMs / MS_PER_UTC_DAY);

  return (fnv1a32(detailsUrl.trim()) + utcDay) % DETAIL_REFRESH_COHORT_DAYS === 0;
}

function extractPhotoFilename(raw: string): string | null {
  const url = URL.parse(raw);

  if (url === null) return null;

  const base = url.pathname
    .slice(url.pathname.lastIndexOf("/") + 1)
    .trim()
    .toLowerCase();

  return base.length > 0 ? base : null;
}

function extractCardPhotoUrls(cardHtml: string): readonly string[] {
  const urls: string[] = [];

  for (const match of cardHtml.matchAll(
    /background-image\s*:\s*url\(\s*(["']?)(https?:\/\/[^)"'\s]+)\1\s*\)/giu,
  )) {
    const raw = match[2];

    if (raw !== undefined) urls.push(decodeWeberbrothersText(raw));
  }

  for (const [tag] of cardHtml.matchAll(/<img\b[^>]*>/giu)) {
    const src = htmlAttribute(tag, "src");

    if (src !== null && src.length > 0) urls.push(decodeWeberbrothersText(src));
  }

  return urls;
}

function normalizeModelComparable(value: string): string {
  return value
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/gu, " ")
    .trim();
}

const priorByUrlCache = new WeakMap<readonly CensusVehicle[], ReadonlyMap<string, CensusVehicle>>();

function indexPriorByUrl(
  priorVehicles: readonly CensusVehicle[] | undefined,
): ReadonlyMap<string, CensusVehicle> {
  if (priorVehicles === undefined || priorVehicles.length === 0) return new Map();

  const cached = priorByUrlCache.get(priorVehicles);

  if (cached !== undefined) return cached;

  const map = new Map<string, CensusVehicle>();
  const duplicates = new Set<string>();

  for (const vehicle of priorVehicles) {
    const url = vehicle.detailsUrl?.trim() ?? "";

    if (url.length === 0 || duplicates.has(url)) continue;

    if (map.has(url)) {
      map.delete(url);
      duplicates.add(url);
    } else {
      map.set(url, vehicle);
    }
  }

  priorByUrlCache.set(priorVehicles, map);

  return map;
}

function countStructurallyReusablePriors(priorVehicles: readonly CensusVehicle[]): number {
  let valid = 0;

  for (const vehicle of priorVehicles) {
    const url = vehicle.detailsUrl?.trim() ?? "";
    const stock = vehicle.stockNumber?.trim() ?? "";

    if (
      isWeberbrothersDonorUrl(url) &&
      stock.length > 0 &&
      inventoryVin(vehicle.vin, String(vehicle.year)) !== null &&
      (vehicle.availableDate === null || ISO_DATE_RE.test(vehicle.availableDate)) &&
      (vehicle.imageUrl === null || weberbrothersImageBound(vehicle.imageUrl, stock))
    ) {
      valid += 1;
    }
  }

  return valid;
}

function priorMakeMatches(listingMake: string, prior: CensusVehicle): boolean {
  const priorMake = normalizeCanonicalMake(prior.make);
  const priorSourceMake = prior.sourceMake ? normalizeCanonicalMake(prior.sourceMake) : null;

  return (
    listingMake === priorMake ||
    (priorSourceMake !== null && listingMake === priorSourceMake) ||
    (listingMake === "Dodge" && priorMake === "Ram")
  );
}

function priorModelMatches(listingModel: string, prior: CensusVehicle): boolean {
  const listingNorm = normalizeModelComparable(listingModel);
  const priorNorm = normalizeModelComparable(prior.sourceModel ?? prior.model);

  return listingNorm.length > 0 && listingNorm === priorNorm;
}

function tryReusePriorVehicle(
  post: WeberbrothersCatalogPost,
  identity: { readonly year: number; readonly make: string; readonly model: string },
  priorByUrl: ReadonlyMap<string, CensusVehicle>,
): WeberbrothersRow | null {
  if (post.stock.length === 0) return null;

  const prior = priorByUrl.get(post.url);

  if (prior === undefined) return null;

  const priorStock = (prior.stockNumber ?? "").trim().toUpperCase();

  if (priorStock !== post.stock.toUpperCase()) return null;

  if (
    prior.year !== identity.year ||
    !priorMakeMatches(identity.make, prior) ||
    !priorModelMatches(identity.model, prior)
  ) {
    return null;
  }

  const vin = inventoryVin(prior.vin, String(identity.year));

  if (vin === null) return null;

  if (prior.imageUrl !== null) {
    if (!weberbrothersImageBound(prior.imageUrl, post.stock)) return null;

    const priorFilename = extractPhotoFilename(prior.imageUrl);

    if (
      post.cardHasPhotoGallery &&
      (post.cardPhotoFilename === null || post.cardPhotoFilename !== priorFilename)
    ) {
      return null;
    }
  }

  if (prior.availableDate !== null && !ISO_DATE_RE.test(prior.availableDate)) {
    return null;
  }

  return {
    kind: "vehicle",
    vin,
    year: identity.year,
    make: identity.make,
    model: identity.model,
    color: prior.color,
    stockNumber: optionalField(post.stock),
    imageUrl: prior.imageUrl,
    availableDate: prior.availableDate,
    detailsUrl: post.url,
  };
}

function createPageRequest(key: string, kind: "directory" | "detail", url: string): PageRequest {
  return {
    key,
    kind,
    url,
    method: "GET",
    expectedMime: "text/html",
    extraHeaders: { Accept: "text/html" },
    followRedirects: false,
    deferrableStatuses: [...TRANSIENT_ORIGIN_STATUSES],
    yardCode: WEBERBROTHERS_YARD.code,
  };
}

export const WEBERBROTHERS_SOURCE: SourceDefinition<WeberbrothersRow, WeberbrothersState> = {
  source: "weberbrothers",
  realVinConflictPolicy: "quarantine-on-ymm-mismatch",
  yards: { kind: "static", yards: [WEBERBROTHERS_YARD] },
  site: {
    baseUrl: WEBERBROTHERS_ORIGIN,
    platform: "woocommerce",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      spacingMs: documentedOverride(
        2_000,
        "Weber Brothers serial request gate enforces a 2s gap between native GETs.",
      ),
      requestTimeoutMs: documentedOverride(
        25_000,
        "Weber Brothers pages use a 25s request and complete-body deadline.",
      ),
    },
  },
  start: () => ({
    pages: [createPageRequest("weberbrothers:catalog:1", "directory", WEBERBROTHERS_CATALOG_URL)],
    initialState: {
      pagesRead: 0,
      lastPage: null,
      seenPostIds: [],
      pageAliases: {},
      pendingDetails: {},
      missingDetailCount: 0,
      eligibleReuseChecked: 0,
      warmReusedCount: 0,
    },
  }),
  read(page, body, ctx) {
    if (page.kind === "directory") {
      const parsed = parseWeberbrothersCatalogPage(body.body, page.url);

      if (parsed.page !== ctx.state.pagesRead + 1) {
        throw new Error(
          `Weber Brothers listing page order changed: expected ${ctx.state.pagesRead + 1}, got ${parsed.page}.`,
        );
      }

      if (ctx.state.lastPage !== null && parsed.lastPage !== ctx.state.lastPage) {
        throw new Error(
          `Weber Brothers terminal page changed mid-crawl: ${ctx.state.lastPage} -> ${parsed.lastPage}.`,
        );
      }

      const priorVehicles = ctx.priorRun?.priorVehiclesByYard?.get(WEBERBROTHERS_YARD.code) ?? [];

      const priorCount = Math.max(
        ctx.priorRun?.priorCountsByYard.get(WEBERBROTHERS_YARD.code) ?? 0,
        priorVehicles.length,
      );

      if (parsed.page === 1 && priorCount > PRIOR_REUSE_GUARD_MIN_PRIOR) {
        const structurallyValid = countStructurallyReusablePriors(priorVehicles);

        if (structurallyValid / priorCount < PRIOR_REUSE_MIN_RATIO) {
          throw new Error(
            `Weber Brothers priorRun loader appears broken: only ${structurallyValid}/${priorCount} prior vehicles have reusable donor metadata (<5%); failing closed instead of launching a cold crawl.`,
          );
        }
      }

      const nextPageAliases = new Map<string, string>(Object.entries(ctx.state.pageAliases));

      for (const link of parsed.links) {
        const key = String(link.page);
        const existing = nextPageAliases.get(key);

        if (existing !== undefined && existing !== link.url) {
          throw new Error(
            `Weber Brothers pagination destination conflict for page ${link.page}: ${existing} vs ${link.url}.`,
          );
        }

        nextPageAliases.set(key, link.url);
      }

      const seenSet = new Set<number>(ctx.state.seenPostIds);
      const nextSeenPostIds = [...ctx.state.seenPostIds];

      const nextPendingDetails = new Map<string, WeberbrothersListingPost>(
        Object.entries(ctx.state.pendingDetails),
      );

      const priorByUrl = indexPriorByUrl(priorVehicles);
      let eligibleReuseChecked = ctx.state.eligibleReuseChecked;
      let warmReusedCount = ctx.state.warmReusedCount;

      const cars: RawRowObservation<WeberbrothersRow>[] = [];
      const rejected: RejectedRowObservation[] = [];
      const nextRequests: PageRequest[] = [];

      for (const post of parsed.posts) {
        const numericPostId = Number(post.nativePostId);

        if (seenSet.has(numericPostId)) {
          throw new Error(
            `Weber Brothers listing repeated donor post ${post.nativePostId} (${post.url}).`,
          );
        }

        seenSet.add(numericPostId);
        nextSeenPostIds.push(numericPostId);

        const identity = parseWeberbrothersIdentity(post.title);

        if (identity === null) {
          rejected.push({
            yardCode: WEBERBROTHERS_YARD.code,
            vin: null,
            reason: "invalid_required_identity",
            context: {
              stockNumber: optionalField(post.stock),
            },
          });
          continue;
        }

        const cohortRefresh = shouldRefreshWeberbrothersDetail(post.url, body.fetchedAt);

        if (!cohortRefresh) {
          eligibleReuseChecked += 1;
          const reused = tryReusePriorVehicle(post, identity, priorByUrl);

          if (reused !== null) {
            warmReusedCount += 1;
            cars.push({
              yardCode: WEBERBROTHERS_YARD.code,
              identityKey: post.nativePostId,
              row: reused,
            });
            continue;
          }
        }

        nextPendingDetails.set(post.nativePostId, {
          url: post.url,
          title: post.title,
          stock: post.stock,
          nativePostId: post.nativePostId,
        });
        nextRequests.push(
          createPageRequest(`weberbrothers:detail:${post.nativePostId}`, "detail", post.url),
        );
      }

      if (
        priorCount > PRIOR_REUSE_GUARD_MIN_PRIOR &&
        (eligibleReuseChecked >= 100 ||
          (parsed.page === parsed.lastPage && eligibleReuseChecked >= 20)) &&
        warmReusedCount / eligibleReuseChecked < PRIOR_REUSE_MIN_RATIO
      ) {
        throw new Error(
          `Weber Brothers warm priorRun reuse collapsed (${warmReusedCount}/${eligibleReuseChecked} < 5% with ${priorCount} prior vehicles); failing closed instead of launching a cold crawl.`,
        );
      }

      if (parsed.next !== null) {
        nextRequests.push(
          createPageRequest(`weberbrothers:catalog:${parsed.page + 1}`, "directory", parsed.next),
        );
      }

      return {
        contacts:
          parsed.page === 1
            ? pageContacts(WEBERBROTHERS_YARD.code, body.body, ["address", "postalCode"])
            : undefined,
        cars,
        rejected,
        next: nextRequests,
        nextPlacement: "front",
        state: {
          pagesRead: parsed.page,
          lastPage: parsed.lastPage,
          seenPostIds: nextSeenPostIds,
          pageAliases: Object.fromEntries(nextPageAliases),
          pendingDetails: Object.fromEntries(nextPendingDetails),
          missingDetailCount: ctx.state.missingDetailCount,
          eligibleReuseChecked,
          warmReusedCount,
        },
      };
    }

    const postId = page.key.startsWith("weberbrothers:detail:")
      ? page.key.slice("weberbrothers:detail:".length)
      : "";

    const post = ctx.state.pendingDetails[postId];

    if (post === undefined) {
      throw new Error(`Weber Brothers detail page "${page.url}" missing pending listing post.`);
    }

    const record = parseWeberbrothersDetailPage(body.body, post);
    const row = assessWeberbrothersDetail(record);

    const nextPendingDetails = new Map<string, WeberbrothersListingPost>(
      Object.entries(ctx.state.pendingDetails),
    );

    nextPendingDetails.delete(postId);

    return {
      cars: [
        {
          yardCode: WEBERBROTHERS_YARD.code,
          identityKey: post.nativePostId,
          row,
        },
      ],
      state: {
        ...ctx.state,
        pendingDetails: Object.fromEntries(nextPendingDetails),
      },
    };
  },
  onPageFailure(page, error, ctx) {
    // Preserve cross-chunk deferral for transient network/timeout failures on this solo origin.
    if (error.status === undefined && error.rateLimited !== true && error.challenge !== true) {
      return { retryable: { kind: "soft-blocked", reason: error.detail } };
    }

    if (
      page.kind !== "detail" ||
      (error.status !== 404 && error.status !== 301 && error.status !== 410)
    ) {
      return null;
    }

    const postId = page.key.startsWith("weberbrothers:detail:")
      ? page.key.slice("weberbrothers:detail:".length)
      : "";

    const post = ctx.state.pendingDetails[postId];

    if (post === undefined) {
      return null;
    }

    const missingDetailCount = ctx.state.missingDetailCount ?? 0;

    if (missingDetailCount >= MAX_TOLERATED_MISSING_DETAILS) {
      return null;
    }

    const nextPendingDetails = new Map<string, WeberbrothersListingPost>(
      Object.entries(ctx.state.pendingDetails),
    );

    nextPendingDetails.delete(postId);

    return {
      cars: [
        {
          yardCode: WEBERBROTHERS_YARD.code,
          identityKey: post.nativePostId,
          row: {
            kind: "rejected",
            reason: "missing_detail_page",
            vin: null,
            stockNumber: optionalField(post.stock),
            partialVin: null,
          },
        },
      ],
      warnings: [
        `Weber Brothers detail page ${page.url} returned HTTP ${error.status}; skipping removed or redirected donor ${post.nativePostId} (${missingDetailCount + 1}/${MAX_TOLERATED_MISSING_DETAILS}).`,
      ],
      state: {
        ...ctx.state,
        pendingDetails: Object.fromEntries(nextPendingDetails),
        missingDetailCount: missingDetailCount + 1,
      },
    };
  },
  toVehicle(row, yard) {
    if (row.kind === "rejected") {
      return VehicleResult.rejected(row.reason, row.vin ?? undefined, {
        stockNumber: row.stockNumber,
        partialVin: row.partialVin,
      });
    }

    return VehicleResult.accepted({
      source: "weberbrothers",
      vin: row.vin,
      year: row.year,
      make: row.make,
      model: row.model,
      color: row.color,
      stockNumber: row.stockNumber,
      imageUrl: row.imageUrl,
      availableDate: row.availableDate,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? WEBERBROTHERS_YARD.lat ?? 40.3456,
      lng: yard.lng ?? WEBERBROTHERS_YARD.lng ?? -76.5447,
      section: null,
      row: null,
      space: null,
      detailsUrl: row.detailsUrl,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
