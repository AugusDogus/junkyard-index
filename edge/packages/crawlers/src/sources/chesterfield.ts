import {
  PageBody,
  Schema,
  VehicleResult,
  YardService,
  documentedOverride,
  inventoryVin,
  normalizeCanonicalColor,
  normalizeCanonicalMake,
  type PageRequest,
  type RawRowObservation,
  type ReadOutcome,
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";

const ORIGIN = "https://chesterfieldauto.com";
const INVENTORY_PATH = "/search-our-inventory-by-location";
const INVENTORY_URL = `${ORIGIN}${INVENTORY_PATH}`;
const OPENING_MAKE_ID = "298";
const ROW_CAP = 500;
const MAX_REFRESH_PER_QUERY = 3;
const UNSEARCHABLE_MAKES: ReadonlySet<string> = new Set(["AMC"]);

const TABLE_HEADERS = [
  "Pics",
  "Store",
  "Make",
  "Model",
  "Year",
  "Color",
  "Body",
  "Engine",
  "Yard Row",
  "Set",
] as const;

const COLORS = new Set([
  "Beige",
  "Black",
  "Blue",
  "Bronze",
  "Brown",
  "Burgundy",
  "Champagne",
  "Charcoal",
  "Copper",
  "Gold",
  "Gray",
  "Green",
  "Maroon",
  "Multi",
  "Orange",
  "Pewter",
  "Pink",
  "Purple",
  "Red",
  "Silver",
  "Tan",
  "Teal",
  "Violet",
  "White",
  "Yellow",
]);

const YARDS: readonly YardDefinition[] = [
  {
    code: "Richmond",
    name: "Chesterfield Auto Parts Richmond",
    operator: "Chesterfield Auto Parts",
    address: "5111 Old Midlothian Tpke",
    city: "Richmond",
    state: "VA",
    stateName: "Virginia",
    postalCode: "23224",
    phone: "+18042335481",
    email: null,
    websiteUrl: ORIGIN,
    lat: 37.5070309,
    lng: -77.4922793,
    service: YardService.resolve("chesterfield", "Richmond"),
    initialMinimumCount: 300,
  },
  {
    code: "Fort Lee",
    name: "Chesterfield Auto Parts Fort Lee",
    operator: "Chesterfield Auto Parts",
    address: "4855 Puddledock Rd",
    city: "Prince George",
    state: "VA",
    stateName: "Virginia",
    postalCode: "23875",
    phone: "+18047329253",
    email: null,
    websiteUrl: ORIGIN,
    lat: 37.2468736,
    lng: -77.3669944,
    service: YardService.resolve("chesterfield", "Fort Lee"),
    initialMinimumCount: 200,
  },
  {
    code: "Southside",
    name: "Chesterfield Auto Parts Southside",
    operator: "Chesterfield Auto Parts",
    address: "12910 Genito Rd",
    city: "Midlothian",
    state: "VA",
    stateName: "Virginia",
    postalCode: "23112",
    phone: "+18047440716",
    email: null,
    websiteUrl: ORIGIN,
    lat: 37.4510689,
    lng: -77.6318571,
    service: YardService.resolve("chesterfield", "Southside"),
    initialMinimumCount: 200,
  },
];

const YARD_CODES = new Set(YARDS.map((y) => y.code));

export interface ChesterfieldRow {
  readonly yard: string;
  readonly make: string;
  readonly model: string;
  readonly year: string;
  readonly color: string;
  readonly body: string;
  readonly engine: string;
  readonly position: string;
  readonly arrivalDate: string;
  readonly stock: string;
  readonly vin: string;
  readonly photoUrl: string | null;
}

type ChesterfieldState = {
  readonly phase: "opening" | "setup" | "inventory" | "done";
  readonly lower: string;
  readonly upper: string;
  readonly makes: readonly (readonly [string, string])[];
  readonly makesSignature: string;
  readonly dirModels: Readonly<Record<string, readonly string[]>>;
  readonly pendingDirs: number;
  readonly controlsLoaded: boolean;
  readonly remainingControls: readonly string[];
  readonly queries: readonly (readonly [string, string])[];
  readonly refreshIdx: number;
  readonly refreshCount: number;
};

const NAMED_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
]);

function decodeEntities(raw: string): string {
  return raw.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/giu, (entity, key: string) => {
    if (!key.startsWith("#")) {
      const value = NAMED_ENTITIES.get(key.toLowerCase());

      if (value === undefined) throw new Error(`Unsupported Chesterfield entity ${entity}`);

      return value;
    }

    const hex = /^#x/iu.test(key);
    const point = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);

    if (point <= 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) {
      throw new Error("Invalid Chesterfield character reference.");
    }

    return String.fromCodePoint(point);
  });
}

