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
  type CarriedDonorRow,
} from "../platforms/browser-incremental.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

const ORIGIN = "https://www.vanderhaags.com";
const CATALOG_PATH = "/New-Salvage.php?inventorytype=parts-unit&order=new-salvage&items=500";
const PAGE_SIZE = 500;
const MAX_PAGES = 20;
const REFRESH_CYCLE_DAYS = 30;

const VANDERHAAGS_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["nbsp", " "],
  ["quot", '"'],
  ["apos", "'"],
  ["lt", "<"],
  ["gt", ">"],
]);

const PUBLISHED_MAKES = [
  "Western Star Trucks",
  "International",
  "Freightliner",
  "Peterbilt",
  "Chevrolet",
  "Mitsubishi",
  "Workhorse",
  "Blue Bird",
  "Capacity",
  "Autocar",
  "E-ONE",
  "UD",
  "Kenworth",
  "Sterling",
  "Ottawa",
  "Volvo",
  "Isuzu",
  "Ford",
  "Mack",
  "Hino",
  "GMC",
  "Cat",
] as const;

interface VanderHaagsYardSpec {
  readonly catalogLabel: string;
  readonly store: string;
  readonly yard: Engine.YardDefinition;
}

const makeYard = (input: {
  readonly code: string;
  readonly name: string;
  readonly address: string;
  readonly city: string;
  readonly state: string;
  readonly postalCode: string;
  readonly phone: string;
  readonly lat: number;
  readonly lng: number;
  readonly websiteUrl: string;
  readonly minimum: number;
}): Engine.YardDefinition => ({
  code: input.code,
  name: input.name,
  operator: "Vander Haag's",
  address: input.address,
  city: input.city,
  state: input.state,
  stateName: Engine.Region.fromAbbr(input.state)?.name ?? input.state,
  postalCode: input.postalCode,
  lat: input.lat,
  lng: input.lng,
  websiteUrl: input.websiteUrl,
  phone: input.phone,
  email: null,
  service: Engine.YardService.resolve("vanderhaags", input.code),
  initialMinimumCount: input.minimum,
});

const YARD_SPECS: readonly VanderHaagsYardSpec[] = [
  {
    catalogLabel: "Sioux Falls, SD",
    store: "Sioux Falls",
    yard: makeYard({
      code: "sioux-falls",
      name: "Vander Haag's Sioux Falls",
      address: "1423 E 54th St N",
      city: "Sioux Falls",
      state: "SD",
      postalCode: "57104",
      phone: "888-386-5030",
      lat: 43.594099,
      lng: -96.70945,
      websiteUrl: `${ORIGIN}/locationtemplate.php?store=Sioux%20Falls`,
      minimum: 95,
    }),
  },
  {
    catalogLabel: "Spencer, IA",
    store: "Spencer",
    yard: makeYard({
      code: "spencer",
      name: "Vander Haag's Spencer",
      address: "3809 4th Ave W",
      city: "Spencer",
      state: "IA",
      postalCode: "51301",
      phone: "877-242-5030",
      lat: 43.178044,
      lng: -95.155024,
      websiteUrl: `${ORIGIN}/locationtemplate.php?store=Spencer`,
      minimum: 46,
    }),
  },
  {
    catalogLabel: "Des Moines, IA",
    store: "Des Moines",
    yard: makeYard({
      code: "des-moines",
      name: "Vander Haag's Des Moines",
      address: "4444 Delaware Ave",
      city: "Des Moines",
      state: "IA",
      postalCode: "50313",
      phone: "866-675-5164",
      lat: 41.640436,
      lng: -93.584249,
      websiteUrl: `${ORIGIN}/locationtemplate.php?store=Des%20Moines`,
      minimum: 77,
    }),
  },
  {
    catalogLabel: "Council Bluffs, IA",
    store: "Council Bluffs",
    yard: makeYard({
      code: "council-bluffs",
      name: "Vander Haag's Council Bluffs",
      address: "50200 189th St",
      city: "Council Bluffs",
      state: "IA",
      postalCode: "51503",
      phone: "866-673-5030",
      lat: 41.158006,
      lng: -95.826804,
      websiteUrl: `${ORIGIN}/locationtemplate.php?store=Council%20Bluffs`,
      minimum: 113,
    }),
  },
  {
    catalogLabel: "Kansas City, MO",
    store: "Kansas City",
    yard: makeYard({
      code: "kansas-city",
      name: "Vander Haag's Kansas City",
      address: "7501 E US Hwy 40",
      city: "Kansas City",
      state: "MO",
      postalCode: "64129",
      phone: "866-677-5164",
      lat: 39.065417,
      lng: -94.498172,
      websiteUrl: `${ORIGIN}/locationtemplate.php?store=Kansas%20City`,
      minimum: 94,
    }),
  },
  {
    catalogLabel: "Winamac, IN",
    store: "Winamac",
    yard: makeYard({
      code: "winamac",
      name: "Vander Haag's Winamac",
      address: "495 E 150 S",
      city: "Winamac",
      state: "IN",
      postalCode: "46996",
      phone: "866-465-5030",
      lat: 41.033283,
      lng: -86.596167,
      websiteUrl: `${ORIGIN}/locationtemplate.php?store=Winamac`,
      minimum: 178,
    }),
  },
  {
    catalogLabel: "London, OH",
    store: "Columbus",
    yard: makeYard({
      code: "london",
      name: "Vander Haag's Columbus",
      address: "1499 Highway 42 NE",
      city: "London",
      state: "OH",
      postalCode: "43140",
      phone: "833-619-0820",
      lat: 39.960151,
      lng: -83.3667,
      websiteUrl: `${ORIGIN}/locationtemplate.php?store=Columbus`,
      minimum: 100,
    }),
  },
];

