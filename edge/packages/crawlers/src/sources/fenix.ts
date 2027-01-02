import * as Engine from "../engine/public.ts";
import {
  assertCompleteHtmlDocument,
  decodeHtmlEntities,
  hasClassToken,
  htmlAttribute,
  plainHtmlText,
} from "../platforms/html-scrape.ts";

const ORIGIN = "https://fenixupull.com";
const INVENTORY_URL = `${ORIGIN}/recent-inventory/`;

type FenixYardCode = "elmira" | "binghamton" | "east-syracuse" | "moultrie";

type FenixOrder = "DESC" | "ASC";

type FenixSortColumn = "date_placed" | "model";

const YARD_CODES: readonly FenixYardCode[] = ["elmira", "binghamton", "east-syracuse", "moultrie"];

const LOCATION_COOKIE: Readonly<Record<FenixYardCode, string>> = {
  elmira: "1",
  binghamton: "2",
  "east-syracuse": "3",
  moultrie: "4",
};

const YARDS_BY_CODE: Readonly<Record<FenixYardCode, Engine.YardDefinition>> = {
  elmira: {
    code: "elmira",
    name: "Fenix U-Pull Elmira",
    operator: "Fenix U-Pull",
    address: "1592 Sears Road",
    city: "Elmira",
    state: "NY",
    stateName: "New York",
    postalCode: "14903",
    lat: 42.156052,
    lng: -76.8627312,
    websiteUrl: `${ORIGIN}/elmira-ny?setLocation=elmira-ny`,
    phone: "+16077393851",
    email: "info@fenixupull.com",
    mapUrl: "42.15589,-76.86269",
    service: Engine.YardService.resolve("fenix", "elmira"),
    initialMinimumCount: 1,
  },
  binghamton: {
    code: "binghamton",
    name: "Fenix U-Pull Binghamton",
    operator: "Fenix U-Pull",
    address: "230 Colesville Rd",
    city: "Binghamton",
    state: "NY",
    stateName: "New York",
    postalCode: "13904",
    lat: 42.1094648,
    lng: -75.8217977,
    websiteUrl: `${ORIGIN}/binghamton-ny?setLocation=binghamton-ny`,
    phone: "+16077751900",
    email: "info@fenixupull.com",
    mapUrl: "42.108492,-75.820253",
    service: Engine.YardService.resolve("fenix", "binghamton"),
    initialMinimumCount: 1,
  },
  "east-syracuse": {
    code: "east-syracuse",
    name: "Fenix U-Pull East Syracuse",
    operator: "Fenix U-Pull",
    address: "7030 Myers Road",
    city: "East Syracuse",
    state: "NY",
    stateName: "New York",
    postalCode: "13057",
    lat: 43.094055,
    lng: -76.037907,
    websiteUrl: `${ORIGIN}/east-syracuse-ny?setLocation=east-syracuse-ny`,
    phone: "+13156567533",
    email: "info@fenixupull.com",
    mapUrl: "43.094055,-76.037907",
    service: Engine.YardService.resolve("fenix", "east-syracuse"),
    initialMinimumCount: 1,
  },
  moultrie: {
    code: "moultrie",
    name: "Fenix U-Pull Moultrie",
    operator: "Fenix U-Pull",
    address: "232 Industrial Road",
    city: "Moultrie",
    state: "GA",
    stateName: "Georgia",
    postalCode: "31768",
    lat: 31.186237400954,
    lng: -83.734815292513,
    websiteUrl: `${ORIGIN}/moultrie-ga?setLocation=moultrie-ga`,
    phone: "+12299851052",
    email: "info@fenixupull.com",
    mapUrl: "31.18786,-83.735001",
    service: Engine.YardService.resolve("fenix", "moultrie"),
    initialMinimumCount: 1,
  },
};

const YARDS: readonly Engine.YardDefinition[] = YARD_CODES.map((code) => YARDS_BY_CODE[code]);

const EXPECTED_HEADERS = [
  "Date Placed In Yard",
  "Make",
  "Model",
  "Year",
  "Row",
  "VIN",
  "Stock Number",
  "Location",
  "Image",
  "",
] as const;

export interface FenixRow {
  readonly id: string;
  readonly datePlacedInYard: string;
  readonly make: string;
  readonly model: string;
  readonly year: string;
  readonly row: string;
  readonly vin: string;
  readonly stock: string;
  readonly photoUrl: string | null;
  readonly fetchedAt: number;
}