function stripRawText(raw: string): string {
  if (!/<\/html\s*>\s*$/iu.test(raw)) {
    throw new Error("Chesterfield HTML is truncated.");
  }

  const clean = raw.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");

  if (/<!--|<(?:script|style)\b/iu.test(clean)) {
    throw new Error("Unclosed Chesterfield comment or raw-text element.");
  }

  return clean;
}

function rawAttr(tag: string, name: string): string | null {
  const matches = [
    ...tag.matchAll(/([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu),
  ].filter((m) => m[1]?.toLowerCase() === name);

  if (matches.length > 1) throw new Error(`Duplicate Chesterfield HTML attribute ${name}`);
  const m = matches[0];

  return m === undefined ? null : (m[2] ?? m[3] ?? m[4] ?? "");
}

const attr = (tag: string, name: string): string | null => {
  const v = rawAttr(tag, name);

  return v === null ? null : decodeEntities(v);
};

const plainText = (raw: string): string =>
  decodeEntities(raw.replace(/<[^>]*>/gu, " "))
    .replace(/\s+/gu, " ")
    .trim();

const RailsSignedPayloadSchema = Schema.Struct({
  _rails: Schema.Struct({
    message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
    pur: Schema.Literals(["blob_id", "variation"]),
  }),
});

const decodeRailsPayload = Schema.decodeUnknownSync(
  Schema.fromJsonString(RailsSignedPayloadSchema),
);

function decodeSignedSegment(signed: string) {
  if (!/^[A-Za-z0-9_+=-]+--[a-f0-9]{40,128}$/u.test(signed)) return null;
  const head = signed.split("--")[0];

  if (head === undefined) return null;

  const b64 = head.replaceAll("-", "+").replaceAll("_", "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);

  return decodeRailsPayload(atob(padded))._rails;
}

/** Validates a YardSmart signed ActiveStorage redirect URL without mutating its signature. */
export function chesterfieldPhotoIdentity(raw: string): string | null {
  const url = URL.parse(raw);

  if (
    url === null ||
    url.origin !== "https://api.yardsmartapp.com" ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0
  ) {
    return null;
  }

  const match =
    /^\/rails\/active_storage\/representations\/redirect\/([^/]+)\/([^/]+)\/[^/]+$/u.exec(
      url.pathname,
    );

  if (match?.[1] === undefined || match[2] === undefined) return null;

  try {
    const blob = decodeSignedSegment(match[1]);
    const variation = decodeSignedSegment(match[2]);

    if (blob?.pur !== "blob_id" || variation?.pur !== "variation") return null;

    return blob.message;
  } catch {
    return null;
  }
}

function searchYears(upper: string) {
  return { begin: "1886", end: String(Number(upper) + 1) };
}

function verifyYardFooter(raw: string): string | null {
  const html = stripRawText(raw);

  const addresses = [...html.matchAll(/<address\b[^>]*>([\s\S]*?)<\/address\s*>/giu)].map(
    (m) => m[1] ?? "",
  );

  if (addresses.length !== YARDS.length) return "Chesterfield yard metadata count changed.";

  for (const yard of YARDS) {
    const expectedLine = `${yard.address}, ${yard.city}, VA ${yard.postalCode}`;

    const matching = addresses.filter((block) =>
      block
        .replace(/<[^>]*>/gu, " ")
        .replace(/\s+/gu, " ")
        .includes(expectedLine),
    );

    const block = matching[0];

    const links =
      block === undefined
        ? []
        : [...block.matchAll(/<a\b([^>]*)>/giu)].map((m) => rawAttr(m[1] ?? "", "href"));

    const maps = links.flatMap((href) => {
      const url = href !== null ? URL.parse(href) : null;

      return url !== null &&
        url.origin === "https://www.google.com" &&
        url.pathname.startsWith("/maps/place/") &&
        url.username.length === 0 &&
        url.password.length === 0
        ? [url]
        : [];
    });

    const pins = [...(maps[0]?.pathname ?? "").matchAll(/!3d(-?[\d.]+)!4d(-?[\d.]+)/gu)];
    const pin = pins.at(-1);

    if (
      matching.length !== 1 ||
      maps.length !== 1 ||
      Number(pin?.[1]) !== yard.lat ||
      Number(pin?.[2]) !== yard.lng ||
      !links.some((href) => href?.replaceAll("-", "") === `tel:${yard.phone}`)
    ) {
      return `Chesterfield yard metadata changed or is ambiguous for ${yard.code}.`;
    }
  }

  return null;
}

function parseForm(raw: string, expected?: { readonly makeId: string; readonly modelId: string }) {
  const html = stripRawText(raw);

  const forms = [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form\s*>/giu)].filter(
    (m) => attr(m[1] ?? "", "id") === "basic-search-form",
  );

  const form = forms[0];

  if (
    forms.length !== 1 ||
    form?.[2] === undefined ||
    attr(form[1] ?? "", "method")?.toLowerCase() !== "post"
  ) {
    throw new Error("Chesterfield native POST form is missing or ambiguous.");
  }

  const formBody = form[2];

  const readSelect = (id: string) => {
    const selects = [...formBody.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select\s*>/giu)].filter(
      (m) => attr(m[1] ?? "", "id") === id,
    );

    const body = selects[0]?.[2];

    if (selects.length !== 1 || body === undefined) {
      throw new Error(`Missing Chesterfield selector ${id}.`);
    }

    const entries = [...body.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option\s*>/giu)].map((m) => ({
      id: attr(m[1] ?? "", "value") ?? "",
      label: plainText(m[2] ?? ""),
      selected: rawAttr(m[1] ?? "", "selected") !== null,
    }));

    if (entries.length === 0 || entries.some((e) => !/^\d{1,6}$/u.test(e.id) || !e.label)) {
      throw new Error("Invalid Chesterfield native selector options.");
    }

    const unique = new Map<string, string>();

    for (const entry of entries) {
      const prev = unique.get(entry.id);

      if (prev !== undefined && prev !== entry.label) {
        throw new Error("Chesterfield selector repeats an ID with different labels.");
      }

      unique.set(entry.id, entry.label);
    }

    const selected = entries.filter((e) => e.selected);

    if (selected.length > 1) throw new Error("Ambiguous Chesterfield selection.");

    const outEntries: (readonly [string, string])[] = [];

    for (const [optId, label] of unique) {
      if (optId !== "0") outEntries.push([optId, label]);
    }

    return {
      entries: outEntries,
      selected: selected[0]?.id ?? entries[0]?.id ?? "",
    };
  };

  const makes = readSelect("selected-make");
  const models = readSelect("selected-model");

  if (
    expected !== undefined &&
    (makes.selected !== expected.makeId || models.selected !== expected.modelId)
  ) {
    throw new Error("Chesterfield returned a different native make/model selection.");
  }

  const inputs = [...formBody.matchAll(/<input\b[^>]*>/giu)].map(([tag]) => tag);

  const readInput = (name: string) => {
    const matching = inputs.filter((tag) => attr(tag, "name") === name);

    if (matching.length !== 1 || matching[0] === undefined) {
      throw new Error(`Missing Chesterfield input ${name}.`);
    }

    return matching[0];
  };

  const first = readInput("BasicSearch.BeginYear");
  const last = readInput("BasicSearch.EndYear");
  const lower = attr(first, "min");
  const upper = attr(first, "max");

  if (
    lower === null ||
    upper === null ||
    !/^\d{4}$/u.test(lower) ||
    !/^\d{4}$/u.test(upper) ||
    Number(lower) < 1886 ||
    Number(upper) > 2100 ||
    Number(lower) >= Number(upper) ||
    attr(last, "min") !== lower ||
    attr(last, "max") !== upper
  ) {
    throw new Error("Chesterfield search does not cover its declared year range.");
  }

  const years = expected !== undefined ? searchYears(upper) : { begin: lower, end: upper };

  if (attr(first, "value") !== years.begin || attr(last, "value") !== years.end) {
    throw new Error(
      `Chesterfield form years ${String(attr(first, "value"))}-${String(attr(last, "value"))} differ from expected ${years.begin}-${years.end}.`,
    );
  }

  const token = attr(readInput("__RequestVerificationToken"), "value");

  if (token === null || token.length === 0 || token.length > 4096) {
    throw new Error("Missing Chesterfield form verification token.");
  }

  return {
    makes: makes.entries,
    models: models.entries,
    selectedMake: makes.selected,
    lower,
    upper,
    token,
  };
}

