import * as Engine from "../engine/public.ts";
import {
  assertCompleteHtmlDocument,
  extractBalancedElements,
  extractSingleBalancedElement,
  htmlAttribute,
  plainHtmlText,
} from "../platforms/html-scrape.ts";

const ORIGIN = "https://www.truckcountry.us";
const HOME_URL = `${ORIGIN}/`;
const BROWSE_URL = `${ORIGIN}/browse`;
const CODE = "willimantic";

const YARD: Engine.YardDefinition = {
  code: CODE,
  name: "Truck Country",
  operator: "Truck Country",
  address: "1535 W Main St",
  city: "Willimantic",
  state: "CT",
  stateName: "Connecticut",
  postalCode: "06226",
  lat: 41.7189312,
  lng: -72.2349279,
  websiteUrl: HOME_URL,
  phone: "860-423-6004",
  email: null,
  service: Engine.YardService.resolve("coutu", CODE),
  initialMinimumCount: 418,
};

export interface CoutuRow {
  readonly rawVin: string;
  readonly chipYear: string;
  readonly headerYear: string;
  readonly headerMake: string;
  readonly headerModel: string;
  readonly breadcrumbMake: string;
  readonly breadcrumbModel: string;
  readonly stock: string;
  readonly destination: string;
  readonly imageUrl: string | null;
}

type CoutuVinClaim =
  | {
      readonly status: "ok";
      readonly year: string;
      readonly make: string;
      readonly model: string;
      readonly destination: string;
      readonly stock: string | null;
      readonly imageUrl: string | null;
    }
  | {
      readonly status: "conflict";
      readonly stock: string | null;
    };

type CoutuState = {
  readonly makeLabels: readonly string[];
  readonly makeByPath: Readonly<Record<string, string>>;
  readonly pendingMakePaths: readonly string[];
  readonly modelByPath: Readonly<Record<string, { readonly make: string; readonly model: string }>>;
  readonly pendingModelPaths: readonly string[];
  readonly vinClaims: Readonly<Record<string, CoutuVinClaim>>;
  readonly destToVin: Readonly<Record<string, string>>;
};

function browsePath(raw: string, depth: 1 | 2): string | null {
  const url = URL.parse(raw, ORIGIN);

  if (
    url === null ||
    url.origin !== ORIGIN ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/browse\/[a-z0-9-]+(?:\/[a-z0-9-]+)?$/u.test(url.pathname) ||
    url.pathname.split("/").length !== depth + 2 ||
    url.pathname.startsWith("/browse/vehicle/")
  ) {
    return null;
  }

  return url.pathname;
}

function donorUrl(raw: string): string | null {
  const url = URL.parse(raw, ORIGIN);

  return url !== null &&
    url.origin === ORIGIN &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    /^\/browse\/vehicle\/[A-Z0-9-]+$/iu.test(url.pathname)
    ? url.href
    : null;
}

function s3ImageUrl(raw: string | null): string | null {
  const url = raw === null || raw.length > 1500 ? null : URL.parse(raw);

  return url !== null &&
    url.href.length <= 1500 &&
    url.origin === "https://truckcountry.s3.amazonaws.com" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    /^\/vehicle\/[\w-]+\.(?:jpe?g|png|webp)$/iu.test(url.pathname)
    ? url.href
    : null;
}

function regionById(html: string, tagName: string, id?: string): string {
  return extractSingleBalancedElement(
    html,
    tagName,
    id ?? tagName,
    (tag) => id === undefined || htmlAttribute(tag, "id") === id,
  ).innerHtml;
}

function verifyDocument(raw: string): string {
  const html = assertCompleteHtmlDocument(raw, "Coutu");
  const footer = plainHtmlText(regionById(html, "footer"));

  const hasPhone = [...html.matchAll(/<a\b[^>]*>/giu)].some(
    ([tag]) => htmlAttribute(tag, "href")?.replace(/[^\d]/gu, "") === "8604236004",
  );

  if (
    !footer.includes("Truck Country") ||
    !footer.includes("1535 W Main St") ||
    !footer.includes("Willimantic, CT 06226") ||
    !hasPhone
  ) {
    throw new Error("Coutu native yard identity, address, or phone changed.");
  }

  return html;
}

