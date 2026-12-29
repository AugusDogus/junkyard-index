import * as Engine from "../engine/public.ts";
import {
  balancedElements,
  carriedDonorObservation,
  catalogModelMatches,
  decodeHtmlText,
  hasHtmlClass,
  htmlAttribute,
  indexPriorDonorsByUrl,
  matchCarriedDonor,
  omitPendingEntry,
  priorRawModel,
  requireCompleteHtml,
  stripRawText,
  type CarriedDonorRow,
} from "../platforms/browser-incremental.ts";

const ORIGIN = "https://603autosalvage.com";
const CATALOG_URL = `${ORIGIN}/parts-vehicles/`;
const CONTACT_URL = `${ORIGIN}/contact-us/`;
const CODE = "plaistow";
const REFRESH_CYCLE_DAYS = 6;

const EXPECTED_MAP_SRC =
  "https://maps.google.com/maps?q=603+Auto+Salvage+233+Main+St+Plaistow+NH+03865&t=m&z=15&output=embed&iwloc=near";

const REQUIRED_LABELS = new Set(["VIN", "Year / Make / Model"]);

const OPTIONAL_LABELS = new Set([
  "Stock #",
  "Engine",
  "Transmission",
  "Exterior Color",
  "Trim Level",
]);

interface Six03CardMeta {
  readonly make: string;
  readonly year: string;
}

interface Six03ParsedDetail {
  readonly kind: "detail";
  readonly path: string;
  readonly cardMake: string;
  readonly cardYear: string;
  readonly sold: boolean;
  readonly fields: readonly (readonly [string, string | null])[];
  readonly headings: readonly string[];
  readonly image: string | null;
}

export type Six03Row = CarriedDonorRow | Six03ParsedDetail;

type Six03State = {
  readonly pending: Readonly<Record<string, readonly [string, string]>>;
};

const YARD: Engine.YardDefinition = {
  code: CODE,
  name: "603 Auto Salvage",
  operator: "603 Auto Salvage",
  address: "233 Main St",
  city: "Plaistow",
  state: "NH",
  stateName: "New Hampshire",
  postalCode: "03865",
  lat: 42.8545693,
  lng: -71.1094333,
  websiteUrl: ORIGIN,
  phone: "603-392-7313",
  email: "parts@603autosalvage.com",
  service: Engine.YardService.resolve("six03", CODE),
  initialMinimumCount: 324,
};

function donorPath(raw: string): string | null {
  const url = URL.parse(raw);

  return url !== null &&
    url.origin === ORIGIN &&
    url.href === raw &&
    url.username.length === 0 &&
    url.password.length === 0 &&
    url.search.length === 0 &&
    url.hash.length === 0 &&
    /^\/parts-vehicles\/[a-z0-9]+(?:-[a-z0-9]+)*\/$/u.test(url.pathname)
    ? url.pathname
    : null;
}

function pageReq(kind: Engine.PageKind, url: string, key: string): Engine.PageRequest {
  return {
    key,
    kind,
    url,
    expectedMime: "text/html",
    followRedirects: false,
    extraHeaders: { Referer: CATALOG_URL },
    retryableStatuses: [500, 502, 503, 504],
    deferrableStatuses: [403, 500, 502, 503, 504],
    yardCode: CODE,
  };
}

function validateDocument(raw: string, canonical: string): string {
  const html = stripRawText(raw);
  requireCompleteHtml(html, "603");

  const canonicals = [...html.matchAll(/<link\b[^>]*>/giu)].flatMap(([tag]) =>
    htmlAttribute(tag, "rel") === "canonical"
      ? [decodeHtmlText(htmlAttribute(tag, "href") ?? "")]
      : [],
  );

  const hasPhone = [...html.matchAll(/<a\b[^>]*>/giu)].some(([tag]) => {
    const href = htmlAttribute(tag, "href") ?? "";

    return /^tel:/iu.test(href) && href.replace(/\D/gu, "") === "6033927313";
  });

  if (
    canonicals.length !== 1 ||
    canonicals[0] !== canonical ||
    !hasPhone ||
    !decodeHtmlText(html).includes("603 Auto Salvage")
  ) {
    throw new Error("603 canonical destination, owner, or phone changed.");
  }

  return html;
}