type FenixYardState = {
  readonly expectedLastPage: number | null;
  readonly descTotal: number;
  readonly passRowTotal: number;
  readonly seenIds: readonly string[];
};

type FenixState = {
  readonly byYard: Readonly<Record<FenixYardCode, FenixYardState>>;
};

function emptyYardState(): FenixYardState {
  return {
    expectedLastPage: null,
    descTotal: 0,
    passRowTotal: 0,
    seenIds: [],
  };
}

function fenixPageUrl(order: FenixOrder, page: number, sortCol: FenixSortColumn): string {
  if (sortCol === "date_placed" && order === "DESC" && page === 1) return INVENTORY_URL;

  return `${INVENTORY_URL}?sort_column=${sortCol}&sort_direction=${order}&pg=${page}`;
}

function fenixPageReq(
  yard: FenixYardCode,
  sortCol: FenixSortColumn,
  order: FenixOrder,
  page: number,
): Engine.PageRequest {
  return {
    key: `fenix:${yard}:${sortCol}:${order}:${page}`,
    kind: "listing",
    url: fenixPageUrl(order, page, sortCol),
    expectedMime: "text/html",
    followRedirects: false,
    extraHeaders: {
      accept: "text/html",
      cookie: `fnx_location=${LOCATION_COOKIE[yard]}`,
    },
    yardCode: yard,
  };
}

function fenixPhotoUrl(raw: string | null, id: string): string | null {
  if (raw === null || raw.length > 4096 || !/^\d{1,20}$/u.test(id)) return null;
  const url = URL.parse(raw, ORIGIN);

  if (
    url === null ||
    url.origin !== ORIGIN ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !new RegExp(
      `^/wp-content/uploads/20\\d{2}/(?:0[1-9]|1[0-2])/${id}_[1-9]\\d*(?:-\\d+)*(?:-\\d+x\\d+)?\\.(?:jpe?g|png|webp)$`,
      "iu",
    ).test(url.pathname)
  ) {
    return null;
  }

  return url.href;
}

function parsePublishedPageLink(raw: string, order: FenixOrder, sortCol: FenixSortColumn): number {
  const url = URL.parse(raw, ORIGIN);
  const pg = url?.searchParams.get("pg") ?? "";

  if (
    url === null ||
    url.origin !== ORIGIN ||
    url.username ||
    url.password ||
    url.pathname !== "/recent-inventory/" ||
    url.hash ||
    url.searchParams.size !== 3 ||
    url.searchParams.get("sort_column") !== sortCol ||
    url.searchParams.get("sort_direction") !== order ||
    !/^[1-9]\d{0,2}$/u.test(pg)
  ) {
    throw new Error("Fenix published pagination or sort URL changed.");
  }

  return Number(pg);
}

function textOfClass(card: string, name: string): string | null {
  const raw = new RegExp(`<div\\b[^>]*class="${name}"[^>]*>([^<]*)</div>`, "iu").exec(card)?.[1];

  return raw === undefined ? null : plainHtmlText(raw);
}

const provenanceError = (code: FenixYardCode) =>
  new Error(`Fenix yard identity or page link changed for ${code}.`);

function readYardCards(cards: readonly string[]): readonly Engine.ContactObservation[] {
  return YARD_CODES.map((code) => {
    const yard = YARDS_BY_CODE[code];
    const matched = cards.filter((c) => textOfClass(c, "fnx-ls-location-name") === yard.city);
    const card = matched[0];

    if (
      matched.length !== 1 ||
      card === undefined ||
      !card.includes((yard.websiteUrl ?? "").slice(ORIGIN.length))
    ) {
      throw provenanceError(code);
    }

    const href = (pattern: RegExp) => decodeHtmlEntities(pattern.exec(card)?.[1] ?? "");

    return {
      kind: "values",
      yardCode: code,
      values: {
        address: textOfClass(card, "fnx-ls-location-address"),
        postalCode: textOfClass(card, "fnx-ls-location-address2")?.split(" ").at(-1) ?? null,
        phone: href(/href="tel:([^"]+)"/iu),
        email: href(/href="mailto:([^"]+)"/iu),
        mapUrl: href(/href="(https:\/\/www\.google\.com\/maps[^"]+)"/iu),
      },
    };
  });
}