function verifyNoPagination(main: string): void {
  for (const m of main.matchAll(/(<(?:a|button)\b[^>]*>)([\s\S]*?)<\/(?:a|button)>/giu)) {
    const tag = m[1] ?? "";
    const label = plainHtmlText(m[2] ?? "");
    const href = htmlAttribute(tag, "href") ?? "";
    const rel = (htmlAttribute(tag, "rel") ?? "").split(/\s+/u);
    const aria = plainHtmlText(htmlAttribute(tag, "aria-label") ?? "");

    if (
      /paginat|page-link|load.?more/iu.test(htmlAttribute(tag, "class") ?? "") ||
      rel.some((t) => /^(?:next|prev)$/iu.test(t)) ||
      /^(?:go to )?(?:next|prev(?:ious)?)(?: page)?$/iu.test(aria) ||
      /^(?:next(?: page)?|previous(?: page)?|load more|show more|\d+)$/iu.test(label) ||
      /[?&](?:page|offset|cursor)=/iu.test(href)
    ) {
      throw new Error("Coutu native continuation changed.");
    }
  }

  for (const tag of main.matchAll(/<(?:nav|ul|ol)\b[^>]*>/giu)) {
    if (
      /paginat/iu.test(
        `${htmlAttribute(tag[0], "class") ?? ""} ${htmlAttribute(tag[0], "aria-label") ?? ""}`,
      )
    ) {
      throw new Error("Coutu numeric pagination changed.");
    }
  }
}

function parseBreadcrumbs(main: string) {
  const nav = regionById(main, "nav");

  return extractBalancedElements(nav, "a").map((a) => ({
    path: htmlAttribute(a.tag, "href") ?? "",
    label: plainHtmlText(a.innerHtml),
  }));
}

function parseDirectory(
  raw: string,
  kind: "makes" | "models",
  parent?: { readonly path: string; readonly label: string },
) {
  const main = regionById(verifyDocument(raw), "main");
  verifyNoPagination(main);
  const heading = plainHtmlText(regionById(main, "h1"));
  const crumbs = parseBreadcrumbs(main);

  if (
    heading !==
      (kind === "makes" ? "Select Your Vehicle Make" : `Select Model for ${parent?.label ?? ""}`) ||
    (kind === "models" && crumbs.at(-1)?.path !== parent?.path)
  ) {
    throw new Error("Coutu directory heading or native make binding changed.");
  }

  const region = regionById(main, "div", "view-categories");

  const controls = extractBalancedElements(region, "a").map((anchor) => {
    const path = browsePath(
      plainHtmlText(htmlAttribute(anchor.tag, "href") ?? ""),
      kind === "makes" ? 1 : 2,
    );

    if (path === null || (parent !== undefined && !path.startsWith(`${parent.path}/`))) {
      throw new Error("Coutu published directory destination or parent changed.");
    }

    const label = plainHtmlText(regionById(anchor.innerHtml, "h3"));

    if (label.length === 0) throw new Error("Coutu directory control has empty label.");

    return { path, label };
  });

  if (
    controls.length === 0 ||
    controls.length > (kind === "makes" ? 64 : 128) ||
    new Set(controls.map((c) => c.path)).size !== controls.length
  ) {
    throw new Error("Coutu directory is empty, oversized, or repeats a destination.");
  }

  return controls;
}