const YARD_BY_LABEL = new Map(YARD_SPECS.map((s) => [s.catalogLabel, s] as const));
const YARD_BY_CODE = new Map(YARD_SPECS.map((s) => [s.yard.code, s] as const));

interface VanderHaagsDonorCard {
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly stock: string;
  readonly yardLabel: string;
  readonly yardCode: string;
  readonly image: string | null;
}

interface VanderHaagsParsedDetail {
  readonly kind: "detail";
  readonly donor: VanderHaagsDonorCard;
  readonly availability: "available" | "unavailable";
  readonly fields: Readonly<Record<string, string>>;
}

export type VanderHaagsRow = CarriedDonorRow | VanderHaagsParsedDetail;

type PendingTuple = readonly [
  id: string,
  title: string,
  stock: string,
  yardCode: string,
  image: string | null,
];

type VanderHaagsState = {
  readonly total: number | null;
  readonly seenIds: readonly string[];
  readonly seenYardStocks: readonly string[];
  readonly pending: Readonly<Record<string, PendingTuple>>;
};

const vhText = (raw: string) => decodeHtmlText(raw, { entityMap: VANDERHAAGS_ENTITIES });

const vhAttr = (tag: string, key: string): string | null => {
  const val = htmlAttribute(tag, key);

  return val === null ? null : vhText(val);
};

function textByClass(html: string, tagName: string, className: string): string {
  const nodes = balancedElements(html, tagName, (t) => hasHtmlClass(t, className));

  if (nodes.length !== 1) throw new Error(`Expected one Vander Haags .${className}.`);

  return vhText(nodes[0]?.body ?? "");
}

function catalogReq(page: number, recordCount?: number): Engine.PageRequest {
  const url =
    page === 1
      ? `${ORIGIN}${CATALOG_PATH}`
      : `${ORIGIN}${CATALOG_PATH}&page=${page}&recordcount=${recordCount ?? 0}&paged=true`;

  return {
    key: `vanderhaags:catalog:${page}`,
    kind: "directory",
    url,
    expectedMime: "text/html",
    followRedirects: false,
    allowedStatuses: page === 1 ? [200, 202] : undefined,
    deferrableStatuses: [...TRANSIENT_ORIGIN_STATUSES],
  };
}

function detailReq(donor: VanderHaagsDonorCard): Engine.PageRequest {
  return {
    key: `vanderhaags:detail:${donor.id}`,
    kind: "detail",
    url: `${ORIGIN}${donor.path}`,
    expectedMime: "text/html",
    followRedirects: false,
    deferrableStatuses: [...TRANSIENT_ORIGIN_STATUSES],
    yardCode: donor.yardCode,
  };
}