function completeMain(html: string): string {
  const matches = [...html.matchAll(/<main\b[^>]*>([\s\S]*?)<\/main\s*>/giu)];

  if (matches.length !== 1 || [...html.matchAll(/<\/?main\b/giu)].length !== 2) {
    throw new Error("603 expected one complete native <main> region.");
  }

  return matches[0]?.[1] ?? "";
}

function assertTerminalControls(html: string): void {
  for (const match of html.matchAll(/(<(?:a|button)\b[^>]*>)([\s\S]*?)<\/(?:a|button)\s*>/giu)) {
    const tag = match[1] ?? "";

    if (
      htmlAttribute(tag, "id") === "pv-load-btn" &&
      htmlAttribute(tag, "onclick") === "pvLoadMore()"
    ) {
      continue;
    }

    if (
      /next|prev/iu.test(htmlAttribute(tag, "rel") ?? "") ||
      /paginat|load.?more|page-link/iu.test(htmlAttribute(tag, "class") ?? "") ||
      /^(?:next|load more|see more|older|newer)\b/iu.test(decodeHtmlText(match[2] ?? ""))
    ) {
      throw new Error("603 native continuation changed.");
    }
  }
}

function assertContinuations(html: string, displacedMain: string | null): void {
  const known = `${CATALOG_URL}page/2/`;
  let headLinks = 0;
  let displacedLinks = 0;
  let localButtons = 0;
  let displacedPagination = 0;

  for (const match of html.matchAll(/(<nav\b[^>]*>)([\s\S]*?)<\/nav\s*>/giu)) {
    if (!/paginat/iu.test(htmlAttribute(match[1] ?? "", "class") ?? "")) continue;

    if (
      displacedMain !== null &&
      displacedMain.includes(match[0]) &&
      decodeHtmlText(match[2] ?? "") === "Next \u2192" &&
      (match[2] ?? "").includes(`href="${known}"`)
    ) {
      displacedPagination += 1;
    } else {
      throw new Error("603 unclassified pagination container changed the donor graph.");
    }
  }

  for (const [tag] of html.matchAll(/<link\b[^>]*>/giu)) {
    const rel = (htmlAttribute(tag, "rel") ?? "").toLowerCase().split(/\s+/u);

    if (!rel.some((v) => v === "next" || v === "prev")) continue;

    if (
      displacedMain !== null &&
      rel.length === 1 &&
      rel[0] === "next" &&
      decodeHtmlText(htmlAttribute(tag, "href") ?? "") === known
    ) {
      headLinks += 1;
    } else {
      throw new Error("603 unclassified head continuation changed the donor graph.");
    }
  }

  for (const match of html.matchAll(/(<(?:a|button)\b[^>]*>)([\s\S]*?)<\/(?:a|button)\s*>/giu)) {
    const tag = match[1] ?? "";
    const href = decodeHtmlText(htmlAttribute(tag, "href") ?? "");
    const url = URL.parse(href, ORIGIN);
    const label = decodeHtmlText(match[2] ?? "");

    if (
      displacedMain !== null &&
      htmlAttribute(tag, "id") === "pv-load-btn" &&
      htmlAttribute(tag, "onclick") === "pvLoadMore()"
    ) {
      localButtons += 1;
      continue;
    }

    if (
      displacedMain !== null &&
      href === known &&
      displacedMain.includes(match[0]) &&
      /^Next\s+\u2192$/u.test(label)
    ) {
      displacedLinks += 1;
      continue;
    }

    const rel = (htmlAttribute(tag, "rel") ?? "").split(/\s+/u);

    const remote =
      url !== null &&
      ([...url.searchParams.keys()].some((key) =>
        /^(?:page|paged|batch|offset|cursor|start|limit|pagination|loadmore)$/iu.test(key),
      ) ||
        (url.search !== "" && /^\d+$/u.test(label)));

    if (
      remote ||
      rel.some((v) => /^(?:next|prev)$/iu.test(v)) ||
      /^(?:next|previous|prev|load more|see more|older|newer)\b/iu.test(label) ||
      /\bdata-(?:cursor|page|paged|offset|batch|slice|next|continuation|more|load)[\s=]/iu.test(
        tag,
      ) ||
      /paginat|page-link|load.?more/iu.test(htmlAttribute(tag, "class") ?? "") ||
      (url?.origin === ORIGIN && /^\/parts-vehicles\/page\//u.test(url.pathname))
    ) {
      throw new Error("603 unclassified continuation changed the finite donor graph.");
    }
  }

  if (
    displacedMain !== null &&
    (headLinks !== 1 || displacedLinks !== 1 || displacedPagination !== 1 || localButtons !== 1)
  ) {
    throw new Error("603 displaced WordPress continuation boundary changed.");
  }
}

function contactOwnershipValid(raw: string): boolean {
  try {
    const html = validateDocument(raw, CONTACT_URL);

    const visits = balancedElements(html, "div", (tag) => hasHtmlClass(tag, "contact-info-card"), {
      disallowNestedMatch: true,
    })
      .map(({ body }) => decodeHtmlText(body))
      .filter((plain) => plain.startsWith("Visit Us"));

    const maps = [...html.matchAll(/<iframe\b[^>]*>/giu)].map(([tag]) =>
      decodeHtmlText(htmlAttribute(tag, "src") ?? ""),
    );

    return (
      visits.length === 1 &&
      (visits[0]?.includes("233 Main St, Plaistow, NH 03865") ?? false) &&
      (visits[0]?.includes("(603) 392-7313") ?? false) &&
      maps.length === 1 &&
      maps[0] === EXPECTED_MAP_SRC
    );
  } catch {
    return false;
  }
}

function optionalProjection(value: string): string | null {
  const trimmed = value.trim();

  return trimmed.length <= 500 ? trimmed : null;
}

function parseCatalog(raw: string) {
  const html = validateDocument(raw, CATALOG_URL);

  const archives = balancedElements(
    html,
    "div",
    (tag) => htmlAttribute(tag, "id") === "pv-custom-archive",
    { disallowNestedMatch: true },
  );

  const archive = archives[0];

  const runtimes = [...raw.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/giu)].flatMap((m) => {
    const body = m[1] ?? "";

    return body.includes('getElementById("pv-custom-archive")') ? [body] : [];
  });

  const runtime = runtimes[0] ?? "";

  if (
    archives.length !== 1 ||
    archive === undefined ||
    runtimes.length !== 1 ||
    !runtime.includes('m.innerHTML="";m.appendChild(a);a.style.display="block"') ||
    !runtime.includes("var PV_PER=24;var PV_MORE=12;") ||
    !runtime.includes("function pvLoadMore()") ||
    !runtime.includes("if(added>=12)break") ||
    /\b(?:fetch|XMLHttpRequest|ajax)\b/u.test(runtime)
  ) {
    throw new Error("603 complete local reveal graph changed.");
  }

  assertTerminalControls(archive.body);

  const posts = balancedElements(archive.body, "div", (tag) => hasHtmlClass(tag, "pv-card"), {
    disallowNestedMatch: true,
  }).map(({ tag, body }) => {
    const headings = [...body.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3\s*>/giu)];
    const anchors = [...body.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a\s*>/giu)];

    const destinations = anchors.map((m) =>
      decodeHtmlText(htmlAttribute(m[1] ?? "", "href") ?? ""),
    );

    const destination = destinations[0] ?? "";
    const path = donorPath(destination);
    const heading = decodeHtmlText(headings[0]?.[1] ?? "");

    if (
      headings.length !== 1 ||
      anchors.length !== 2 ||
      destinations.some((u) => u !== destination) ||
      path === null ||
      heading.length === 0
    ) {
      throw new Error("603 native card heading or destination is ambiguous.");
    }

    let cardImage: string | null = null;
    const imgMatch = body.match(/<img\b[^>]*>/iu);

    if (imgMatch !== null) {
      try {
        const rawSrc = decodeHtmlText(htmlAttribute(imgMatch[0], "src") ?? "");
        cardImage = nativeImage(rawSrc.length <= 1000 ? rawSrc : null);
      } catch {
        cardImage = null;
      }
    }

    return {
      path,
      make: decodeHtmlText(htmlAttribute(tag, "data-make") ?? ""),
      year: decodeHtmlText(htmlAttribute(tag, "data-year") ?? ""),
      heading,
      imageUrl: cardImage,
    };
  });

  if (posts.length === 0 || new Set(posts.map((p) => p.path)).size !== posts.length) {
    throw new Error("603 catalog is empty or repeats a donor path.");
  }

  const counts = [...archive.body.matchAll(/<span\b[^>]*>\s*(\d+) Vehicles\s*<\/span>/giu)];

  const loadButtons = [...archive.body.matchAll(/<button\b[^>]*>/giu)].filter(
    ([tag]) => htmlAttribute(tag, "id") === "pv-load-btn",
  );

  const totalCardDivs = [...html.matchAll(/<div\b[^>]*>/giu)].filter(([tag]) =>
    hasHtmlClass(tag, "pv-card"),
  ).length;

  if (
    counts.length !== 1 ||
    Number(counts[0]?.[1]) !== posts.length ||
    loadButtons.length !== 1 ||
    totalCardDivs !== posts.length
  ) {
    throw new Error("603 native count, card coverage, or local reveal control changed.");
  }

  const main = completeMain(html);
  assertContinuations(html, main);

  const postByPath = new Map(posts.map((p) => [p.path, p] as const));
  const embedded = new Map<string, Six03ParsedDetail>();

  for (const match of main.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article\s*>/giu)) {
    const body = match[1] ?? "";
    const headings = [...body.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2\s*>/giu)];
    const anchors = [...(headings[0]?.[1] ?? "").matchAll(/<a\b[^>]*>/giu)];
    const dest = decodeHtmlText(htmlAttribute(anchors[0]?.[0] ?? "", "href") ?? "");
    const path = donorPath(dest);
    const paragraphs = [...body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p\s*>/giu)];
    const plain = decodeHtmlText(paragraphs[0]?.[1] ?? "");
    const card = path !== null ? postByPath.get(path) : undefined;

    if (
      path === null ||
      card === undefined ||
      embedded.has(path) ||
      headings.length !== 1 ||
      anchors.length !== 1 ||
      paragraphs.length !== 1
    ) {
      throw new Error("603 embedded article destination or excerpt boundary changed.");
    }

    const unit =
      /Unit Data Stock # (.*?) VIN(?: (.*?))? Mileage .*? Year \/ Make \/ Model (.*?) Engine(.*?) Transmission(.*?) Exterior Color(.*?) Drive Type/u.exec(
        plain,
      );

    const nativeHeading = plain.split(" | Vehicle Record")[0] ?? "";

    if (unit === null || nativeHeading.length === 0 || !plain.includes(" | Vehicle Record")) {
      throw new Error("603 embedded donor excerpt grammar changed.");
    }

    embedded.set(path, {
      kind: "detail",
      path,
      cardMake: card.make,
      cardYear: card.year,
      sold: false,
      fields: [
        ["Stock #", optionalProjection(unit[1] ?? "")],
        ["VIN", (unit[2] ?? "").trim()],
        ["Year / Make / Model", (unit[3] ?? "").trim()],
        ["Engine", optionalProjection(unit[4] ?? "")],
        ["Transmission", optionalProjection(unit[5] ?? "")],
        ["Exterior Color", optionalProjection(unit[6] ?? "")],
      ],
      headings: [decodeHtmlText(headings[0]?.[1] ?? ""), nativeHeading],
      image: null,
    });
  }

  for (const [tag] of html.matchAll(/<a\b[^>]*>/giu)) {
    const href = decodeHtmlText(htmlAttribute(tag, "href") ?? "");
    const url = URL.parse(href, ORIGIN);

    if (
      url?.pathname.startsWith("/parts-vehicles/") &&
      url.pathname !== "/parts-vehicles/" &&
      !/^\/parts-vehicles\/page\/\d+\/$/u.test(url.pathname) &&
      !postByPath.has(url.pathname)
    ) {
      throw new Error("603 donor destination appears outside the published custom grid.");
    }
  }

  return { posts, embedded };
}

