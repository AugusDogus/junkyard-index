import {
  VehicleResult,
  documentedOverride,
  inventoryVin,
  normalizeCanonicalColor,
  normalizeCanonicalMake,
  pageContacts,
  type SourceDefinition,
} from "../engine/public.ts";
import {
  assertCompleteWpHtml,
  buildWpYard,
  wpHasClass,
  wpHtmlAttribute,
  wpTableSections,
  wpText,
} from "../platforms/wp-html.ts";
import { isYardSmartMissingText } from "../platforms/wp-yardsmart.ts";

const ORIGIN = "https://armysauto.com";
const INVENTORY_URL = `${ORIGIN}/self-service-inventory/`;

const ARMY_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
]);

const YARD = buildWpYard({
  source: "army",
  code: "lima",
  name: "Army's Auto Wrecking",
  operator: "Army's Auto Wrecking Inc.",
  address: "1510 St Johns Rd",
  city: "Lima",
  state: "OH",
  postalCode: "45804",
  phone: "567-371-1244",
  email: null,
  lat: 40.7159183,
  lng: -84.0939616,
  websiteUrl: INVENTORY_URL,
  initialMinimumCount: 77,
});

export interface ArmyRow {
  readonly id: string;
  readonly make: string;
  readonly model: string;
  readonly year: string;
  readonly color: string;
  readonly stock: string;
  readonly vin: string;
}

function readArmyText(raw: string, mode: "required" | "optional" = "required"): string {
  try {
    const decoded = wpText(raw, { strict: true, allowedNamed: ARMY_ENTITIES });

    if (mode === "optional" && decoded.length > 300) return "";

    return decoded;
  } catch (cause) {
    if (mode === "optional") return "";
    throw cause;
  }
}

const parseStock = (raw: string): string | null => (/^(?!0+$)\d{1,30}$/u.test(raw) ? raw : null);