function tableBody(table: string): string {
  if (/<table\b/iu.test(table)) throw new Error("Nested Chesterfield inventory table.");

  const outside = table.replace(/<(thead|tbody)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");

  if (/<\/?(?:tr|td|th)\b/iu.test(outside)) {
    throw new Error("Chesterfield inventory cells outside header/body contract.");
  }

  const readSection = (name: "thead" | "tbody") => {
    const matches = [
      ...table.matchAll(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}\\s*>`, "giu")),
    ];

    const content = matches[0]?.[1];

    if (
      matches.length !== 1 ||
      content === undefined ||
      [...table.matchAll(new RegExp(`<\\/?${name}\\b`, "giu"))].length !== 2
    ) {
      throw new Error(`Expected one complete Chesterfield ${name}.`);
    }

    return content;
  };

  readSection("thead");

  return readSection("tbody");
}

function parseInventory(raw: string, tableCount: 1 | 3) {
  const html = stripRawText(raw);

  if (
    /<[^>]*\b(?:rel\s*=\s*["']?next\b|class\s*=\s*["'][^"']*\bpagination\b|data-page\b)/iu.test(
      html,
    )
  ) {
    throw new Error("Chesterfield exposes unprocessed pagination.");
  }

  const tables = [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table\s*>/giu)].flatMap((m) => {
    const table = m[1] ?? "";

    const labels = [...table.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th\s*>/giu)].map((h) =>
      plainText(h[1] ?? ""),
    );

    return labels.length === TABLE_HEADERS.length &&
      labels.every((label, i) => label === TABLE_HEADERS[i])
      ? [table]
      : [];
  });

  if (tables.length !== tableCount) {
    throw new Error("Unexpected Chesterfield inventory tables or columns.");
  }

  const modalStarts = [...html.matchAll(/<div\b[^>]*>/giu)].filter(([tag]) =>
    (attr(tag, "class") ?? "").split(/\s+/u).includes("modal"),
  );

  const modals = new Map<string, string[]>();

  for (let i = 0; i < modalStarts.length; i += 1) {
    const start = modalStarts[i];

    if (start === undefined) continue;
    const id = attr(start[0], "id");

    if (id === null || id.length === 0) throw new Error("Missing Chesterfield donor dialog ID.");

    const chunk = html.slice(start.index, modalStarts[i + 1]?.index);
    let depth = 0;
    let end = 0;

    for (const tag of chunk.matchAll(/<\/?div\b[^>]*>/giu)) {
      depth += /^<\//u.test(tag[0]) ? -1 : 1;

      if (depth === 0) {
        end = tag.index + tag[0].length;
        break;
      }
    }

    if (end === 0) throw new Error("Truncated Chesterfield donor dialog.");

    const list = modals.get(id) ?? [];
    list.push(chunk.slice(0, end));
    modals.set(id, list);
  }

  const records: ChesterfieldRow[] = [];
  const targets: string[] = [];

  for (const table of tables) {
    const body = tableBody(table);
    const outsideRows = body.replace(/<tr\b[^>]*>[\s\S]*?<\/tr\s*>/giu, "");

    if (/<\/?(?:tr|td|th)\b/iu.test(outsideRows)) {
      throw new Error("Chesterfield has donor cells outside complete rows.");
    }

    const rows = [...body.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/giu)];

    if (rows.length >= ROW_CAP) {
      throw new Error("Chesterfield reached the 500-row completeness guard.");
    }

    if (rows.length !== [...body.matchAll(/<tr\b/giu)].length) {
      throw new Error("Truncated Chesterfield donor row.");
    }

    for (const row of rows) {
      const rowHtml = row[1] ?? "";

      const cells = [...rowHtml.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td\s*>/giu)].map(
        (m) => m[1] ?? "",
      );

      if (
        cells.length !== TABLE_HEADERS.length ||
        cells.length !== [...rowHtml.matchAll(/<td\b/giu)].length
      ) {
        throw new Error("Unexpected Chesterfield donor cells.");
      }

      const [
        ,
        yard = "",
        make = "",
        model = "",
        year = "",
        color = "",
        bodyText = "",
        engine = "",
        position = "",
        arrivalDate = "",
      ] = cells.map(plainText);

      const buttons = [...(cells[0] ?? "").matchAll(/<button\b[^>]*>/giu)];

      if (buttons.length > 1) throw new Error("Ambiguous Chesterfield photo identity.");
      const target = attr(buttons[0]?.[0] ?? "", "data-target") ?? "";
      const shared = modals.get(target.slice(1)) ?? [];

      const modal =
        shared.length > 1
          ? (shared[targets.filter((t) => t === target).length] ?? "")
          : (shared[0] ?? "");

      targets.push(target);

      const titles = [...modal.matchAll(/<h5\b([^>]*)>([\s\S]*?)<\/h5\s*>/giu)].filter((m) =>
        (attr(m[1] ?? "", "class") ?? "").split(/\s+/u).includes("modal-title"),
      );

      if (titles.length > 1) throw new Error("Ambiguous Chesterfield stock title.");
      const stock = /^Images for Stock#\s+(\d+)$/u.exec(plainText(titles[0]?.[2] ?? ""))?.[1] ?? "";

      const vin =
        make.length > 0 && target.startsWith(`#${make}`) ? target.slice(make.length + 1) : "";

      const images = [...modal.matchAll(/<img\b[^>]*>/giu)].flatMap(([tag]) => {
        const src = attr(tag, "src");

        return (attr(tag, "class") ?? "").split(/\s+/u).includes("yard-veh-img") &&
          src !== null &&
          src.length > 0 &&
          src.length <= 4096
          ? [src]
          : [];
      });

      const photoUrl = images.find((u) => chesterfieldPhotoIdentity(u) !== null) ?? null;

      records.push({
        yard,
        make,
        model,
        year,
        color,
        body: bodyText,
        engine,
        position,
        arrivalDate,
        stock,
        vin,
        photoUrl,
      });
    }
  }

  for (const [id, shared] of modals) {
    if (shared.length < 2) continue;
    const owners = records.filter((_, i) => targets[i] === `#${id}`);
    const vin = owners[0]?.vin;

    if (
      owners.length !== shared.length ||
      vin === undefined ||
      vin.length === 0 ||
      owners.some((o) => o.vin !== vin)
    ) {
      throw new Error(
        `Chesterfield repeats donor dialog ID ${id} without one same-VIN row per dialog.`,
      );
    }
  }

  const explicitEmpty = [...html.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2\s*>/giu)].some((m) =>
    plainText(m[1] ?? "").includes(
      "there aren't any matches in our current yard vehicle inventory",
    ),
  );

  if (records.length === 0 && !explicitEmpty) {
    throw new Error("Chesterfield empty table lacks the native no-matches confirmation.");
  }

  return { records, explicitEmpty };
}