function parseDetail(raw: string, path: string, meta: Six03CardMeta): Six03ParsedDetail {
  const html = validateDocument(raw, `${ORIGIN}${path}`);
  const main = completeMain(html);
  assertContinuations(html, null);
  assertTerminalControls(main);

  const units = balancedElements(main, "div", (tag) => hasHtmlClass(tag, "vr-unit-data"), {
    disallowNestedMatch: true,
  });

  const containers = [...main.matchAll(/<div\b[^>]*>/giu)].filter(([tag]) =>
    hasHtmlClass(tag, "vr-container"),
  );

  const unit = units[0];

  if (units.length !== 1 || unit === undefined || containers.length !== 1) {
    throw new Error("603 donor article lacks one complete native Unit Data region.");
  }

  if (
    [...unit.body.matchAll(/<table\b/giu)].length !== 1 ||
    [...unit.body.matchAll(/<\/table\s*>/giu)].length !== 1
  ) {
    throw new Error("603 Unit Data table is truncated or nested.");
  }

  const fields: (readonly [string, string | null])[] = [];
  const optionals = new Map<string, (string | null)[]>();
  let sold = false;

  for (const match of unit.body.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/giu)) {
    const cells = [...(match[1] ?? "").matchAll(/<td\b[^>]*>([\s\S]*?)<\/td\s*>/giu)];

    if (cells.length !== 2) {
      throw new Error("603 Unit Data row changed its two-cell grammar.");
    }

    const label = decodeHtmlText(cells[0]?.[1] ?? "");
    const value = decodeHtmlText(cells[1]?.[1] ?? "");

    if (OPTIONAL_LABELS.has(label)) {
      optionals.set(label, [...(optionals.get(label) ?? []), optionalProjection(value)]);
    } else if (REQUIRED_LABELS.has(label)) {
      fields.push([label, value]);
    } else if (label === "Status" && /\b(?:sold|unavailable|crushed|removed)\b/iu.test(value)) {
      sold = true;
    }
  }

  for (const [label, values] of optionals) {
    const meaningful = [...new Set(values.filter((v) => v !== ""))];
    let resolved: string | null = null;

    if (meaningful.length === 0) resolved = "";
    else if (meaningful.length === 1) resolved = meaningful[0] ?? null;

    fields.push([label, resolved]);
  }

  if (
    [...unit.body.matchAll(/<\/?tr\b/giu)].length !==
      [...unit.body.matchAll(/<tr\b/giu)].length * 2 ||
    !fields.some(([k]) => k === "Year / Make / Model") ||
    !fields.some(([k]) => k === "VIN")
  ) {
    throw new Error("603 Unit Data has truncated rows or lost its native identity fields.");
  }

  const headers = [...main.matchAll(/(<h1\b[^>]*>)([\s\S]*?)<\/h1\s*>/giu)];
  const entry = headers.filter((m) => hasHtmlClass(m[1] ?? "", "entry-title"));
  const primary = headers.filter((m) => !hasHtmlClass(m[1] ?? "", "entry-title"));

  if (
    headers.length !== 2 ||
    entry.length !== 1 ||
    primary.length !== 1 ||
    (primary[0]?.index ?? main.length) >= main.indexOf(unit.tag)
  ) {
    throw new Error("603 native decorated title / primary donor heading boundary changed.");
  }

  const headings = [decodeHtmlText(entry[0]?.[2] ?? ""), decodeHtmlText(primary[0]?.[2] ?? "")];
  let malformedImage = false;

  const images = [...main.matchAll(/<img\b[^>]*>/giu)].filter(([tag]) => {
    try {
      return htmlAttribute(tag, "id") === "main-vehicle-img";
    } catch {
      malformedImage = true;

      return false;
    }
  });

  let image: string | null = null;

  if (!malformedImage && images.length === 1 && images[0] !== undefined) {
    try {
      const value = decodeHtmlText(htmlAttribute(images[0][0], "src") ?? "");
      image = value.length <= 1000 ? value : null;
    } catch {
      image = null;
    }
  }

  return {
    kind: "detail",
    path,
    cardMake: meta.make,
    cardYear: meta.year,
    sold,
    fields,
    headings,
    image,
  };
}