function parseCatalogPage(html: string, expectedPage: number) {
  requireCompleteHtml(html, "Vander Haags", true);

  if (!/<input\b[^>]*id=["']selectedinventorytype["'][^>]*value=["']parts-unit["']/iu.test(html)) {
    throw new Error("Vander Haags response is not the truck donor catalog.");
  }

  const footer = balancedElements(html, "span", (t) => vhAttr(t, "id") === "paginationfooter");

  if (footer.length !== 1) throw new Error("Missing Vander Haags pagination census.");

  const counts = new Set<number>();
  const pages: number[] = [];

  for (const a of balancedElements(footer[0]?.body ?? "", "a")) {
    const href = vhAttr(a.tag, "href");

    if (href === "#") continue;
    const url = href !== null ? URL.parse(href, ORIGIN) : null;

    if (
      url === null ||
      url.origin !== ORIGIN ||
      url.pathname !== "/New-Salvage.php" ||
      url.searchParams.get("inventorytype") !== "parts-unit" ||
      url.searchParams.get("order") !== "new-salvage" ||
      url.searchParams.get("items") !== "500"
    ) {
      throw new Error("Vander Haags pagination changed catalog scope.");
    }

    const count = Number(url.searchParams.get("recordcount"));
    const page = Number(url.searchParams.get("page"));

    if (
      !Number.isSafeInteger(count) ||
      count < 1 ||
      count > MAX_PAGES * PAGE_SIZE ||
      !Number.isSafeInteger(page) ||
      page < 1 ||
      vhText(a.body) !== String(page)
    ) {
      throw new Error("Invalid Vander Haags pagination counts.");
    }

    counts.add(count);
    pages.push(page);
  }

  const total = [...counts][0];
  const current = balancedElements(footer[0]?.body ?? "", "li", (t) => hasHtmlClass(t, "current"));

  if (
    counts.size !== 1 ||
    total === undefined ||
    current.length !== 1 ||
    vhText(current[0]?.body ?? "") !== String(expectedPage) ||
    Math.max(...pages) !== Math.ceil(total / PAGE_SIZE)
  ) {
    throw new Error("Vander Haags pagination is inconsistent or repeated.");
  }

  const regions = balancedElements(html, "span", (t) => vhAttr(t, "id") === "results");

  if (regions.length !== 1) throw new Error("Missing or repeated Vander Haags donor region.");

  const donors = balancedElements(regions[0]?.body ?? "", "div", (t) =>
    hasHtmlClass(t, "item-card"),
  ).map((card): VanderHaagsDonorCard => {
    const id = vhAttr(card.tag, "data-inventoryid");
    const path = vhAttr(card.tag, "data-url");
    const title = textByClass(card.body, "h3", "item-title");
    const item = textByClass(card.body, "span", "item");
    const yardLabel = textByClass(card.body, "span", "store");
    const spec = YARD_BY_LABEL.get(yardLabel);

    if (
      id === null ||
      !/^[1-9]\d{0,9}$/u.test(id) ||
      path !== `/detailview.php?part=${id}` ||
      !/^\d{4} .+ Parts Unit: Truck (?:Dsl Sa|Dsl Ta|Gas)$/iu.test(title) ||
      !/^Item:\S+$/u.test(item) ||
      !/^.+, [A-Z]{2}$/u.test(yardLabel) ||
      spec === undefined
    ) {
      throw new Error(`Malformed or unknown-yard Vander Haags donor card (${yardLabel}).`);
    }

    const imageTag = card.body.match(/<img\b[^>]*>/iu)?.[0];
    const imageUrl = imageTag !== undefined ? URL.parse(vhAttr(imageTag, "src") ?? "") : null;

    const image =
      imageUrl?.origin === "https://pix.vanderhaags.com" &&
      imageUrl.username.length === 0 &&
      imageUrl.password.length === 0
        ? imageUrl.href
        : null;

    return {
      id,
      path,
      title,
      stock: item.slice(5),
      yardLabel,
      yardCode: spec.yard.code,
      image,
    };
  });

  const expectedCount = Math.min(PAGE_SIZE, total - (expectedPage - 1) * PAGE_SIZE);

  if (donors.length !== expectedCount || new Set(donors.map((d) => d.id)).size !== donors.length) {
    throw new Error("Vander Haags donor page is incomplete or duplicated.");
  }

  return { total, totalPages: Math.ceil(total / PAGE_SIZE), donors };
}

function parseDetailPage(html: string, donor: VanderHaagsDonorCard): VanderHaagsParsedDetail {
  requireCompleteHtml(html, "Vander Haags detail", true);

  const heading = balancedElements(html, "h1", (t) => vhAttr(t, "id") === "topofpage");
  const inventoryIds = [...html.matchAll(/\bvar inventoryid\s*=\s*['"](\d+)['"]/gu)];

  if (
    heading.length !== 1 ||
    !/^\d{4} .+ Parts Unit: Truck (?:Dsl Sa|Dsl Ta|Gas)$/iu.test(vhText(heading[0]?.body ?? "")) ||
    inventoryIds.length !== 1 ||
    inventoryIds[0]?.[1] !== donor.id
  ) {
    throw new Error("Vander Haags detail does not match the requested donor.");
  }

  const spec = YARD_BY_CODE.get(donor.yardCode);

  const locations = balancedElements(html, "a", (t) =>
    (vhAttr(t, "href") ?? "").startsWith("/locationtemplate.php?store="),
  );

  if (
    spec === undefined ||
    !locations.some(
      (a) =>
        vhAttr(a.tag, "href") === `/locationtemplate.php?store=${spec.store}` &&
        vhText(a.body) === spec.catalogLabel,
    )
  ) {
    throw new Error("Vander Haags donor location is unproven.");
  }

  const quantities = balancedElements(html, "table", (t) => vhAttr(t, "id") === "storequantity");

  if (quantities.length !== 1) throw new Error("Missing or repeated Vander Haags quantity table.");

  const quantity = vhText(quantities[0]?.body ?? "");

  const availability =
    quantity === `Location Quantity ${spec.catalogLabel} 1` ? "available" : "unavailable";

  if (
    availability === "unavailable" &&
    quantity !== "Location Quantity" &&
    quantity !== `Location Quantity ${spec.catalogLabel} 0`
  ) {
    throw new Error("Vander Haags donor quantity or yard attribution changed.");
  }

  const tables = balancedElements(html, "table", (t) => vhAttr(t, "id") === "specifications-table");

  if (tables.length !== 1) throw new Error("Missing Vander Haags specifications table.");

  const fields: Record<string, string> = {};

  for (const row of (tables[0]?.body ?? "").split(/<tr\b[^>]*>/iu).slice(1)) {
    const cells = balancedElements(row, "td").map((c) => vhText(c.body));
    const [key, value] = cells;

    if (
      cells.length !== 2 ||
      key === undefined ||
      key.length === 0 ||
      value === undefined ||
      key in fields
    ) {
      throw new Error("Ambiguous Vander Haags specification row.");
    }

    fields[key] = value;
  }

  if (fields["Item #:"] !== donor.stock) {
    throw new Error("Vander Haags detail stock disagrees with catalog.");
  }

  return { kind: "detail", donor, availability, fields };
}

function catalogMatchesPrior(donor: VanderHaagsDonorCard, prior: Engine.CensusVehicle): boolean {
  if (prior.locationCode !== donor.yardCode || prior.stockNumber !== donor.stock) return false;

  const year = Number(donor.title.slice(0, 4));

  if (prior.year !== year) return false;

  const desc = (donor.title.split(" Parts Unit:")[0] ?? "").slice(5).trim();

  const makeLabel = PUBLISHED_MAKES.find((m) =>
    desc.toLowerCase().startsWith(`${m.toLowerCase()} `),
  );

  if (makeLabel === undefined) return false;

  const cardMake = Engine.normalizeCanonicalMake(
    makeLabel === "Western Star Trucks" ? "Western Star" : makeLabel,
  ).toLowerCase();

  const cardModel = desc.slice(makeLabel.length + 1).trim();
  const makes = [prior.make];

  if (prior.sourceMake !== null && prior.sourceMake !== undefined && prior.sourceMake.length > 0) {
    makes.push(prior.sourceMake);
  }

  const makeOk = makes.some((raw) => Engine.normalizeCanonicalMake(raw).toLowerCase() === cardMake);

  return makeOk && catalogModelMatches(cardModel, priorRawModel(prior));
}

export const VANDERHAAGS_SOURCE: Engine.SourceDefinition<VanderHaagsRow, VanderHaagsState> = {
  source: "vanderhaags",
  yards: { kind: "static", yards: YARD_SPECS.map((s) => s.yard) },
  // AWS WAF answers HTTP 403 to Linux Chrome UAs; the browser adapter must use
  // a non-Linux Windows/Mac Chrome UA (matching engine DEFAULT_UA) and open
  // /New-Salvage.php via sessionBootstrap before chunk 2+ detail fetches.
  site: {
    baseUrl: ORIGIN,
    platform: "vanderhaags",
    transport: "browser",
    sessionBootstrap: { url: `${ORIGIN}${CATALOG_PATH}`, acceptStatuses: [200, 202] },
    limits: {
      requestTimeoutMs: {
        value: 45_000,
        reason:
          "Vander Haags AWS WAF initial DOM wait takes up to 45s; in-page fetches fit within 30s.",
      },
      maxBodyBytes: {
        value: 5_000_000,
        reason: "Vander Haags 500-donor catalog pages require up to 5 MB.",
      },
      spacingMs: {
        value: 1_600,
        reason: "Vander Haags enforces a 1.6s spacing gap between in-page fetches.",
      },
      maxPagesPerChunk: {
        value: 12,
        reason: "Vander Haags bounds chunks to 12 detail fetches per browser session.",
      },
    },
  },
  start: () => ({
    pages: [catalogReq(1)],
    initialState: { total: null, seenIds: [], seenYardStocks: [], pending: {} },
  }),
  read(page, body, { state, priorRun }) {
    if (page.kind === "directory") {
      const pageNumMatch = /^vanderhaags:catalog:(\d+)$/u.exec(page.key);
      const expectedPage = pageNumMatch !== null ? Number(pageNumMatch[1]) : 0;

      if (!Number.isSafeInteger(expectedPage) || expectedPage < 1) {
        throw new Error(`Invalid Vander Haags catalog key "${page.key}".`);
      }

      const parsed = parseCatalogPage(body.body, expectedPage);

      if (state.total !== null && parsed.total !== state.total) {
        throw new Error(
          `Vander Haags catalog count changed during enumeration: expected ${state.total}, got ${parsed.total}.`,
        );
      }

      const seenIdSet = new Set(state.seenIds);
      const seenStockSet = new Set(state.seenYardStocks);
      const nextIds = [...state.seenIds];
      const nextStocks = [...state.seenYardStocks];

      const priorByYard = new Map(
        YARD_SPECS.map((s) => [s.yard.code, indexPriorDonorsByUrl(priorRun, s.yard.code)] as const),
      );

      const cars: Engine.RawRowObservation<VanderHaagsRow>[] = [];
      const next: Engine.PageRequest[] = [];
      const pending = { ...state.pending };

      if (expectedPage === 1) {
        for (let p = 2; p <= parsed.totalPages; p += 1) {
          next.push(catalogReq(p, parsed.total));
        }
      }

      for (const donor of parsed.donors) {
        const yardStockKey = `${donor.yardCode}::${donor.stock}`;

        if (seenIdSet.has(donor.id) || seenStockSet.has(yardStockKey)) {
          throw new Error(
            `Vander Haags catalog repeated donor ID "${donor.id}" or stock "${donor.stock}" in ${donor.yardCode}.`,
          );
        }

        seenIdSet.add(donor.id);
        seenStockSet.add(yardStockKey);
        nextIds.push(donor.id);
        nextStocks.push(yardStockKey);

        const priorMap = priorByYard.get(donor.yardCode);
        const detailsUrl = `${ORIGIN}${donor.path}`;

        const carried =
          priorMap !== undefined
            ? matchCarriedDonor({
                priorByUrl: priorMap,
                detailsUrl,
                fetchedAtMs: body.fetchedAt,
                refreshCycleDays: REFRESH_CYCLE_DAYS,
                matchesCatalog: (prior) => catalogMatchesPrior(donor, prior),
                withCatalogFields: (prior) => ({ ...prior, imageUrl: donor.image }),
              })
            : null;

        if (carried !== null) {
          cars.push(carriedDonorObservation(donor.yardCode, carried));
        } else {
          pending[donor.id] = [donor.id, donor.title, donor.stock, donor.yardCode, donor.image];
          next.push(detailReq(donor));
        }
      }

      const doneCatalog = expectedPage === parsed.totalPages;

      return {
        cars,
        next,
        state: {
          total: parsed.total,
          seenIds: doneCatalog ? [] : nextIds,
          seenYardStocks: doneCatalog ? [] : nextStocks,
          pending,
        },
      };
    }

    const idMatch = /^vanderhaags:detail:(\d+)$/u.exec(page.key);
    const id = idMatch?.[1] ?? "";
    const tuple = state.pending[id];
    const spec = tuple !== undefined ? YARD_BY_CODE.get(tuple[3]) : undefined;

    if (tuple === undefined || spec === undefined) {
      throw new Error(`Vander Haags detail page "${page.url}" has no pending catalog metadata.`);
    }

    const donor: VanderHaagsDonorCard = {
      id: tuple[0],
      path: `/detailview.php?part=${tuple[0]}`,
      title: tuple[1],
      stock: tuple[2],
      yardLabel: spec.catalogLabel,
      yardCode: tuple[3],
      image: tuple[4],
    };

    const detail = parseDetailPage(body.body, donor);

    return {
      cars: [{ yardCode: donor.yardCode, identityKey: `${ORIGIN}${donor.path}`, row: detail }],
      state: { ...state, pending: omitPendingEntry(state.pending, id) },
    };
  },
  toVehicle(row, yard) {
    if (row.kind === "carried") {
      return Engine.VehicleResult.accepted({
        ...row.vehicle,
        source: "vanderhaags",
        locationCode: yard.code,
        locationName: yard.name,
        locationCity: yard.city,
        state: yard.stateName,
        stateAbbr: yard.state,
        lat: yard.lat ?? 0,
        lng: yard.lng ?? 0,
      });
    }

    const yearText = row.donor.title.slice(0, 4);
    const year = Number(yearText);
    const rawVin = row.fields["VIN:"] ?? "";
    const vin = Engine.inventoryVinWithCheckDigit(rawVin, yearText);
    const vehicleInfo = row.fields["Vehicle Info:"] ?? "";
    const description = vehicleInfo.slice(5);
    const makeLabel = PUBLISHED_MAKES.find((m) => description.startsWith(`${m} `));
    const model = makeLabel !== undefined ? description.slice(makeLabel.length + 1).trim() : "";

    const make = Engine.normalizeCanonicalMake(
      makeLabel === "Western Star Trucks" ? "Western Star" : (makeLabel ?? ""),
    );

    const expectedPrefix = (row.donor.title.split(" Parts Unit:")[0] ?? "").toUpperCase();

    if (row.availability !== "available") {
      return Engine.VehicleResult.rejected("Vander Haags donor unavailable (quantity 0).");
    }

    if (
      vin === null ||
      vehicleInfo.toUpperCase() !== expectedPrefix ||
      makeLabel === undefined ||
      make.length === 0 ||
      model.length === 0 ||
      /^(?:unknown|other|n\/?a)$/iu.test(model) ||
      year < 1886 ||
      year > 2100
    ) {
      return Engine.VehicleResult.rejected(
        "Invalid Vander Haags donor VIN or description.",
        Engine.inventoryVin(rawVin, yearText) ?? undefined,
        {
          stockNumber: row.donor.stock,
          partialVin: rawVin || null,
          year: Number.isInteger(year) ? year : null,
          make: makeLabel !== undefined ? make : null,
          model: model || null,
        },
      );
    }

    return Engine.VehicleResult.accepted({
      source: "vanderhaags",
      vin,
      year,
      make,
      model,
      sourceMake: make,
      sourceModel: model,
      color: Engine.normalizeCanonicalColor(row.fields["Color:"] ?? ""),
      stockNumber: row.donor.stock,
      imageUrl: row.donor.image,
      availableDate: null,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? 0,
      lng: yard.lng ?? 0,
      section: null,
      row: null,
      space: null,
      detailsUrl: `${ORIGIN}${row.donor.path}`,
      partsUrl: null,
      pricesUrl: null,
      engine: row.fields["Engine:"] || null,
      trim: null,
      transmission: row.fields["Transmission:"] || null,
    });
  },
};
