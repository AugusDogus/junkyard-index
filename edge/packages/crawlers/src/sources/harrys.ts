import * as Engine from "../engine/public.ts";
import {
  acceptYardVehicle,
  assertCompleteHtml,
  decodeLenientHtmlText,
  extractBalancedElements,
  hasHtmlContinuationControls,
  isRepeatedCharVin,
  guardFailure,
  htmlPageRequest,
  yardDefinition,
  parseSucuriChallengeCookie,
  parseUsSlashDate,
  readTagAttribute,
} from "../platforms/html-table.ts";

const ORIGIN = "https://wegotused.com";
const CATALOG_URL = `${ORIGIN}/our-inventory/`;
const OWNER_URL = `${ORIGIN}/contact/`;
const PAGE_SIZE = 15;
const MAX_PAGES = 500;

const YARDS = [
  yardDefinition({
    source: "harrys",
    code: "allentown",
    name: "Harry's U-Pull It Allentown",
    operator: "Harry's U-Pull It",
    address: "1510 East Jonathan Street",
    city: "Allentown",
    state: "PA",
    stateName: "Pennsylvania",
    postalCode: null,
    lat: 40.631513622519,
    lng: -75.434136996739,
    websiteUrl: `${ORIGIN}/`,
    phone: "610-433-9901",
    email: null,
    initialMinimumCount: 178,
  }),
  yardDefinition({
    source: "harrys",
    code: "hazle-township",
    name: "Harry's U-Pull It Hazle Township",
    operator: "Harry's U-Pull It",
    address: "1010 Winters Avenue",
    city: "Hazle Township",
    state: "PA",
    stateName: "Pennsylvania",
    postalCode: "18202",
    lat: 40.95642495259,
    lng: -76.011302055883,
    websiteUrl: `${ORIGIN}/`,
    phone: "570-459-9901",
    email: null,
    initialMinimumCount: 909,
  }),
  yardDefinition({
    source: "harrys",
    code: "pennsburg",
    name: "Harry's U-Pull It Pennsburg",
    operator: "Harry's U-Pull It",
    address: "2557 Geryville Pike",
    city: "Pennsburg",
    state: "PA",
    stateName: "Pennsylvania",
    postalCode: "18073",
    lat: 40.381185778706,
    lng: -75.46222132057,
    websiteUrl: `${ORIGIN}/`,
    phone: "215-541-9950",
    email: null,
    initialMinimumCount: 281,
  }),
] as const;

const PLACEHOLDER_VIN_RE = /^N[E3]{2}DV[I1]N$/iu;

const YARD_BY_CITY_UPPER = new Map(YARDS.map((y) => [y.city.toUpperCase(), y] as const));

const DEFERRABLE_LISTING_STATUSES = [403, 500, 502, 503, 504] as const;

interface HarrysRow {
  readonly id: string;
  readonly yard: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly color: string;
  readonly date: string;
  readonly row: string;
  readonly vin: string;
}

type HarrysState = {
  readonly total: number | null;
  readonly cookie: string | null;
};

function pageUrl(index: number): string {
  if (!Number.isInteger(index) || index < 0 || index >= MAX_PAGES) {
    throw new Error(`Harry's page ${index} is outside bounded inventory [0..${MAX_PAGES - 1}].`);
  }

  return `${CATALOG_URL}?inv[yard]=all&inv[make]=&inv[model]=&inv[manufacturer]=&inv[year]=&inv[part]=&inv[page]=${index}&inv[sort][yard_date]=0&inv[sort][yard_city]=1`;
}

function listingPageRequest(
  index: number,
  cookie: string | null,
  retry = false,
): Engine.PageRequest {
  return htmlPageRequest({
    key: retry ? `harrys:page:${index}:retry` : `harrys:page:${index}`,
    kind: "listing",
    url: pageUrl(index),
    allowedStatuses: [307],
    deferrableStatuses: DEFERRABLE_LISTING_STATUSES,
    extraHeaders: cookie !== null ? { cookie } : undefined,
  });
}

function cleanAttr(tag: string, key: string): string | null {
  const value = readTagAttribute(tag, key);

  return value === null ? null : decodeLenientHtmlText(value);
}