const usableText = (raw: string) =>
  /[a-z0-9]/iu.test(raw) &&
  !/^(?:unknown|other|n\/?a|none|null|undefined|not available)$/iu.test(raw);

interface MakeModelPair {
  readonly make: string;
  readonly model: string;
}

function parseMakeModel(rest: string): MakeModelPair {
  const trimmed = rest.trim();
  const prefix = Engine.matchCanonicalMakePrefix(trimmed);

  if (prefix !== null) {
    return { make: prefix.make, model: trimmed.slice(prefix.end).trim() };
  }

  const space = trimmed.indexOf(" ");

  if (space === -1) return { make: Engine.normalizeCanonicalMake(trimmed), model: "" };

  return {
    make: Engine.normalizeCanonicalMake(trimmed.slice(0, space)),
    model: trimmed.slice(space + 1).trim(),
  };
}

function nativeIdentity(raw: string, cardMake: string) {
  const match = /^(\d{4})\s+(.+)$/u.exec(raw);
  const remainder = match?.[2] ?? "";
  const parsed = parseMakeModel(remainder);
  const prefix = `${parsed.make} `;
  const lowerCard = cardMake.toLowerCase();

  const nativeMake =
    parsed.make.toLowerCase() === lowerCard ||
    parsed.make.toLowerCase().startsWith(`${lowerCard} `);

  const ok = nativeMake && remainder.toLowerCase().startsWith(prefix.toLowerCase());

  return {
    year: match?.[1] ?? "",
    make: ok ? parsed.make : "",
    model: ok ? remainder.slice(prefix.length).trim() : "",
  };
}