function sourceDate(raw: string): string | null {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(raw);

  if (match === null) return null;
  const year = Number(match[3]);
  const month = Number(match[1]) - 1;
  const day = Number(match[2]);
  const date = new Date(Date.UTC(year, month, day));

  return year >= 1886 &&
    year <= 2100 &&
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month &&
    date.getUTCDate() === day &&
    date.getTime() <= Date.now()
    ? date.toISOString()
    : null;
}

function keepsLatest(listing: ChesterfieldRow, other: ChesterfieldRow): boolean {
  const arrived = sourceDate(listing.arrivalDate) ?? "";
  const otherArrived = sourceDate(other.arrivalDate) ?? "";

  return arrived === otherArrived ? listing.stock < other.stock : arrived > otherArrived;
}

const controlKey = (r: ChesterfieldRow): string =>
  `${r.yard}\x1f${r.stock}\x1f${r.vin}\x1f${r.year}\x1f${r.make}\x1f${r.model}`;

const makesSignature = (makes: readonly (readonly [string, string])[]): string =>
  makes
    .slice()
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, label]) => `${id}=${label}`)
    .join("\x1f");

const getReq = (key: string, kind: PageRequest["kind"], path: string): PageRequest => ({
  key,
  kind,
  url: ORIGIN + path,
  method: "GET",
  expectedMime: "text/html",
  followRedirects: false,
  deferrableStatuses: [503],
  extraHeaders: { accept: "text/html" },
});