function readYardFooter(html: string, code: FenixYardCode): readonly Engine.ContactObservation[] {
  const yard = YARDS_BY_CODE[code];

  const footers = [...html.matchAll(/<footer\b([^>]*)>([\s\S]*?)<\/footer\s*>/giu)].filter((m) =>
    hasClassToken(`<footer${m[1] ?? ""}>`, "fnx-footer"),
  );

  const footer = footers[0]?.[2];

  if (footers.length !== 1 || footer === undefined) throw provenanceError(code);

  const anchors = [...footer.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/giu)].map((m) => {
    const hrefRaw = htmlAttribute(`<a${m[1] ?? ""}>`, "href");

    return {
      href: hrefRaw === null ? "" : decodeHtmlEntities(hrefRaw),
      body: m[2] ?? "",
    };
  });

  // The footer names its yard only through this link, so it must be our yard's.
  if (!anchors.some((a) => a.href.startsWith(`/${code}-${yard.state.toLowerCase()}/`))) {
    throw provenanceError(code);
  }

  const linked = (prefix: string) =>
    anchors.find((a) => a.href.toLowerCase().startsWith(prefix)) ?? null;

  const map = linked("https://www.google.com/maps");

  const [address = "", cityLine = ""] = (map?.body ?? "")
    .split(/<br\s*\/?>/iu)
    .map((line) => plainHtmlText(line));

  return [
    {
      kind: "values",
      yardCode: code,
      values: {
        address,
        postalCode: cityLine.split(" ").at(-1) ?? null,
        phone: linked("tel:")?.href.slice(4) ?? null,
        email: linked("mailto:")?.href.slice(7) ?? null,
        mapUrl: map?.href ?? null,
      },
    },
  ];
}

function readYardProvenance(
  html: string,
  activeYard: FenixYardCode,
): readonly Engine.ContactObservation[] {
  const cards = html.split(/<div\b[^>]*class="fnx-ls-location-card"[^>]*>/iu).slice(1);

  const hasSplashSelector =
    cards.length > 0 ||
    /<div\b[^>]*\bid\s*=\s*(?:"fullScreenLocationSelector"|'fullScreenLocationSelector')/iu.test(
      html,
    );

  // WordPress renders #fullScreenLocationSelector with all four yard cards on
  // the first request of a session, then sets `fnx_splash=1` which suppresses
  // the splash overlay on subsequent requests in the same chunk. Validate all
  // four splash cards whenever the overlay is rendered, and validate the active
  // yard's persistent <footer class="fnx-footer"> when `fnx_splash=1` omits it.
  return hasSplashSelector ? readYardCards(cards) : readYardFooter(html, activeYard);
}

function extractTableSections(tableHtml: string) {
  const heads = [...tableHtml.matchAll(/<thead\b[^>]*>([\s\S]*?)<\/thead\s*>/giu)];
  const bodies = [...tableHtml.matchAll(/<tbody\b[^>]*>([\s\S]*?)<\/tbody\s*>/giu)];

  if (
    heads.length !== 1 ||
    bodies.length !== 1 ||
    heads[0]?.[1] === undefined ||
    bodies[0]?.[1] === undefined
  ) {
    throw new Error("Fenix inventory table missing single <thead>/<tbody>.");
  }

  return { head: heads[0][1], body: bodies[0][1] };
}