function optionalField(record: Six03ParsedDetail, label: string): string | null {
  const values = record.fields.filter(([k]) => k === label).map(([, v]) => v);

  if (values.includes(null)) return null;

  const unique = [...new Set(values.filter((v): v is string => v !== null && usableText(v)))];

  return unique.length === 1 ? (unique[0] ?? null) : null;
}

function nativeImage(raw: string | null): string | null {
  if (raw === null) return null;
  const url = URL.parse(raw);

  return url !== null &&
    url.origin === ORIGIN &&
    url.username.length === 0 &&
    url.password.length === 0 &&
    url.search.length === 0 &&
    url.hash.length === 0 &&
    /^\/wp-content\/uploads\/\d{4}\/\d{2}\/[a-zA-Z0-9_.-]+\.(?:jpe?g|png|webp)$/iu.test(
      url.pathname,
    ) &&
    !/salvage-yard-overview|logo|placeholder|default/iu.test(url.pathname)
    ? url.href
    : null;
}

function makeMatchesCard(priorMake: string, cardMake: string): boolean {
  const cardLower = cardMake.trim().toLowerCase();
  const priorLower = priorMake.trim().toLowerCase();

  if (cardLower.length === 0) return true;

  if (priorLower === cardLower || priorLower.startsWith(`${cardLower} `)) return true;

  const normPrior = Engine.normalizeCanonicalMake(priorMake).toLowerCase();
  const normCard = Engine.normalizeCanonicalMake(cardMake).toLowerCase();

  return normPrior === normCard || normPrior.startsWith(`${cardLower} `);
}