function isUsableHarrysText(value: string): boolean {
  const trimmed = value.trim();

  return (
    trimmed.length > 0 &&
    /[A-Z0-9]/iu.test(trimmed) &&
    !/^(?:unknown|other|n\/?a|null|none|undefined|[?*-]+)$/iu.test(trimmed)
  );
}

function verifyOwnerPage(raw: string): string | null {
  const html = assertCompleteHtml(raw, "Harry's contact", {
    requireBodyClose: true,
    requireUniqueRoot: true,
  });

  for (const yard of YARDS) {
    const region = extractBalancedElements(html, "div", (t) =>
      (cleanAttr(t, "class") ?? "").split(/\s+/u).includes("awb-tab-pane-inner"),
    ).filter((v) => decodeLenientHtmlText(v.body).includes(`Our ${yard.city} Yard`));

    const text = decodeLenientHtmlText(region[0]?.body ?? "");

    if (
      region.length !== 1 ||
      (yard.address !== null && !text.includes(yard.address)) ||
      !text.includes(`${yard.city}, PA`) ||
      (yard.phone !== null && !text.replace(/\D/gu, "").includes(yard.phone.replace(/\D/gu, "")))
    ) {
      return yard.code;
    }
  }

  return null;
}

function parseListingPage(raw: string, index: number) {
  const html = assertCompleteHtml(raw, `Harry's page ${index}`, {
    requireBodyClose: true,
    requireUniqueRoot: true,
  });

  const selectors = [...html.matchAll(/ng-repeat="row in (\[[^"]+\]) track by \$index"/gu)];

  if (
    selectors.length !== 1 ||
    selectors[0]?.[1] !== "['ALL', 'ALLENTOWN', 'PENNSBURG', 'HAZLE TOWNSHIP']"
  ) {
    throw new Error("Harry's native three-yard inventory selector changed.");
  }

  const regions = extractBalancedElements(
    html,
    "div",
    (t) => readTagAttribute(t, "id") === "_results",
  );

  const region = regions[0]?.body;

  if (regions.length !== 1 || region === undefined) {
    throw new Error("Harry's #_results region is missing or ambiguous.");
  }

  const showing = [
    ...decodeLenientHtmlText(region).matchAll(/Showing (\d+) to (\d+) of (\d+) records/gu),
  ];

  const match = showing[0];
  const total = Number(match?.[3]);
  const tables = extractBalancedElements(region, "table");
  const table = tables[0];

  if (
    showing.length !== 1 ||
    !Number.isInteger(total) ||
    total < 1 ||
    total > MAX_PAGES * PAGE_SIZE ||
    tables.length !== 1 ||
    table === undefined
  ) {
    throw new Error("Harry's inventory table or native total is missing or out of bounds.");
  }

  const heads = extractBalancedElements(table.body, "thead");

  const headers = extractBalancedElements(heads[0]?.body ?? "", "th").map((c) =>
    decodeLenientHtmlText(c.body)
      .replace(/[\u032d\u032c]/gu, "")
      .trim(),
  );

  if (
    JSON.stringify(headers) !==
    JSON.stringify([
      "Yard City",
      "Year",
      "Make",
      "Model",
      "Manufacturer",
      "Color",
      "Yard Date",
      "Row",
      "VIN",
      "",
    ])
  ) {
    throw new Error("Harry's native table columns changed.");
  }

  const bodies = extractBalancedElements(table.body, "tbody");

  if (bodies.length !== 1 || bodies[0] === undefined) {
    throw new Error("Harry's inventory tbody is missing or ambiguous.");
  }

  const rows = extractBalancedElements(bodies[0].body, "tr");

  if (rows.length !== [...bodies[0].body.matchAll(/<tr\b/giu)].length) {
    throw new Error("Harry's donor rows are incomplete.");
  }

  const records = rows.map((row): HarrysRow => {
    const cells = extractBalancedElements(row.body, "td");

    if (cells.length !== 10 || [...row.body.matchAll(/<td\b/giu)].length !== 10) {
      throw new Error("Harry's donor cell structure changed.");
    }

    const values = cells.map((c) => {
      const text = decodeLenientHtmlText(c.body);

      if (text.length > 300) throw new Error("Harry's donor cell exceeded 300 chars.");

      return text;
    });

    const links = extractBalancedElements(cells[9]?.body ?? "", "a").filter(
      (a) => decodeLenientHtmlText(a.body) === "Info",
    );

    const href = cleanAttr(links[0]?.tag ?? "", "href") ?? "";
    const id = /^\/inventory-item\/item-(\d+)$/u.exec(href)?.[1];

    if (links.length !== 1 || id === undefined) {
      throw new Error("Harry's donor item identity link is missing.");
    }

    return {
      id,
      yard: values[0] ?? "",
      year: values[1] ?? "",
      make: values[2] ?? "",
      model: values[3] ?? "",
      color: values[5] ?? "",
      date: values[6] ?? "",
      row: values[7] ?? "",
      vin: values[8] ?? "",
    };
  });

  if (
    Number(match?.[1]) !== index * PAGE_SIZE + 1 ||
    Number(match?.[2]) !== Math.min((index + 1) * PAGE_SIZE, total) ||
    records.length !== Math.min(PAGE_SIZE, total - index * PAGE_SIZE)
  ) {
    throw new Error("Harry's native range, rows, and total do not reconcile.");
  }

  for (const [id, expected] of [
    ["_prev", index > 0 ? index - 1 : null],
    ["_next", (index + 1) * PAGE_SIZE < total ? index + 1 : null],
  ] as const) {
    const links = extractBalancedElements(region, "a", (t) => cleanAttr(t, "id") === id);

    if (
      expected === null
        ? links.length !== 0
        : links.length !== 1 ||
          URL.parse(cleanAttr(links[0]?.tag ?? "", "href") ?? "", ORIGIN)?.href !==
            pageUrl(expected)
    ) {
      throw new Error(`Harry's native ${id} link changed scope or skipped a page.`);
    }
  }

  const nativePageLinks = extractBalancedElements(region, "a").filter((link) =>
    URL.parse(cleanAttr(link.tag, "href") ?? "", ORIGIN)?.searchParams.has("inv[page]"),
  );

  if (
    hasHtmlContinuationControls(region, { checkButtonsAndLinks: true }) ||
    nativePageLinks.some((link) => !["_prev", "_next"].includes(cleanAttr(link.tag, "id") ?? ""))
  ) {
    throw new Error("Harry's inventory has an unknown native continuation.");
  }

  if (new Set(records.map((r) => r.id)).size !== records.length) {
    throw new Error("Harry's page repeats a native donor ID.");
  }

  return { total, records };
}