function searchPostReq(
  idx: number,
  makeId: string,
  modelId: string,
  upper: string,
  retrySuffix = "",
): PageRequest {
  const years = searchYears(upper);

  return {
    key: `search::${idx}::${makeId}::${modelId}${retrySuffix}`,
    kind: "listing",
    url: `${INVENTORY_URL}?SelectedMake.Id=${makeId}`,
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: new URLSearchParams({
      SelectedMake: makeId,
      "BasicSearch.ModelId": modelId,
      "BasicSearch.BeginYear": years.begin,
      "BasicSearch.EndYear": years.end,
    }).toString(),
    expectedMime: "text/html",
    followRedirects: false,
    deferrableStatuses: [503],
    extraHeaders: { accept: "text/html" },
  };
}

function parseSearchKeyIndex(key: string): number | null {
  const m = /^search::(\d+)::/u.exec(key);

  return m?.[1] !== undefined ? Number(m[1]) : null;
}

function parseRefreshKey(key: string): { readonly idx: number; readonly attempt: number } | null {
  const m = /^refresh::(\d+)::(\d+)$/u.exec(key);

  if (m?.[1] === undefined || m[2] === undefined) return null;

  return { idx: Number(m[1]), attempt: Number(m[2]) };
}

function startInventoryPhase(
  state: ChesterfieldState,
): ReadOutcome<ChesterfieldRow, ChesterfieldState> {
  const queries: [string, string][] = [];

  for (const [makeId] of state.makes) {
    for (const modelId of state.dirModels[makeId] ?? []) {
      queries.push([makeId, modelId]);
    }
  }

  const first = queries[0];

  if (first === undefined) {
    throw new Error("Chesterfield native model directories were all empty.");
  }

  return {
    next: [searchPostReq(0, first[0], first[1], state.upper)],
    nextPlacement: "front",
    state: {
      ...state,
      phase: "inventory",
      dirModels: {},
      queries,
    },
  };
}