function stripLeadingMake(raw: string, makes: readonly string[]): string {
  const unique = new Set<string>();

  for (const m of makes) {
    const trimmed = m.trim();

    if (trimmed.length > 0) unique.add(trimmed);
  }

  const ordered = [...unique].sort((a, b) => b.length - a.length);

  const lower = raw.toLowerCase();

  for (const mk of ordered) {
    const ml = mk.toLowerCase();

    if (lower.startsWith(`${ml} `)) return raw.slice(mk.length + 1).trim();
  }

  return raw.trim();
}

function six03ModelMatches(
  heading: string,
  cardMake: string,
  prior: Engine.CensusVehicle,
): boolean {
  const withoutYear = heading.replace(/^\d{4}\s+/u, "").trim();
  const rawPriorModel = priorRawModel(prior);

  if (catalogModelMatches(withoutYear, rawPriorModel)) return true;

  const makes = [
    cardMake,
    prior.make,
    ...(prior.sourceMake !== null && prior.sourceMake !== undefined ? [prior.sourceMake] : []),
  ];

  const cardModel = stripLeadingMake(withoutYear, makes);
  const priorModel = stripLeadingMake(rawPriorModel, makes);

  if (catalogModelMatches(cardModel, priorModel)) return true;

  const colorBase = (prior.color ?? "").replace(/\s*\([^)]*\)\s*$/u, "").trim();

  if (colorBase.length > 0 && cardModel.toLowerCase().endsWith(` ${colorBase.toLowerCase()}`)) {
    return catalogModelMatches(cardModel.slice(0, -(colorBase.length + 1)).trim(), priorModel);
  }

  return false;
}