export const HARRYS_SOURCE: Engine.SourceDefinition<HarrysRow, HarrysState> = {
  source: "harrys",
  yards: { kind: "static", yards: [...YARDS] },
  site: {
    baseUrl: ORIGIN,
    platform: "html-table",
    transport: "http",
    limits: {
      spacingMs: { value: 3_500, reason: "Harry's 3.5s polite request spacing." },
      maxBodyBytes: {
        value: 2 * 1024 * 1024,
        reason: "Harry's HTML pages stay within a 2 MiB bound.",
      },
    },
  },
  start: () => ({
    pages: [
      htmlPageRequest({
        key: "harrys:owner",
        kind: "owner-guard",
        url: OWNER_URL,
        allowedStatuses: [307],
      }),
    ],
    initialState: { total: null, cookie: null },
  }),
  read(page, body, ctx) {
    if (body.status === 307) {
      if (page.key.endsWith(":retry")) {
        throw new Error("Harry's Sucuri cookie retry remained challenged with HTTP 307.");
      }

      const cookie = parseSucuriChallengeCookie(body.body);
      const nextState: HarrysState = { total: ctx.state.total, cookie };

      if (page.kind === "owner-guard") {
        return {
          state: nextState,
          next: [
            htmlPageRequest({
              key: "harrys:owner:retry",
              kind: "owner-guard",
              url: OWNER_URL,
              allowedStatuses: [307],
              extraHeaders: { cookie },
            }),
          ],
          nextPlacement: "front",
        };
      }

      const indexMatch = /^harrys:page:(\d+)$/u.exec(page.key);

      if (indexMatch === null) {
        throw new Error(`Unexpected Harry's page key "${page.key}" on HTTP 307.`);
      }

      return {
        state: nextState,
        empty: { kind: "confirmed-empty" },
        next: [listingPageRequest(Number(indexMatch[1]), cookie, true)],
        nextPlacement: "front",
      };
    }

    if (page.kind === "owner-guard") {
      const failedYard = verifyOwnerPage(body.body);

      if (failedYard !== null) {
        return guardFailure(failedYard, `Harry's physical yard ownership changed: ${failedYard}.`);
      }

      return {
        next: [listingPageRequest(0, ctx.state.cookie)],
      };
    }

    const indexMatch = /^harrys:page:(\d+)(?::retry)?$/u.exec(page.key);

    if (indexMatch === null) {
      throw new Error(`Invalid Harry's listing page key "${page.key}".`);
    }

    const index = Number(indexMatch[1]);
    const parsed = parseListingPage(body.body, index);

    if (ctx.state.total !== null && parsed.total !== ctx.state.total) {
      throw new Error(
        `Harry's total records changed mid-crawl from ${ctx.state.total} to ${parsed.total} on page ${index}.`,
      );
    }

    const claims = new Map<string, Set<string>>();

    for (const r of parsed.records) {
      const vin = Engine.inventoryVinWithCheckDigit(r.vin, r.year);

      if (vin !== null) {
        const set = claims.get(vin) ?? new Set<string>();
        set.add(JSON.stringify([r.year, r.make, r.model, r.yard]));
        claims.set(vin, set);
      }
    }

    const cars: Engine.RawRowObservation<HarrysRow>[] = [];
    const rejected: Engine.RejectedRowObservation[] = [];

    for (const r of parsed.records) {
      const yard = YARD_BY_CITY_UPPER.get(r.yard.trim().toUpperCase());
      const vin = Engine.inventoryVinWithCheckDigit(r.vin, r.year);

      if (yard === undefined) {
        rejected.push({
          yardCode: YARDS[0].code,
          vin: null,
          reason: `Unknown Harry's yard "${r.yard}".`,
        });
        continue;
      }

      if (vin !== null && (claims.get(vin)?.size ?? 0) > 1) {
        rejected.push({
          yardCode: yard.code,
          vin,
          reason: "Conflicting duplicate Harry's VIN on page.",
        });
        continue;
      }

      cars.push({ yardCode: yard.code, identityKey: r.id, row: r });
    }

    const nextIndex = index + 1;

    const next =
      nextIndex * PAGE_SIZE < parsed.total && nextIndex < MAX_PAGES
        ? [listingPageRequest(nextIndex, ctx.state.cookie)]
        : [];

    return {
      cars,
      rejected,
      claimedTotal: { scope: "yard", count: parsed.total },
      next,
      state: { total: parsed.total, cookie: ctx.state.cookie },
    };
  },
  toVehicle(r, yard) {
    const vin = Engine.inventoryVinWithCheckDigit(r.vin, r.year);
    const year = /^\d{4}$/u.test(r.year) ? Number(r.year) : Number.NaN;

    if (
      vin === null ||
      isRepeatedCharVin(vin) ||
      PLACEHOLDER_VIN_RE.test(vin) ||
      !Number.isInteger(year) ||
      year === 1901 ||
      year < 1886 ||
      year > 2100 ||
      !isUsableHarrysText(r.make) ||
      !isUsableHarrysText(r.model)
    ) {
      return Engine.VehicleResult.rejected(
        vin === null ? "Invalid VIN." : year === 1901 ? "Placeholder 1901 year." : "Invalid YMM.",
        vin ?? undefined,
        {
          partialVin: r.vin || null,
          year: Number.isInteger(year) ? year : null,
          make: r.make || null,
          model: r.model || null,
        },
      );
    }

    return acceptYardVehicle(
      yard,
      { lat: yard.lat ?? 40.631513622519, lng: yard.lng ?? -75.434136996739 },
      {
        source: "harrys",
        vin,
        year,
        make: Engine.normalizeCanonicalMake(r.make),
        model: r.model,
        color: isUsableHarrysText(r.color) ? r.color : null,
        availableDate: parseUsSlashDate(r.date, { requireFourDigitYear: true }),
        row: isUsableHarrysText(r.row) ? r.row : null,
        detailsUrl: null,
      },
    );
  },
};