function parseFenixPage(
  raw: string,
  yard: FenixYardCode,
  order: FenixOrder,
  page: number,
  sortCol: FenixSortColumn,
  fetchedAt: number,
) {
  const html = assertCompleteHtmlDocument(raw, `Fenix ${yard} ${sortCol} ${order} page ${page}`);
  const contacts = readYardProvenance(html, yard);

  const yardDef = YARDS_BY_CODE[yard];

  const bodyTag = /<body\b([^>]*)>/iu.exec(html)?.[0] ?? "";
  const scopeText = html.replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ");

  if (
    !hasClassToken(bodyTag, `${yard}-${yardDef.state.toLowerCase()}`) ||
    !scopeText.includes("Fenix U-Pull") ||
    !scopeText.includes("View the full inventory of cars placed in our yard.") ||
    !scopeText.includes("Our inventory is always being updated")
  ) {
    throw new Error(`Fenix active inventory ownership or public scope changed for ${yard}.`);
  }

  const tables = [...html.matchAll(/<table\b([^>]*)>([\s\S]*?)<\/table\s*>/giu)].filter(
    (m) => htmlAttribute(`<table${m[1] ?? ""}>`, "id") === "inv-table",
  );

  const table = tables[0]?.[2];

  if (tables.length !== 1 || table === undefined) {
    throw new Error("Fenix inventory table #inv-table is missing or ambiguous.");
  }

  const { head, body: rowsHtml } = extractTableSections(table);
  const headers = [...head.matchAll(/<th\b([^>]*)>([\s\S]*?)<\/th\s*>/giu)];
  const headerTexts = headers.map((h) => plainHtmlText(h[2] ?? "", { strict: true }));

  if (JSON.stringify(headerTexts) !== JSON.stringify(EXPECTED_HEADERS)) {
    throw new Error("Fenix inventory table columns changed.");
  }

  const opposite: FenixOrder = order === "DESC" ? "ASC" : "DESC";
  const sortHeaderIdx = sortCol === "date_placed" ? 0 : 2;

  const onclick = decodeHtmlEntities(
    htmlAttribute(`<th${headers[sortHeaderIdx]?.[1] ?? ""}>`, "onclick") ?? "",
    { strict: true },
  );

  const oppositePath = /^window\.location\.href='([^']+)'$/u.exec(onclick)?.[1];

  if (
    oppositePath === undefined ||
    parsePublishedPageLink(oppositePath, opposite, sortCol) !== page
  ) {
    throw new Error("Fenix opposite sort control is not source-published.");
  }

  const rowMatches = [...rowsHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/giu)];

  if (/<\/?(?:tr|td|th)\b/iu.test(rowsHtml.replace(/<tr\b[^>]*>[\s\S]*?<\/tr\s*>/giu, ""))) {
    throw new Error("Fenix inventory rows are malformed.");
  }

  const expectedLoc = `${yardDef.city}, ${yardDef.state}`;

  const records: FenixRow[] = rowMatches.map((m) => {
    const rowHtml = m[1] ?? "";
    const cells = [...rowHtml.matchAll(/<td\b([^>]*)>([\s\S]*?)<\/td\s*>/giu)];

    if (
      cells.length !== 10 ||
      /<\/?(?:tr|th)\b|\b(?:rowspan|colspan)\s*=/iu.test(rowHtml) ||
      /<\/?td\b/iu.test(rowHtml.replace(/<td\b[^>]*>[\s\S]*?<\/td\s*>/giu, ""))
    ) {
      throw new Error("Fenix inventory row columns changed.");
    }

    const values = cells.map((c) => plainHtmlText(c[2] ?? "", { strict: true }));

    const links = [...rowHtml.matchAll(/<a\b([^>]*)>/giu)].map((link) => {
      const hrefRaw = htmlAttribute(`<a${link[1] ?? ""}>`, "href");
      const href = hrefRaw === null ? null : decodeHtmlEntities(hrefRaw, { strict: true });
      const url = href !== null ? URL.parse(href, ORIGIN) : null;

      if (
        url === null ||
        url.origin !== ORIGIN ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        !/^\/inventory\/(?:\d{1,20}|STK\d{6})\/?$/u.test(url.pathname)
      ) {
        throw new Error("Fenix donor detail destination is invalid.");
      }

      return url.pathname.split("/")[2] ?? "";
    });

    const id = links[0];

    if (id === undefined || id.length === 0 || new Set(links).size !== 1) {
      throw new Error("Fenix donor detail identity is missing or ambiguous.");
    }

    const imgs = [...(cells[8]?.[2] ?? "").matchAll(/<img\b([^>]*)>/giu)];
    const rawSrc = imgs.length === 1 ? htmlAttribute(`<img${imgs[0]?.[1] ?? ""}>`, "src") : null;

    const photoUrl =
      rawSrc !== null ? fenixPhotoUrl(decodeHtmlEntities(rawSrc, { strict: true }), id) : null;

    const stock = values[6] ?? "";
    const location = values[7] ?? "";

    if (
      location !== expectedLoc ||
      ((/^[1-9]\d{8}$/u.test(stock) || id.startsWith("STK")) && stock !== id)
    ) {
      throw new Error("Fenix donor yard or stock ownership disagrees with its native detail.");
    }

    return {
      id,
      datePlacedInYard: values[0] ?? "",
      make: values[1] ?? "",
      model: values[2] ?? "",
      year: values[3] ?? "",
      row: values[4] ?? "",
      vin: values[5] ?? "",
      stock,
      photoUrl,
      fetchedAt,
    };
  });

  const pagers = [...html.matchAll(/<div\b([^>]*)>([\s\S]*?)<\/div\s*>/giu)].filter((m) =>
    hasClassToken(`<div${m[1] ?? ""}>`, "fnx-pagination"),
  );

  const pager = pagers[0]?.[2];

  if (pagers.length !== 1 || pager === undefined) {
    throw new Error("Fenix published pagination boundary is missing.");
  }

  const pagerLinks = [...pager.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/giu)];

  const linkPage = (label: string) => {
    const matched = pagerLinks.filter((m) => plainHtmlText(m[2] ?? "", { strict: true }) === label);
    const hrefRaw = htmlAttribute(`<a${matched[0]?.[1] ?? ""}>`, "href");

    if (matched.length !== 1 || hrefRaw === null) {
      throw new Error(`Fenix pagination link "${label}" is missing or ambiguous.`);
    }

    return parsePublishedPageLink(decodeHtmlEntities(hrefRaw, { strict: true }), order, sortCol);
  };

  const lastPage = linkPage(">>");
  const pos = /(?:^|\s)(\d+) of (\d+)(?:\s|$)/u.exec(plainHtmlText(pager, { strict: true }));

  if (
    Number(pos?.[1]) !== page ||
    Number(pos?.[2]) !== lastPage ||
    page > lastPage ||
    linkPage(">") !== page + 1 ||
    records.length < 1 ||
    records.length > 50 ||
    (page < lastPage && records.length !== 50)
  ) {
    throw new Error("Fenix page capacity or terminal boundary changed.");
  }

  return { records, lastPage, contacts };
}