function parseModelPage(
  raw: string,
  makePath: string,
  makeLabel: string,
  modelPath: string,
  modelLabel: string,
  nativeMakes: readonly string[],
): readonly CoutuRow[] {
  const main = regionById(verifyDocument(raw), "main");
  verifyNoPagination(main);
  const crumbs = parseBreadcrumbs(main);

  if (
    !modelPath.startsWith(`${makePath}/`) ||
    crumbs.length !== 4 ||
    crumbs[2]?.path !== makePath ||
    crumbs[2]?.label !== makeLabel ||
    crumbs[3]?.path !== modelPath ||
    crumbs[3]?.label !== modelLabel ||
    plainHtmlText(regionById(main, "h1")) !== `Browse ${makeLabel} ${modelLabel}`
  ) {
    throw new Error("Coutu returned model belongs to another published native control.");
  }

  const countText = plainHtmlText(regionById(main, "button", "tab-vehicles"));
  const countStr = /^Browse by Vehicles \((\d+)\)$/u.exec(countText)?.[1];

  if (countStr === undefined) {
    throw new Error("Coutu native vehicle-tab denominator is missing.");
  }

  const region = regionById(main, "div", "view-vehicles");
  const grid = regionById(region, "div");
  const cards = extractBalancedElements(grid, "div");

  if (cards.length !== Number(countStr) || cards.length > 1000) {
    throw new Error("Coutu vehicle-tab count does not match rendered donor cards.");
  }

  const sortedMakes = [...nativeMakes].sort((a, b) => b.length - a.length);

  return cards.map((card): CoutuRow => {
    const spans = extractBalancedElements(card.innerHtml, "span").map((s) =>
      plainHtmlText(s.innerHtml),
    );

    const headers = extractBalancedElements(card.innerHtml, "h3");

    const chipSpans = extractBalancedElements(card.innerHtml.split(/<h3\b/iu)[0] ?? "", "span").map(
      (s) => plainHtmlText(s.innerHtml),
    );

    const chipYear = chipSpans.at(-1) ?? "";

    const stocks = chipSpans
      .slice(0, -1)
      .filter((t) => /^Stock #/iu.test(t))
      .map((t) => t.replace(/^Stock #/iu, ""));

    const vinIndices = spans.flatMap((t, idx) => (t === "VIN" ? [idx] : []));
    const vinIdx = vinIndices[0];

    if (headers.length !== 1 || vinIndices.length !== 1 || vinIdx === undefined) {
      throw new Error("Coutu donor labelled identity region changed.");
    }

    const hdrMatch = /^(\d{4}) (.+)$/u.exec(plainHtmlText(headers[0]?.innerHtml ?? ""));
    const title = hdrMatch?.[2] ?? "";
    const headerMake = sortedMakes.find((m) => title.startsWith(`${m} `)) ?? "";

    const seePartsLinks = extractBalancedElements(card.innerHtml, "a").filter(
      (a) => plainHtmlText(a.innerHtml) === "See Parts",
    );

    if (seePartsLinks.length !== 1) {
      throw new Error("Coutu donor lacks one literal See Parts destination.");
    }

    const href = plainHtmlText(htmlAttribute(seePartsLinks[0]?.tag ?? "", "href") ?? "");
    const imgTag = [...card.innerHtml.matchAll(/<img\b[^>]*>/giu)][0]?.[0];

    return {
      rawVin: spans[vinIdx + 1] ?? "",
      chipYear,
      headerYear: hdrMatch?.[1] ?? "",
      headerMake,
      headerModel: headerMake.length > 0 ? title.slice(headerMake.length).trim() : "",
      breadcrumbMake: makeLabel,
      breadcrumbModel: modelLabel,
      stock: stocks.length === 1 && (stocks[0]?.length ?? 0) <= 100 ? (stocks[0] ?? "") : "",
      destination: donorUrl(href) ?? href,
      imageUrl: s3ImageUrl(
        imgTag !== undefined ? plainHtmlText(htmlAttribute(imgTag, "src") ?? "") : null,
      ),
    };
  });
}

const isUnusable = (raw: string) =>
  !/[A-Z0-9]/iu.test(raw) || /^(?:other|unknown|n\/?a|none|null|undefined|[-?]+)$/iu.test(raw);

const validStockNumber = (raw: string): string | null =>
  /^[A-Z0-9][A-Z0-9-]{0,39}$/iu.test(raw) && !isUnusable(raw) ? raw : null;

const MULTI_OPT = "\u0000MULTI";

function mergeOptionalValue(prev: string | null, next: string | null): string | null {
  if (next === null) return prev;

  if (prev === null) return next;

  return prev === next ? prev : MULTI_OPT;
}

function resolveOptionalValue(value: string | null): string | null {
  return value === null || value === MULTI_OPT ? null : value;
}

function isValidCoutuRow(row: CoutuRow): boolean {
  const year = Number(row.chipYear);

  return (
    Engine.inventoryVin(row.rawVin, row.chipYear) !== null &&
    /^\d{4}$/u.test(row.chipYear) &&
    year >= 1886 &&
    year <= 2100 &&
    row.chipYear === row.headerYear &&
    row.headerMake === row.breadcrumbMake &&
    row.headerModel === row.breadcrumbModel &&
    !isUnusable(row.headerMake) &&
    !isUnusable(row.headerModel) &&
    donorUrl(row.destination) !== null
  );
}

export const COUTU_SOURCE: Engine.SourceDefinition<CoutuRow, CoutuState> = {
  source: "coutu",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "coutu",
    transport: "http",
    userAgentProfile: "mozilla-minimal",
    limits: {
      spacingMs: { value: 1_600, reason: "Coutu / Truck Country 1.6s serial spacing." },
      maxBodyBytes: { value: 2 * 1024 * 1024, reason: "Coutu 2 MiB HTML bound." },
    },
  },
  start: () => ({
    pages: [
      {
        key: "coutu:home",
        kind: "owner-guard",
        url: HOME_URL,
        expectedMime: "text/html",
        followRedirects: false,
        yardCode: CODE,
      },
    ],
    initialState: {
      makeLabels: [],
      makeByPath: {},
      pendingMakePaths: [],
      modelByPath: {},
      pendingModelPaths: [],
      vinClaims: {},
      destToVin: {},
    },
  }),
  read(page, body, { state }) {
    if (page.key === "coutu:home") {
      const main = regionById(verifyDocument(body.body), "main");
      const about = plainHtmlText(regionById(main, "section", "about"));

      if (
        !about.includes("About Our Work Truck Parts Yard") ||
        !about.includes("our Willimantic, Connecticut warehouse")
      ) {
        return {
          yardGuardFailure: {
            yardCode: CODE,
            reason: "owner-or-config-changed",
            detail: "Coutu native own-yard donor source contract changed.",
          },
        };
      }

      return {
        next: [
          {
            key: "coutu:makes",
            kind: "directory",
            url: BROWSE_URL,
            expectedMime: "text/html",
            followRedirects: false,
            yardCode: CODE,
          },
        ],
      };
    }

    if (page.key === "coutu:makes") {
      const makes = parseDirectory(body.body, "makes");
      const makeByPath: Record<string, string> = {};

      for (const m of makes) makeByPath[m.path] = m.label;

      return {
        next: makes.map((m) => ({
          key: `coutu:make:${m.path}`,
          kind: "directory",
          url: `${ORIGIN}${m.path}`,
          expectedMime: "text/html",
          followRedirects: false,
          yardCode: CODE,
        })),
        state: {
          makeLabels: makes.map((m) => m.label),
          makeByPath,
          pendingMakePaths: makes.map((m) => m.path),
          modelByPath: {},
          pendingModelPaths: [],
          vinClaims: {},
          destToVin: {},
        },
      };
    }

    if (page.key.startsWith("coutu:make:")) {
      const path = page.key.slice("coutu:make:".length);
      const label = state.makeByPath[path];

      if (label === undefined) throw new Error(`Missing Coutu make label for ${path}.`);
      const models = parseDirectory(body.body, "models", { path, label });
      const modelByPath = { ...state.modelByPath };
      const allModelPaths = [...state.pendingModelPaths];

      for (const md of models) {
        modelByPath[md.path] = { make: label, model: md.label };

        if (!allModelPaths.includes(md.path)) allModelPaths.push(md.path);
      }

      const pendingMakePaths = state.pendingMakePaths.filter((p) => p !== path);

      if (pendingMakePaths.length === 0) {
        return {
          next: allModelPaths.map((mdPath) => ({
            key: `coutu:model:${mdPath}`,
            kind: "listing",
            url: `${ORIGIN}${mdPath}`,
            expectedMime: "text/html",
            followRedirects: false,
            yardCode: CODE,
          })),
          state: {
            ...state,
            pendingMakePaths,
            modelByPath,
            pendingModelPaths: allModelPaths,
          },
        };
      }

      return {
        state: {
          ...state,
          pendingMakePaths,
          modelByPath,
          pendingModelPaths: allModelPaths,
        },
      };
    }

    const modelPath = page.key.slice("coutu:model:".length);
    const meta = state.modelByPath[modelPath];

    if (meta === undefined) throw new Error(`Missing Coutu model metadata for ${modelPath}.`);
    const makePath = modelPath.split("/").slice(0, 3).join("/");

    const rows = parseModelPage(
      body.body,
      makePath,
      meta.make,
      modelPath,
      meta.model,
      state.makeLabels,
    );

    const vinClaims = { ...state.vinClaims };
    const destToVin = { ...state.destToVin };
    const immediateRejected: Engine.RejectedRowObservation[] = [];

    const markConflict = (vin: string, stock: string | null) => {
      const prev = vinClaims[vin];
      vinClaims[vin] = { status: "conflict", stock: prev?.stock ?? stock };
    };

    for (const row of rows) {
      const stock = validStockNumber(row.stock);

      const vin =
        Engine.inventoryVin(row.rawVin, row.chipYear) ??
        Engine.inventoryVin(row.rawVin, row.headerYear);

      if (vin === null) {
        immediateRejected.push({
          yardCode: CODE,
          vin: null,
          reason: "Missing or invalid Coutu VIN.",
          context: { stockNumber: stock },
        });
        continue;
      }

      const destOwner = destToVin[row.destination];

      if (destOwner !== undefined && destOwner !== vin) {
        if (destOwner !== "*") markConflict(destOwner, null);
        markConflict(vin, stock);
        destToVin[row.destination] = "*";
        continue;
      }

      destToVin[row.destination] = vin;

      if (!isValidCoutuRow(row)) {
        markConflict(vin, stock);
        continue;
      }

      const existing = vinClaims[vin];

      if (existing === undefined) {
        vinClaims[vin] = {
          status: "ok",
          year: row.chipYear,
          make: row.headerMake,
          model: row.headerModel,
          destination: row.destination,
          stock,
          imageUrl: s3ImageUrl(row.imageUrl),
        };
        continue;
      }

      if (existing.status === "conflict") {
        markConflict(vin, stock);
        continue;
      }

      if (
        existing.year !== row.chipYear ||
        existing.make !== row.headerMake ||
        existing.model !== row.headerModel ||
        existing.destination !== row.destination
      ) {
        markConflict(vin, stock);
        continue;
      }

      vinClaims[vin] = {
        ...existing,
        stock: mergeOptionalValue(existing.stock, stock),
        imageUrl: mergeOptionalValue(existing.imageUrl, s3ImageUrl(row.imageUrl)),
      };
    }

    const remainingModels = state.pendingModelPaths.filter((p) => p !== modelPath);

    if (remainingModels.length > 0) {
      return {
        rejected: immediateRejected.length > 0 ? immediateRejected : undefined,
        empty: { kind: "confirmed-empty" },
        state: {
          ...state,
          pendingModelPaths: remainingModels,
          vinClaims,
          destToVin,
        },
      };
    }

    // Final model page: emit all reconciled VINs and quarantine every cross-page or
    // same-page conflict so no conflicting or previously-rejected VIN is ever published.
    const cars: Engine.RawRowObservation<CoutuRow>[] = [];
    const rejected: Engine.RejectedRowObservation[] = [...immediateRejected];

    for (const [vin, claim] of Object.entries(vinClaims)) {
      if (claim.status === "conflict") {
        rejected.push({
          yardCode: CODE,
          vin,
          reason: "Conflicting or incomplete Coutu VIN claim across catalog graph.",
          context: { stockNumber: resolveOptionalValue(claim.stock) },
        });
        continue;
      }

      cars.push({
        yardCode: CODE,
        identityKey: vin,
        row: {
          rawVin: vin,
          chipYear: claim.year,
          headerYear: claim.year,
          headerMake: claim.make,
          headerModel: claim.model,
          breadcrumbMake: claim.make,
          breadcrumbModel: claim.model,
          stock: resolveOptionalValue(claim.stock) ?? "",
          destination: claim.destination,
          imageUrl: resolveOptionalValue(claim.imageUrl),
        },
      });
    }

    return {
      cars,
      rejected: rejected.length > 0 ? rejected : undefined,
      empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
      state: {
        ...state,
        pendingModelPaths: [],
        vinClaims: {},
        destToVin: {},
      },
    };
  },
  toVehicle(row, yard) {
    const vin =
      Engine.inventoryVin(row.rawVin, row.chipYear) ??
      Engine.inventoryVin(row.rawVin, row.headerYear);

    const year = Number(row.chipYear);
    const details = donorUrl(row.destination);
    const stockNumber = validStockNumber(row.stock);

    if (
      vin === null ||
      Engine.inventoryVin(row.rawVin, row.chipYear) === null ||
      !/^\d{4}$/u.test(row.chipYear) ||
      year < 1886 ||
      year > 2100 ||
      row.chipYear !== row.headerYear ||
      row.headerMake !== row.breadcrumbMake ||
      row.headerModel !== row.breadcrumbModel ||
      isUnusable(row.headerMake) ||
      isUnusable(row.headerModel) ||
      details === null
    ) {
      return Engine.VehicleResult.rejected(
        "Incomplete or conflicting Coutu donor.",
        vin ?? undefined,
        { stockNumber },
      );
    }

    return Engine.VehicleResult.accepted({
      source: "coutu",
      vin,
      year,
      make: Engine.normalizeCanonicalMake(row.headerMake),
      model: row.headerModel,
      stockNumber,
      imageUrl: s3ImageUrl(row.imageUrl),
      availableDate: null,
      color: null,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? YARD.lat ?? 0,
      lng: yard.lng ?? YARD.lng ?? 0,
      detailsUrl: details,
      partsUrl: null,
      pricesUrl: null,
      section: null,
      row: null,
      space: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