export const SIX03_SOURCE: Engine.SourceDefinition<Six03Row, Six03State> = {
  source: "six03",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "six03",
    transport: "proxy",
    limits: {
      requestTimeoutMs: {
        value: 35_000,
        reason:
          "603 WordPress + Cloudflare DYNAMIC pages can stall past 20s; 35s avoids false timeouts.",
      },
      maxBodyBytes: {
        value: 2 * 1024 * 1024,
        reason: "603 caps individual HTML documents at 2 MiB.",
      },
      spacingMs: {
        value: 1_600,
        reason: "603 enforces a 1.6s minimum spacing gap between GETs.",
      },
      maxPagesPerChunk: {
        value: 8,
        reason: "603 bounds chunks to 8 native GETs under Cloudflare pacing.",
      },
    },
  },
  start: () => ({
    pages: [pageReq("owner-guard", CONTACT_URL, "six03:contact")],
    initialState: { pending: {} },
  }),
  read(page, body, { state, priorRun }) {
    if (page.kind === "owner-guard") {
      if (!contactOwnershipValid(body.body)) {
        return {
          yardGuardFailure: {
            yardCode: CODE,
            reason: "owner-or-config-changed",
            detail: "603 native Visit Us address, phone, or physical map changed.",
          },
        };
      }

      return { next: [pageReq("directory", CATALOG_URL, "six03:catalog")] };
    }

    if (page.kind === "directory") {
      const catalog = parseCatalog(body.body);
      const priorByUrl = indexPriorDonorsByUrl(priorRun, CODE);
      const cars: Engine.RawRowObservation<Six03Row>[] = [];
      const next: Engine.PageRequest[] = [];
      const pending: Record<string, readonly [string, string]> = {};

      for (const post of catalog.posts) {
        const embedded = catalog.embedded.get(post.path);

        if (embedded !== undefined) {
          cars.push({ yardCode: CODE, identityKey: `${ORIGIN}${post.path}`, row: embedded });
          continue;
        }

        const detailsUrl = `${ORIGIN}${post.path}`;

        const carried = matchCarriedDonor({
          priorByUrl,
          detailsUrl,
          fetchedAtMs: body.fetchedAt,
          refreshCycleDays: REFRESH_CYCLE_DAYS,
          matchesCatalog: (prior) => {
            const yearOk = post.year.length === 0 || String(prior.year) === post.year;

            const makeOk =
              makeMatchesCard(prior.make, post.make) ||
              (prior.sourceMake !== null &&
                prior.sourceMake !== undefined &&
                makeMatchesCard(prior.sourceMake, post.make));

            return yearOk && makeOk && six03ModelMatches(post.heading, post.make, prior);
          },
          withCatalogFields: (prior) => ({ ...prior, imageUrl: post.imageUrl }),
        });

        if (carried !== null) {
          cars.push(carriedDonorObservation(CODE, carried));
        } else {
          pending[post.path] = [post.make, post.year];
          next.push(pageReq("detail", detailsUrl, `six03:detail:${post.path}`));
        }
      }

      return { cars, next, state: { pending } };
    }

    const path = donorPath(page.url);
    const meta = path !== null ? state.pending[path] : undefined;

    if (path === null || meta === undefined) {
      throw new Error(`603 detail page "${page.url}" has no pending catalog metadata.`);
    }

    const detail = parseDetail(body.body, path, { make: meta[0], year: meta[1] });

    return {
      cars: [{ yardCode: CODE, identityKey: `${ORIGIN}${path}`, row: detail }],
      state: { pending: omitPendingEntry(state.pending, path) },
    };
  },
  toVehicle(row, yard) {
    if (row.kind === "carried") {
      return Engine.VehicleResult.accepted({
        ...row.vehicle,
        source: "six03",
        locationCode: yard.code,
        locationName: yard.name,
        locationCity: yard.city,
        state: yard.stateName,
        stateAbbr: yard.state,
        lat: yard.lat ?? YARD.lat ?? 42.8545693,
        lng: yard.lng ?? YARD.lng ?? -71.1094333,
      });
    }

    const ymmValues = row.fields.flatMap(([k, v]) =>
      k === "Year / Make / Model" && v !== null ? [v] : [],
    );

    const vinValues = row.fields.flatMap(([k, v]) => (k === "VIN" && v !== null ? [v] : []));

    const hasBlankOrSoldVin =
      vinValues.length > 0 &&
      vinValues.every((raw) => {
        const trimmed = raw.trim();

        return (
          trimmed.length === 0 || /^(?:sold|unavailable|removed|crushed|n\/?a)$/iu.test(trimmed)
        );
      });

    if (row.sold || hasBlankOrSoldVin) {
      return Engine.VehicleResult.rejected(
        row.sold
          ? "603 donor marked sold or unavailable."
          : "603 donor removed or unavailable (blank/sold VIN).",
      );
    }

    const years = [row.cardYear, ...ymmValues.map((raw) => nativeIdentity(raw, row.cardMake).year)];

    const vins = [
      ...new Set(
        vinValues.flatMap((raw) =>
          years.flatMap((yr) => {
            const v = Engine.inventoryVin(raw, yr);

            return v !== null ? [v] : [];
          }),
        ),
      ),
    ];

    const claims = ymmValues.map((raw) => nativeIdentity(raw, row.cardMake));
    const identity = claims[0];
    const primary = nativeIdentity((row.headings[1] ?? "").split(" | ")[0] ?? "", row.cardMake);
    const vin = vins[0];
    const yearNum = identity !== undefined ? Number(identity.year) : 0;

    const sameId = (a: typeof primary, b: typeof primary) =>
      a.year === b.year && a.make === b.make && a.model === b.model;

    if (
      vin === undefined ||
      vins.length !== 1 ||
      identity === undefined ||
      !usableText(identity.make) ||
      !usableText(identity.model) ||
      yearNum < 1886 ||
      yearNum > 2100 ||
      claims.some((c) => !sameId(c, identity)) ||
      !sameId(primary, identity) ||
      (row.cardYear.length > 0 && row.cardYear !== identity.year) ||
      donorPath(`${ORIGIN}${row.path}`) === null ||
      row.headings.some((h) => {
        const native = nativeIdentity(h.split(" | ")[0] ?? "", row.cardMake);

        return native.year !== identity.year || !native.make || !native.model;
      })
    ) {
      return Engine.VehicleResult.rejected(
        "Incomplete or inconsistent 603 donor identity.",
        vins.length === 1 ? vin : undefined,
        {
          stockNumber: optionalField(row, "Stock #"),
          partialVin: vinValues[0] ?? null,
          year: Number.isInteger(yearNum) && yearNum > 0 ? yearNum : null,
          make: identity?.make || null,
          model: identity?.model || null,
        },
      );
    }

    const canonicalMake = Engine.normalizeCanonicalMake(identity.make);

    return Engine.VehicleResult.accepted({
      source: "six03",
      vin,
      year: yearNum,
      make: canonicalMake,
      model: identity.model,
      sourceMake: canonicalMake,
      sourceModel: identity.model,
      stockNumber: optionalField(row, "Stock #"),
      imageUrl: nativeImage(row.image),
      availableDate: null,
      color: Engine.normalizeCanonicalColor(optionalField(row, "Exterior Color")),
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? YARD.lat ?? 42.8545693,
      lng: yard.lng ?? YARD.lng ?? -71.1094333,
      detailsUrl: `${ORIGIN}${row.path}`,
      partsUrl: null,
      pricesUrl: null,
      section: null,
      row: null,
      space: null,
      engine: optionalField(row, "Engine"),
      trim: optionalField(row, "Trim Level"),
      transmission: optionalField(row, "Transmission"),
    });
  },
};
