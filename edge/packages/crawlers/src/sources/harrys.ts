import * as Engine from "../engine/public.ts";
import { documentedOverride } from "../engine/public.ts";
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
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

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

const DEFERRABLE_LISTING_STATUSES = [403, ...TRANSIENT_ORIGIN_STATUSES] as const;
const NO_CACHE_HEADERS = { "cache-control": "no-cache" } as const;
const MAX_CHALLENGES_PER_PAGE = 4;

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

type HarrysRowTuple = readonly [
  id: string,
  yard: string,
  year: string,
  make: string,
  model: string,
  color: string,
  date: string,
  row: string,
  vin: string,
];

type HarrysVinClaim =
  | {
      readonly status: "ok";
      readonly claim: string;
      readonly yardCode: string;
      readonly row: HarrysRowTuple;
      readonly count: number;
    }
  | {
      readonly status: "conflict";
      readonly yardCodes: readonly string[];
      readonly reason: string;
    };

type HarrysState = {
  readonly total: number | null;
  readonly vinClaims: Readonly<Record<string, HarrysVinClaim>>;
};

function harrysRowFromTuple(t: HarrysRowTuple): HarrysRow {
  return {
    id: t[0],
    yard: t[1],
    year: t[2],
    make: t[3],
    model: t[4],
    color: t[5],
    date: t[6],
    row: t[7],
    vin: t[8],
  };
}

type HarrysPageTarget =
  | { readonly kind: "owner" }
  | { readonly kind: "listing"; readonly index: number };

interface ParsedHarrysKey {
  readonly target: HarrysPageTarget;
  readonly challenges: number;
  readonly resets: number;
}

function pageUrl(index: number): string {
  if (!Number.isInteger(index) || index < 0 || index >= MAX_PAGES) {
    throw new Error(`Harry's page ${index} is outside bounded inventory [0..${MAX_PAGES - 1}].`);
  }

  return `${CATALOG_URL}?inv[yard]=all&inv[make]=&inv[model]=&inv[manufacturer]=&inv[year]=&inv[part]=&inv[page]=${index}&inv[sort][yard_date]=0&inv[sort][yard_city]=1`;
}

function parseHarrysKey(key: string): ParsedHarrysKey {
  const ownerMatch = /^harrys:owner(?::c(\d+):r(\d+))?$/u.exec(key);

  if (ownerMatch !== null) {
    return {
      target: { kind: "owner" },
      challenges: Number(ownerMatch[1] ?? 0),
      resets: Number(ownerMatch[2] ?? 0),
    };
  }

  const listingMatch = /^harrys:page:(\d+)(?::c(\d+):r(\d+))?$/u.exec(key);

  if (listingMatch !== null) {
    return {
      target: { kind: "listing", index: Number(listingMatch[1]) },
      challenges: Number(listingMatch[2] ?? 0),
      resets: Number(listingMatch[3] ?? 0),
    };
  }

  throw new Error(`Invalid Harry's page key "${key}".`);
}