const guardAll = (detail: string): ReadOutcome<ChesterfieldRow, ChesterfieldState> => ({
  yardGuardFailure: { yardCode: "*", reason: "owner-or-config-changed", detail },
});

const INITIAL_STATE: ChesterfieldState = {
  phase: "opening",
  lower: "",
  upper: "",
  makes: [],
  makesSignature: "",
  dirModels: {},
  pendingDirs: 0,
  controlsLoaded: false,
  remainingControls: [],
  queries: [],
  refreshIdx: -1,
  refreshCount: 0,
};

export const CHESTERFIELD_SOURCE: SourceDefinition<ChesterfieldRow, ChesterfieldState> = {
  source: "chesterfield",
  yards: { kind: "static", yards: YARDS },
  site: {
    baseUrl: ORIGIN,
    platform: "chesterfield",
    transport: "http",
    userAgentProfile: "bot",
    sessionBootstrap: {
      url: `${INVENTORY_URL}?SelectedMake.Id=${OPENING_MAKE_ID}`,
      acceptStatuses: [200],
      formTokenField: "__RequestVerificationToken",
    },
    limits: {
      spacingMs: documentedOverride(
        250,
        "Legacy Chesterfield crawler paced requests at 4 req/s (250 ms) across ~2,225 make/model queries.",
      ),
      requestTimeoutMs: documentedOverride(
        35_000,
        "Legacy Chesterfield public search POSTs used a 35 s timeout.",
      ),
      maxBodyBytes: documentedOverride(
        8_000_000,
        "Legacy Chesterfield HTML pages are bounded to 8 MiB.",
      ),
      maxPagesPerChunk: documentedOverride(
        120,
        "Chesterfield has ~2,225 fast make/model POSTs; 120 pages/chunk keeps chunk count and session refreshes low.",
      ),
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy Chesterfield 10% maximum rejection/unsettled ratio.",
      ),
    },
  },

  start: () => ({
    pages: [
      getReq("opening", "owner-guard", `${INVENTORY_PATH}?SelectedMake.Id=${OPENING_MAKE_ID}`),
    ],
    initialState: INITIAL_STATE,
  }),

  read(page, body, { state }) {
    const html = PageBody.readText(body);

    if (page.key === "opening") {
      const yardErr = verifyYardFooter(html);

      if (yardErr !== null) return guardAll(yardErr);

      const form = parseForm(html);
      const sig = makesSignature(form.makes);
      const hasOpeningMake = form.makes.some(([id]) => id === form.selectedMake);
      const dirModels: Record<string, readonly string[]> = {};

      if (hasOpeningMake) {
        dirModels[form.selectedMake] = form.models.map(([id]) => id);
      }

      const otherMakes = form.makes.filter(([id]) => !hasOpeningMake || id !== form.selectedMake);

      const nextPages: PageRequest[] = [
        getReq("newest", "config-guard", "/newest-cars"),
        ...otherMakes.map(([makeId]) =>
          getReq(`dir::${makeId}`, "directory", `${INVENTORY_PATH}?SelectedMake.Id=${makeId}`),
        ),
      ];

      return {
        next: nextPages,
        state: {
          ...state,
          phase: "setup",
          lower: form.lower,
          upper: form.upper,
          makes: form.makes,
          makesSignature: sig,
          dirModels,
          pendingDirs: otherMakes.length,
        },
      };
    }

    if (page.key === "newest") {
      const { records } = parseInventory(html, 3);
      const years = searchYears(state.upper);

      const outside = records.filter(
        (r) =>
          !/^\d{4}$/u.test(r.year) ||
          Number(r.year) < Number(years.begin) ||
          Number(r.year) > Number(years.end),
      );

      if (outside.length > 0) {
        throw new Error(
          `Chesterfield newest cars fall outside search range ${years.begin}-${years.end}.`,
        );
      }

      const searchableMakes = new Set(state.makes.map(([, label]) => label.toUpperCase()));

      const unknownMakes = [
        ...new Set(
          records
            .map((r) => r.make.toUpperCase())
            .filter((mk) => !searchableMakes.has(mk) && !UNSEARCHABLE_MAKES.has(mk)),
        ),
      ];

      if (unknownMakes.length > 0) {
        throw new Error(
          `Chesterfield newest cars have off-directory make(s): ${unknownMakes.join(", ")}.`,
        );
      }

      const searchable = records.filter((r) => searchableMakes.has(r.make.toUpperCase()));

      if (!YARDS.every((y) => searchable.some((r) => r.yard === y.code))) {
        throw new Error("Chesterfield newest controls do not cover all three VA yards.");
      }

      const nextState: ChesterfieldState = {
        ...state,
        controlsLoaded: true,
        remainingControls: [...new Set(searchable.map(controlKey))],
      };

      return nextState.pendingDirs === 0 ? startInventoryPhase(nextState) : { state: nextState };
    }

    if (page.key.startsWith("dir::")) {
      const makeId = page.key.slice("dir::".length);
      const form = parseForm(html);

      if (
        form.lower !== state.lower ||
        form.upper !== state.upper ||
        makesSignature(form.makes) !== state.makesSignature ||
        form.selectedMake !== makeId
      ) {
        throw new Error(`Chesterfield form directory drifted while reading make ${makeId}.`);
      }

      const nextState: ChesterfieldState = {
        ...state,
        dirModels: { ...state.dirModels, [makeId]: form.models.map(([id]) => id) },
        pendingDirs: Math.max(0, state.pendingDirs - 1),
      };

      return nextState.pendingDirs === 0 && nextState.controlsLoaded
        ? startInventoryPhase(nextState)
        : { state: nextState };
    }

    if (page.key.startsWith("refresh::")) {
      const parsed = parseRefreshKey(page.key);
      const query = parsed !== null ? state.queries[parsed.idx] : undefined;

      if (parsed === null || query === undefined)
        throw new Error(`Missing Chesterfield query for refresh key "${page.key}".`);

      const form = parseForm(html);

      if (
        form.lower !== state.lower ||
        form.upper !== state.upper ||
        makesSignature(form.makes) !== state.makesSignature
      ) {
        throw new Error("Chesterfield form changed during session refresh.");
      }

      return {
        next: [searchPostReq(parsed.idx, query[0], query[1], state.upper, `::r${parsed.attempt}`)],
        nextPlacement: "front",
      };
    }

    const idx = parseSearchKeyIndex(page.key);
    const query = idx !== null ? state.queries[idx] : undefined;

    if (idx === null || query === undefined) {
      throw new Error(`Unexpected Chesterfield page key "${page.key}".`);
    }

    const [makeId, modelId] = query;
    const form = parseForm(html, { makeId, modelId });

    if (
      form.lower !== state.lower ||
      form.upper !== state.upper ||
      makesSignature(form.makes) !== state.makesSignature
    ) {
      throw new Error("Chesterfield year bounds or make directory changed mid-crawl.");
    }

    const { records, explicitEmpty } = parseInventory(html, 1);

    for (const r of records) {
      if (!YARD_CODES.has(r.yard) || !/^\d{12}$/u.test(r.stock)) {
        throw new Error(
          `Chesterfield row has unidentified yard "${r.yard}" or stock "${r.stock}".`,
        );
      }
    }

    const matchedOnPage = new Set(records.map(controlKey));
    const remainingControls = state.remainingControls.filter((c) => !matchedOnPage.has(c));

    // Decide each repeated VIN's kept listing from the whole page (latest arrival date wins).
    const vins = records.map((r) => inventoryVin(r.vin, r.year));
    const winnerByVin = new Map<string, number>();

    for (let i = 0; i < records.length; i += 1) {
      const rec = records[i];
      const vin = vins[i];

      if (rec === undefined || vin === null || vin === undefined) continue;
      const curIdx = winnerByVin.get(vin);
      const cur = curIdx !== undefined ? records[curIdx] : undefined;

      if (cur === undefined || keepsLatest(rec, cur)) winnerByVin.set(vin, i);
    }

    const cars: RawRowObservation<ChesterfieldRow>[] = [];

    for (let i = 0; i < records.length; i += 1) {
      const rec = records[i];

      if (rec === undefined) continue;
      const vin = vins[i];

      if (vin !== null && vin !== undefined && winnerByVin.get(vin) !== i) continue;

      cars.push({
        yardCode: rec.yard,
        identityKey: `${rec.yard}:${rec.stock}`,
        row: rec,
        photoMirror: rec.photoUrl !== null ? { sourceUrl: rec.photoUrl } : undefined,
      });
    }

    const nextIdx = idx + 1;
    const nextQuery = state.queries[nextIdx];

    if (nextQuery === undefined) {
      if (remainingControls.length > 0) {
        return guardAll(
          `Chesterfield catalog did not recover ${remainingControls.length} newest-car control(s).`,
        );
      }

      return {
        cars,
        empty: cars.length === 0 && explicitEmpty ? { kind: "confirmed-empty" } : undefined,
        state: {
          ...state,
          phase: "done",
          remainingControls: [],
          queries: [],
          refreshIdx: -1,
          refreshCount: 0,
        },
      };
    }

    return {
      cars,
      empty: cars.length === 0 && explicitEmpty ? { kind: "confirmed-empty" } : undefined,
      next: [searchPostReq(nextIdx, nextQuery[0], nextQuery[1], state.upper)],
      nextPlacement: "front",
      state: {
        ...state,
        remainingControls,
        refreshIdx: -1,
        refreshCount: 0,
      },
    };
  },

  onPageFailure(page, error, { state }) {
    if (page.kind !== "listing" || (error.status !== 400 && error.status !== 403)) return null;
    const idx = parseSearchKeyIndex(page.key);

    if (idx === null) return null;
    const priorCount = state.refreshIdx === idx ? state.refreshCount : 0;

    if (priorCount >= MAX_REFRESH_PER_QUERY) return null;
    const query = state.queries[idx];

    if (query === undefined) return null;
    const nextCount = priorCount + 1;

    return {
      empty: { kind: "confirmed-empty" },
      next: [
        getReq(
          `refresh::${idx}::${nextCount}`,
          "directory",
          `${INVENTORY_PATH}?SelectedMake.Id=${query[0]}`,
        ),
      ],
      nextPlacement: "front",
      state: { ...state, refreshIdx: idx, refreshCount: nextCount },
    };
  },

  toVehicle(row, yard) {
    const vin = inventoryVin(row.vin, row.year);
    const year = /^\d{4}$/u.test(row.year) ? Number(row.year) : NaN;
    const make = normalizeCanonicalMake(row.make);
    const model = row.model.trim();
    const position = row.position.trim();
    const stockNumber = /^\d{12}$/u.test(row.stock) ? row.stock : null;
    const normalizedColor = normalizeCanonicalColor(row.color);
    const color = normalizedColor !== null && COLORS.has(normalizedColor) ? normalizedColor : null;

    const ctx = {
      stockNumber,
      partialVin: row.vin || null,
      year: Number.isInteger(year) ? year : null,
      make: make || null,
      model: model || null,
    };

    if (
      vin === null ||
      !Number.isInteger(year) ||
      year < 1886 ||
      year > 2100 ||
      make.length === 0 ||
      /^(?:unknown|other)$/iu.test(make) ||
      model.length === 0 ||
      /^(?:unknown|other)$/iu.test(model) ||
      /hold|crush/iu.test(position)
    ) {
      return VehicleResult.rejected(
        vin === null
          ? "Invalid VIN."
          : /hold|crush/iu.test(position)
            ? "Hold or crush row."
            : "Incomplete donor.",
        vin ?? undefined,
        ctx,
      );
    }

    return VehicleResult.accepted({
      source: "chesterfield",
      vin,
      year,
      make,
      model,
      color,
      stockNumber,
      imageUrl: null,
      availableDate: sourceDate(row.arrivalDate),
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? 0,
      lng: yard.lng ?? 0,
      section: null,
      row: position.length > 0 && !/unknown/iu.test(position) ? position : null,
      space: null,
      detailsUrl: INVENTORY_URL,
      partsUrl: null,
      pricesUrl: null,
      engine: row.engine.trim() || null,
      trim: null,
      transmission: null,
    });
  },
};