function parseFenixDate(raw: string, nowMs: number): string | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{2})$/u.exec(raw);

  if (m === null) return null;
  const year = 2000 + Number(m[3]);
  const month = Number(m[1]) - 1;
  const day = Number(m[2]);
  const date = new Date(Date.UTC(year, month, day));

  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month &&
    date.getUTCDate() === day &&
    date.getTime() <= nowMs
    ? date.toISOString()
    : null;
}

export const FENIX_SOURCE: Engine.SourceDefinition<FenixRow, FenixState> = {
  source: "fenix",
  yards: { kind: "static", yards: YARDS },
  site: {
    baseUrl: ORIGIN,
    platform: "fenix",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      spacingMs: { value: 1_600, reason: "Fenix U-Pull 1.6s serial request spacing." },
    },
  },
  start: () => ({
    pages: YARD_CODES.map((code) => fenixPageReq(code, "date_placed", "DESC", 1)),
    initialState: {
      byYard: {
        elmira: emptyYardState(),
        binghamton: emptyYardState(),
        "east-syracuse": emptyYardState(),
        moultrie: emptyYardState(),
      },
    },
  }),
  read(page, body, { state }) {
    const parts = page.key.split(":");
    const yard = YARD_CODES.find((c) => c === parts[1]);

    const sortCol = (["date_placed", "model"] as const).find((c) => c === parts[2]) ?? null;
    const order = (["DESC", "ASC"] as const).find((o) => o === parts[3]) ?? null;

    const pageNum = Number(parts[4]);

    if (yard === undefined || sortCol === null || order === null) {
      throw new Error(`Invalid Fenix page key ${page.key}.`);
    }

    const yardState = state.byYard[yard];
    const parsed = parseFenixPage(body.body, yard, order, pageNum, sortCol, body.fetchedAt);

    if (yardState.expectedLastPage !== null && parsed.lastPage !== yardState.expectedLastPage) {
      throw new Error(
        `Fenix ${yard} terminal page changed mid-pass (${yardState.expectedLastPage} -> ${parsed.lastPage}).`,
      );
    }

    const seenSet = new Set(yardState.seenIds);
    const cars: Engine.RawRowObservation<FenixRow>[] = [];
    const newIds: string[] = [];

    for (const row of parsed.records) {
      if (seenSet.has(row.id)) continue;
      seenSet.add(row.id);
      newIds.push(row.id);
      cars.push({ yardCode: yard, identityKey: row.id, row });
    }

    const seenIds = [...yardState.seenIds, ...newIds];
    const passRowTotal = yardState.passRowTotal + parsed.records.length;

    const descTotal =
      sortCol === "date_placed" && order === "DESC" ? passRowTotal : yardState.descTotal;

    const observed: Engine.ReadOutcome<FenixRow, FenixState> = {
      contacts: parsed.contacts,
      cars,
      empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
    };

    const withYardState = (nextYardState: FenixYardState): FenixState => ({
      byYard: { ...state.byYard, [yard]: nextYardState },
    });

    if (pageNum < parsed.lastPage) {
      return {
        ...observed,
        next: [fenixPageReq(yard, sortCol, order, pageNum + 1)],
        nextPlacement: "front",
        state: withYardState({
          expectedLastPage: parsed.lastPage,
          descTotal,
          passRowTotal,
          seenIds,
        }),
      };
    }

    // Completed a full sort pass for this yard.
    if (sortCol === "date_placed" && order === "DESC") {
      return {
        ...observed,
        next: [fenixPageReq(yard, "date_placed", "ASC", 1)],
        nextPlacement: "front",
        state: withYardState({
          expectedLastPage: null,
          descTotal,
          passRowTotal: 0,
          seenIds,
        }),
      };
    }

    if (passRowTotal !== descTotal) {
      throw new Error(
        `Fenix ${yard} ${sortCol} ${order} total (${passRowTotal}) disagreed with date_placed DESC (${descTotal}).`,
      );
    }

    // Native model-sort fallback when date_placed tie boundaries leave any car unseen.
    if (sortCol === "date_placed" && order === "ASC" && seenIds.length < descTotal) {
      return {
        ...observed,
        next: [fenixPageReq(yard, "model", "ASC", 1)],
        nextPlacement: "front",
        state: withYardState({
          expectedLastPage: null,
          descTotal,
          passRowTotal: 0,
          seenIds,
        }),
      };
    }

    if (sortCol === "model" && order === "ASC" && seenIds.length < descTotal) {
      return {
        ...observed,
        next: [fenixPageReq(yard, "model", "DESC", 1)],
        nextPlacement: "front",
        state: withYardState({
          expectedLastPage: null,
          descTotal,
          passRowTotal: 0,
          seenIds,
        }),
      };
    }

    if (seenIds.length !== descTotal) {
      throw new Error(
        `Fenix ${yard} failed to recover full census across tie-breaker sorts (${seenIds.length}/${descTotal}).`,
      );
    }

    // Clear seenIds for the finished yard so cursor state stays compact while
    // remaining independently queued yards proceed in order.
    return {
      ...observed,
      claimedTotal: { scope: "yard", count: descTotal },
      state: withYardState(emptyYardState()),
    };
  },
  toVehicle(row, yard) {
    const vin = Engine.inventoryVin(row.vin, row.year);
    const year = /^\d{4}$/u.test(row.year) ? Number(row.year) : Number.NaN;
    const make = Engine.normalizeCanonicalMake(row.make);
    const model = row.model.trim();

    if (
      vin === null ||
      !Number.isInteger(year) ||
      year < 1886 ||
      year > 2100 ||
      make.length === 0 ||
      /^(?:unknown|other|n\/a)$/iu.test(make) ||
      model.length === 0 ||
      /^(?:unknown|other|n\/a)$/iu.test(model) ||
      /\b(?:hold|sold|crush(?:ed)?|removed|inactive)\b|not available/iu.test(row.row)
    ) {
      return Engine.VehicleResult.rejected(
        "Incomplete or unavailable Fenix donor.",
        vin ?? undefined,
      );
    }

    const trimmedRow = row.row.trim();

    return Engine.VehicleResult.accepted({
      source: "fenix",
      vin,
      year,
      make,
      model,
      color: null,
      stockNumber: /^(?:[1-9]\d{8}|STK\d{6})$/u.test(row.stock) ? row.stock : null,
      imageUrl: fenixPhotoUrl(row.photoUrl, row.id),
      availableDate: parseFenixDate(row.datePlacedInYard, row.fetchedAt),
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? 0,
      lng: yard.lng ?? 0,
      section: null,
      row: /^\d{1,3}$/u.test(trimmedRow) && Number(trimmedRow) > 0 ? trimmedRow : null,
      space: null,
      detailsUrl: `${ORIGIN}/inventory/${row.id}`,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