function verifyScope(clean: string): void {
  const plain = clean
    .replace(/<[^>]*>/gu, " ")
    .replace(/&#0*39;|&#8217;|&apos;|\u2019/giu, "'")
    .replace(/\s+/gu, " ");

  if (
    !plain.includes(
      "Army's is the largest and most up to date self service parts yard in the area.",
    ) ||
    !plain.includes("Army's Auto Wrecking")
  ) {
    throw new Error("Army active self-service scope or physical yard identity changed.");
  }

  const canonical = [...clean.matchAll(/<link\b[^>]*>/giu)].filter(
    ([tag]) => wpHtmlAttribute(tag, "rel") === "canonical",
  );

  if (
    canonical.length !== 1 ||
    wpHtmlAttribute(canonical[0]?.[0] ?? "", "href") !== INVENTORY_URL
  ) {
    throw new Error("Army inventory canonical URL changed or is filtered.");
  }

  const forms = [...clean.matchAll(/(<form\b[^>]*>)([\s\S]*?)<\/form>/giu)].filter((m) =>
    /id=["']vehicle-make["']/u.test(m[2] ?? ""),
  );

  const form = forms[0];

  if (
    forms.length !== 1 ||
    wpHtmlAttribute(form?.[1] ?? "", "action") !== "" ||
    /<input\b/iu.test(form?.[2] ?? "")
  ) {
    throw new Error("Army unfiltered inventory form changed.");
  }

  const selects = [...(form?.[2] ?? "").matchAll(/(<select\b[^>]*>)([\s\S]*?)<\/select>/giu)];

  if (selects.length !== 4) throw new Error("Army inventory filter count changed.");

  for (const name of [
    "vehicle-make",
    "vehicle-model",
    "vehicle-start-year",
    "vehicle-end-year",
  ] as const) {
    const matches = selects.filter((m) => wpHtmlAttribute(m[1] ?? "", "name") === name);
    const select = matches[0];

    if (matches.length !== 1 || wpHtmlAttribute(select?.[1] ?? "", "id") !== name) {
      throw new Error(`Army inventory filter ${name} changed.`);
    }

    const options = [...(select?.[2] ?? "").matchAll(/(<option\b[^>]*>)([\s\S]*?)<\/option>/giu)];
    const selected = options.filter((m) => wpHtmlAttribute(m[1] ?? "", "selected") !== null);
    const choices = selected.filter((m) => wpHtmlAttribute(m[1] ?? "", "value") !== null);

    if (selected.filter((m) => readArmyText(m[2] ?? "") === "Choose...").length !== 1) {
      throw new Error("Army inventory default filter placeholder changed.");
    }

    if (name === "vehicle-make" || name === "vehicle-model") {
      if (choices.length !== 0 || selected.length !== 1) {
        throw new Error("Army inventory has a selected make/model filter.");
      }
    } else {
      const years = options.flatMap((m) => {
        const value = wpHtmlAttribute(m[1] ?? "", "value");

        if (value === null && readArmyText(m[2] ?? "") === "Choose...") return [];

        if (value === null || !/^\d{4}$/u.test(value) || readArmyText(m[2] ?? "") !== value) {
          throw new Error("Army inventory year choices changed.");
        }

        return [Number(value)];
      });

      const expected = name === "vehicle-start-year" ? Math.min(...years) : Math.max(...years);

      if (
        years.length === 0 ||
        choices.length !== 1 ||
        selected.length !== 2 ||
        Math.min(...years) !== 1960 ||
        wpHtmlAttribute(choices[0]?.[1] ?? "", "value") !== String(expected)
      ) {
        throw new Error("Army inventory year filters exclude published choices.");
      }
    }
  }

  for (const [tag] of clean.matchAll(/<a\b[^>]*>/giu)) {
    const href = wpHtmlAttribute(tag, "href");

    const url =
      href === null
        ? null
        : URL.parse(href.replace(/&amp;|&#0*38;|&#x0*26;/giu, "&"), INVENTORY_URL);

    if (
      wpHtmlAttribute(tag, "rel")?.split(/\s+/u).includes("next") ||
      (url?.origin === ORIGIN &&
        url.pathname === "/self-service-inventory/" &&
        [...url.searchParams.keys()].some((k) => /^(?:page|paged|offset|cursor|limit)$/iu.test(k)))
    ) {
      throw new Error("Army inventory introduced an unverified continuation.");
    }
  }
}

function readModalFields(raw: string): Pick<ArmyRow, "id" | "vin" | "stock"> {
  const buttons = [...raw.matchAll(/<button\b[^>]*>/giu)].filter(([tag]) =>
    wpHasClass(tag, "vehicleModalButton"),
  );

  const button = buttons[0]?.[0] ?? "";
  const id = wpHtmlAttribute(button, "data-id");

  if (
    buttons.length !== 1 ||
    id === null ||
    !/^[1-9]\d{0,9}$/u.test(id) ||
    wpHtmlAttribute(button, "data-bs-target") !== `#vehicleModal${id}`
  ) {
    throw new Error("Army donor modal identity changed.");
  }

  const divs = [...raw.matchAll(/<\/?div\b[^>]*>/giu)];
  let depth = 0;
  let modals = 0;
  let modalStart = 0;
  let modalDepth = 0;
  let modal: string | null = null;

  for (const match of divs) {
    const tag = match[0];
    const idx = match.index ?? 0;

    if (tag.startsWith("</")) {
      if (depth === modalDepth && modal === null) modal = raw.slice(modalStart, idx);
      depth -= 1;
    } else {
      depth += 1;

      if (wpHtmlAttribute(tag, "id") === `vehicleModal${id}`) {
        if (!wpHasClass(tag, "modal")) throw new Error("Army donor modal class changed.");
        modals += 1;
        modalDepth = depth;
        modalStart = idx + tag.length;
      }
    }

    if (depth < 0) throw new Error("Army donor modal is incomplete.");
  }

  if (depth !== 0 || modals !== 1 || modal === null) {
    throw new Error("Army donor modal is incomplete or ambiguous.");
  }

  const readField = (label: string, required: boolean) => {
    const pattern = new RegExp(
      `<div\\b[^>]*>\\s*<span\\b[^>]*>\\s*${label}:\\s*<\\/span>\\s*([^<]*)<\\/div>`,
      "giu",
    );

    const matches = [...modal.matchAll(pattern)];

    if (matches.length > 1 || (required && matches.length !== 1)) {
      throw new Error(`Army donor has missing or duplicate ${label} fields.`);
    }

    return readArmyText(matches[0]?.[1] ?? "", required ? "required" : "optional");
  };

  return { id, vin: readField("VIN", true), stock: readField("Stock Number", false) };
}

// Any release of each script is accepted; only its host and file must match.
const YSWP_SCRIPT_RE =
  /^https:\/\/armysauto\.com\/wp-content\/plugins\/yswp\/assets\/yswp\.js(?:\?ver=[\w.-]+)?$/u;

const BOOTSTRAP_TABLE_SCRIPT_RE =
  /^https:\/\/cdn\.jsdelivr\.net\/npm\/bootstrap-table@[\w.-]+\/dist\/bootstrap-table\.min\.js$/u;

function parseCatalog(html: string): readonly ArmyRow[] {
  const clean = assertCompleteWpHtml(html, "Army inventory");
  verifyScope(clean);

  const scripts = [
    ...html.replace(/<!--[\s\S]*?-->/gu, "").matchAll(/(<script\b[^>]*>)([\s\S]*?)<\/script>/giu),
  ];

  const sources = scripts.map((m) => wpHtmlAttribute(m[1] ?? "", "src"));

  if (
    !sources.some((src) => YSWP_SCRIPT_RE.test(src ?? "")) ||
    !sources.some((src) => BOOTSTRAP_TABLE_SCRIPT_RE.test(src ?? "")) ||
    scripts.some((m) => /bootstrapTable|sidePagination|serverSide/iu.test(m[2] ?? ""))
  ) {
    throw new Error("Army inline inventory script contract changed.");
  }

  const openings = [...clean.matchAll(/<table\b[^>]*>/giu)].filter(([tag]) =>
    wpHasClass(tag, "bootstrap-tables"),
  );

  const tables = [...clean.matchAll(/(<table\b[^>]*>)([\s\S]*?)<\/table>/giu)].filter((m) =>
    wpHasClass(m[1] ?? "", "bootstrap-tables"),
  );

  const table = tables[0];

  if (openings.length !== 1 || tables.length !== 1 || table?.[1] === undefined) {
    throw new Error("Expected one complete Army inventory table.");
  }

  const requiredAttrs = new Map([
    ["data-pagination", "false"],
    ["data-search", "true"],
    ["data-show-toggle", "false"],
    ["data-toolbar", ".toolbar"],
    ["data-use-row-attr-func", "true"],
    ["data-reorderable-rows", "false"],
  ]);

  if (
    [...requiredAttrs].some(([k, v]) => wpHtmlAttribute(table[1] ?? "", k) !== v) ||
    [...(table[1] ?? "").matchAll(/\b(data-[\w-]+)(?=\s|=|>)/giu)].some(
      (m) => !requiredAttrs.has(m[1]?.toLowerCase() ?? ""),
    )
  ) {
    throw new Error("Army complete inline pagination mode changed.");
  }

  const { head, body } = wpTableSections(table[2] ?? "");
  const headingRow = /^\s*<tr\b[^>]*>([\s\S]*?)<\/tr>\s*$/iu.exec(head)?.[1];
  const headings = [...(headingRow ?? "").matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/giu)];
  const labels = ["Images", "Make", "Model", "Year", "Color"] as const;

  if (
    headings.length !== 5 ||
    headings.some((m, i) => readArmyText(m[1] ?? "") !== labels[i]) ||
    (headingRow ?? "").replace(/<th\b[^>]*>[\s\S]*?<\/th>/giu, "").trim().length > 0
  ) {
    throw new Error("Army inventory headings changed.");
  }

  const rows = [...body.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/giu)];

  if (
    rows.length === 0 ||
    rows.length > 10_000 ||
    body.replace(/<tr\b[^>]*>[\s\S]*?<\/tr>/giu, "").trim().length > 0 ||
    rows.some((m) => /<\/?tr\b/iu.test(m[1] ?? ""))
  ) {
    throw new Error("Army inventory rows are empty, incomplete, or oversized.");
  }

  const seenIds = new Set<string>();
  const descriptions = new Map<string, string>();
  const stocks = new Map<string, string>();

  return rows.map((match): ArmyRow => {
    const rowHtml = match[1] ?? "";
    const cells = [...rowHtml.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/giu)];

    if (
      cells.length !== 5 ||
      rowHtml.replace(/<td\b[^>]*>[\s\S]*?<\/td>/giu, "").trim().length > 0 ||
      cells.some((c) => /<\/?(?:td|th|tr)\b/iu.test(c[1] ?? ""))
    ) {
      throw new Error("Army donor cells are incomplete or changed.");
    }

    const identity = readModalFields(cells[0]?.[1] ?? "");

    if (seenIds.has(identity.id)) throw new Error(`Army repeated donor ID ${identity.id}.`);
    seenIds.add(identity.id);

    const fields = cells
      .slice(1)
      .map((c, idx) => readArmyText(c[1] ?? "", idx === 3 ? "optional" : "required"));

    if ([...fields, identity.stock, identity.vin].some((v) => v.length > 300)) {
      throw new Error("Army donor field exceeds 300-char bound.");
    }

    const row: ArmyRow = {
      ...identity,
      make: fields[0] ?? "",
      model: fields[1] ?? "",
      year: fields[2] ?? "",
      color: fields[3] ?? "",
    };

    const vin = inventoryVin(row.vin, row.year);

    if (vin !== null) {
      const desc = JSON.stringify([row.year, row.make.toUpperCase(), row.model.toUpperCase()]);
      const prev = descriptions.get(vin);

      if (prev !== undefined && prev !== desc) {
        throw new Error(`Army VIN ${vin} has contradictory YMM metadata.`);
      }

      descriptions.set(vin, desc);
    }

    const stock = parseStock(row.stock);

    if (stock !== null) {
      const vinKey = row.vin.toUpperCase();
      const prev = stocks.get(stock);

      if (prev !== undefined && prev !== vinKey) {
        throw new Error(`Army stock ${stock} belongs to contradictory identities.`);
      }

      stocks.set(stock, vinKey);
    }

    return row;
  });
}

export const ARMY_SOURCE: SourceDefinition<ArmyRow> = {
  source: "army",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "wp-yardsmart",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      spacingMs: documentedOverride(1_600, "Army legacy 1.6s serial request gap."),
      notReadMaxRatio: documentedOverride(0.1, "Preserve legacy 10% maximum rejection ratio."),
    },
  },
  start: () => ({
    pages: [
      {
        key: "army:catalog",
        kind: "listing",
        url: INVENTORY_URL,
        expectedMime: "text/html",
        followRedirects: false,
        extraHeaders: { Accept: "text/html" },
        yardCode: YARD.code,
      },
    ],
    initialState: undefined,
  }),
  read(_page, body) {
    const rows = parseCatalog(body.body);

    return {
      contacts: pageContacts(YARD.code, body.body, ["address", "postalCode", "phone"]),
      cars: rows.map((row) => ({
        yardCode: YARD.code,
        identityKey: row.vin || `donor-${row.id}`,
        row,
      })),
    };
  },
  toVehicle(row, yard) {
    const vin = inventoryVin(row.vin, row.year);
    const year = /^\d{4}$/u.test(row.year) ? Number(row.year) : null;
    const make = normalizeCanonicalMake(row.make);
    const model = row.model.trim();

    if (
      vin === null ||
      year === null ||
      year < 1886 ||
      year > 2100 ||
      !/[A-Z]/iu.test(make) ||
      isYardSmartMissingText(make) ||
      isYardSmartMissingText(model)
    ) {
      return VehicleResult.rejected(
        vin === null ? "Invalid or missing VIN." : "Invalid required YMM.",
        vin ?? undefined,
        {
          stockNumber: parseStock(row.stock),
          partialVin: row.vin || null,
          year,
          make: make || null,
          model: model || null,
        },
      );
    }

    return VehicleResult.accepted({
      source: "army",
      vin,
      year,
      make,
      model,
      color: isYardSmartMissingText(row.color) ? null : normalizeCanonicalColor(row.color),
      stockNumber: parseStock(row.stock),
      imageUrl: null,
      availableDate: null,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? YARD.lat ?? 0,
      lng: yard.lng ?? YARD.lng ?? 0,
      section: null,
      row: null,
      space: null,
      detailsUrl: INVENTORY_URL,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