function buildHarrysRequest(
  target: HarrysPageTarget,
  challenges = 0,
  resets = 0,
  allow403 = resets === 0,
): Engine.PageRequest {
  const suffix = challenges === 0 && resets === 0 ? "" : `:c${challenges}:r${resets}`;
  const allowedStatuses = allow403 ? [307, 403] : [307];

  if (target.kind === "owner") {
    return htmlPageRequest({
      key: `harrys:owner${suffix}`,
      kind: "owner-guard",
      url: OWNER_URL,
      allowedStatuses,
      extraHeaders: NO_CACHE_HEADERS,
    });
  }

  return htmlPageRequest({
    key: `harrys:page:${target.index}${suffix}`,
    kind: "listing",
    url: pageUrl(target.index),
    allowedStatuses,
    deferrableStatuses: DEFERRABLE_LISTING_STATUSES,
    extraHeaders: NO_CACHE_HEADERS,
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

function readOwnerPage(
  raw: string,
):
  | { readonly ok: true; readonly contacts: readonly Engine.ContactObservation[] }
  | { readonly ok: false; readonly yardCode: string } {
  const html = assertCompleteHtml(raw, "Harry's contact", {
    requireBodyClose: true,
    requireUniqueRoot: true,
  });

  const contacts: Engine.ContactObservation[] = [];

  for (const yard of YARDS) {
    const regions = extractBalancedElements(html, "div", (t) =>
      (cleanAttr(t, "class") ?? "").split(/\s+/u).includes("awb-tab-pane-inner"),
    ).filter((v) => decodeLenientHtmlText(v.body).includes(`Our ${yard.city} Yard`));

    const region = regions[0];

    if (regions.length !== 1 || region === undefined) return { ok: false, yardCode: yard.code };

    contacts.push(...Engine.pageContacts(yard.code, region.body, ["address", "phone"]));
  }

  return { ok: true, contacts };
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
    userAgentProfile: "mozilla-minimal",
    limits: {
      spacingMs: { value: 3_500, reason: "Harry's 3.5s polite request spacing." },
      maxBodyBytes: {
        value: 2 * 1024 * 1024,
        reason: "Harry's HTML pages stay within a 2 MiB bound.",
      },
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy 10% maximum rejection ratio for Harry's.",
      ),
    },
  },
  start: () => ({
    pages: [buildHarrysRequest({ kind: "owner" })],
    initialState: { total: null, vinClaims: {} },
  }),
  read(page, body, ctx) {
    const parsedKey = parseHarrysKey(page.key);

    if (body.status === 403) {
      if (parsedKey.resets > 0) {
        throw new Error(`Unexpected Harry's page key "${page.key}" on HTTP 403.`);
      }

      return {
        clearSessionCookies: true,
        next: [
          buildHarrysRequest(parsedKey.target, parsedKey.challenges, parsedKey.resets + 1, false),
        ],
        nextPlacement: "front",
      };
    }

    if (body.status === 307) {
      const sentSucuriCookie =
        body.sentCookieNames?.some((name) => name.startsWith("sucuri_cloudproxy_uuid_")) === true;

      if (sentSucuriCookie) {
        throw new Error("Harry's Sucuri cookie retry remained challenged with HTTP 307.");
      }

      if (parsedKey.challenges >= MAX_CHALLENGES_PER_PAGE) {
        throw new Error(
          `Harry's exceeded ${MAX_CHALLENGES_PER_PAGE} Sucuri 307 challenges on "${page.key}".`,
        );
      }

      const cookie = parseSucuriChallengeCookie(body.body);
      const eqIdx = cookie.indexOf("=");
      const sessionCookies = { [cookie.slice(0, eqIdx)]: cookie.slice(eqIdx + 1) };

      return {
        sessionCookies,
        next: [buildHarrysRequest(parsedKey.target, parsedKey.challenges + 1, parsedKey.resets)],
        nextPlacement: "front",
      };
    }

    if (parsedKey.target.kind === "owner") {
      const owner = readOwnerPage(body.body);

      if (!owner.ok) {
        return guardFailure(
          owner.yardCode,
          `Harry's contact page no longer lists one yard: ${owner.yardCode}.`,
        );
      }

      return {
        contacts: owner.contacts,
        next: [buildHarrysRequest({ kind: "listing", index: 0 })],
      };
    }

    const index = parsedKey.target.index;
    const parsed = parseListingPage(body.body, index);

    if (ctx.state.total !== null && parsed.total !== ctx.state.total) {
      return {
        ...guardFailure(
          "*",
          `Harry's total records changed mid-crawl from ${ctx.state.total} to ${parsed.total} on page ${index}.`,
        ),
        state: { total: null, vinClaims: {} },
      };
    }

    const vinClaims = { ...ctx.state.vinClaims };
    const immediateRejected: Engine.RejectedRowObservation[] = [];

    for (const r of parsed.records) {
      const yard = YARD_BY_CITY_UPPER.get(r.yard.trim().toUpperCase());

      if (yard === undefined) {
        immediateRejected.push({
          yardCode: YARDS[0].code,
          vin: null,
          reason: `Unknown Harry's yard "${r.yard}".`,
        });
        continue;
      }

      const vin = Engine.inventoryVinWithCheckDigit(r.vin, r.year);
      const year = /^\d{4}$/u.test(r.year) ? Number(r.year) : Number.NaN;

      if (vin === null) {
        immediateRejected.push({
          yardCode: yard.code,
          vin: null,
          reason: "Invalid VIN.",
          context: {
            partialVin: r.vin || null,
            year: Number.isInteger(year) ? year : null,
            make: r.make || null,
            model: r.model || null,
          },
        });
        continue;
      }

      const isValidRow =
        !isRepeatedCharVin(vin) &&
        !PLACEHOLDER_VIN_RE.test(vin) &&
        Number.isInteger(year) &&
        year !== 1901 &&
        year >= 1886 &&
        year <= 2100 &&
        isUsableHarrysText(r.make) &&
        isUsableHarrysText(r.model);

      const vKey = `${r.year}\0${r.make}\0${r.model}\0${r.yard}`;
      const existing = vinClaims[vin];

      if (!isValidRow) {
        const prevYards =
          existing === undefined
            ? []
            : existing.status === "conflict"
              ? existing.yardCodes
              : Array.from({ length: existing.count }, () => existing.yardCode);

        vinClaims[vin] = {
          status: "conflict",
          yardCodes: [...prevYards, yard.code],
          reason:
            existing !== undefined
              ? "Conflicting duplicate Harry's VIN across pages."
              : year === 1901
                ? "Placeholder 1901 year."
                : "Invalid YMM.",
        };
        continue;
      }

      if (existing === undefined) {
        vinClaims[vin] = {
          status: "ok",
          claim: vKey,
          yardCode: yard.code,
          row: [r.id, r.yard, r.year, r.make, r.model, r.color, r.date, r.row, r.vin],
          count: 1,
        };
      } else if (existing.status === "conflict") {
        vinClaims[vin] = {
          status: "conflict",
          yardCodes: [...existing.yardCodes, yard.code],
          reason: "Conflicting duplicate Harry's VIN across pages.",
        };
      } else if (existing.claim !== vKey) {
        vinClaims[vin] = {
          status: "conflict",
          yardCodes: [
            ...Array.from({ length: existing.count }, () => existing.yardCode),
            yard.code,
          ],
          reason: "Conflicting duplicate Harry's VIN across pages.",
        };
      } else {
        vinClaims[vin] = { ...existing, count: existing.count + 1 };
      }
    }

    const nextIndex = index + 1;

    const next =
      nextIndex * PAGE_SIZE < parsed.total && nextIndex < MAX_PAGES
        ? [buildHarrysRequest({ kind: "listing", index: nextIndex })]
        : [];

    if (next.length > 0) {
      return {
        rejected: immediateRejected.length > 0 ? immediateRejected : undefined,
        empty: { kind: "confirmed-empty" },
        claimedTotal: { scope: "yard", count: parsed.total },
        next,
        state: { total: parsed.total, vinClaims },
      };
    }

    const cars: Engine.RawRowObservation<HarrysRow>[] = [];
    const rejected: Engine.RejectedRowObservation[] = [...immediateRejected];

    for (const [vin, claim] of Object.entries(vinClaims)) {
      if (claim.status === "conflict") {
        for (const yardCode of claim.yardCodes) {
          rejected.push({
            yardCode,
            vin,
            reason: claim.reason,
          });
        }

        continue;
      }

      const row = harrysRowFromTuple(claim.row);
      cars.push({ yardCode: claim.yardCode, identityKey: row.id, row });
    }

    return {
      cars,
      rejected: rejected.length > 0 ? rejected : undefined,
      empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
      claimedTotal: { scope: "yard", count: parsed.total },
      next: [],
      state: { total: parsed.total, vinClaims: {} },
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
