import {
  PageBody,
  VehicleResult,
  inventoryVin,
  normalizeCanonicalMake,
  type IngestionSource,
  type PageRequest,
  type RawRowObservation,
  type ReadOutcome,
  type SourceDefinition,
  pageContacts,
  type ContactField,
} from "../engine/public.ts";
import {
  assertCompleteUrgHtml,
  buildUrgPageRequest,
  buildUrgSiteConfig,
  buildUrgYardDefinition,
  decodeUrgHtmlEntities,
  extractUrgBalancedDivs,
  hasUrgClass,
  parseUrgDate,
  parseUrgSelectByClass,
  readUrgDecodedAttr,
  readUrgHtmlAttribute,
  readUrgText,
  urgCompactHash64,
  urgFingerprint,
  type UrgLimitsPreset,
  type UrgPaginationResult,
  type UrgYardSpec,
} from "./urg-self-service-html.ts";

const MAX_URG_TIE_SEARCHES = 14;
const URG_MAX_MAKES = 100;

interface UrgCardRow {
  readonly cardId: string | null;
  readonly stock: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly vin: string;
  readonly yardCode: string;
  readonly row: string;
  readonly setDate: string;
  readonly imageUrl: string | null;
}

export interface UrgEmittedCardRow {
  readonly yardCode: string;
  readonly cardId: string | null;
  readonly stock: string | null;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly vin: string;
  readonly row: string | null;
  readonly setDate: string;
  readonly imageUrl: string | null;
  readonly detailsUrl: string;
}

type PendingCardSearchStep = {
  readonly id: string;
  readonly make: string;
};

const CARD_HASH_LEN = 11;
const IDENTITY_HASH_LEN = 8;
const BINDING_ENTRY_LEN = CARD_HASH_LEN + IDENTITY_HASH_LEN;

type PendingCardTie = {
  readonly date: string;
  readonly slots: number;
  readonly shownKeys: readonly string[];
  readonly shownIdentifiers: readonly string[];
  readonly hiddenKeys: readonly string[];
  readonly pending: readonly PendingCardSearchStep[];
};

export type UrgPaginatedCardsState = {
  readonly lastPage: number | null;
  readonly pageFingerprints: readonly string[];
  readonly seenCardFps: string;
  readonly vinBindings: string;
  readonly stockBindings: string;
  readonly closingAnchors: Readonly<Record<string, string>>;
  readonly lastDate: string | null;
  readonly ordered: boolean;
  readonly currentDate: string | null;
  readonly currentDateKeys: readonly string[];
  readonly currentDateIdentifiers: readonly string[];
  readonly currentDateRepeats: number;
  readonly pendingTies: readonly PendingCardTie[];
};

const INITIAL_PAGINATED_CARDS_STATE: UrgPaginatedCardsState = {
  lastPage: null,
  pageFingerprints: [],
  seenCardFps: "",
  vinBindings: "",
  stockBindings: "",
  closingAnchors: {},
  lastDate: null,
  ordered: true,
  currentDate: null,
  currentDateKeys: [],
  currentDateIdentifiers: [],
  currentDateRepeats: 0,
  pendingTies: [],
};

export interface UrgPaginatedCardsYardSpec extends UrgYardSpec {
  readonly locationLabel: string;
}

export interface UrgPaginatedCardsConfig {
  readonly source: IngestionSource;
  readonly origin: string;
  readonly yards: readonly UrgPaginatedCardsYardSpec[];
  readonly limitsPreset: UrgLimitsPreset;
  readonly closingAnchorReRead?: boolean | undefined;
  readonly pageSize: number;
  readonly maxPages: number;
  readonly catalogPageUrl: (page: number) => string;
  readonly parseCatalogPageUrl: (
    rawUrl: string,
  ) => { readonly page: number; readonly canonicalUrl: string } | null;
  readonly makePattern: RegExp;
  readonly makeGroup: (make: string) => readonly string[];
  readonly searchUrl: (date: string, id: string, make: string) => string;
  readonly verifyOwnerAndScope: (
    cleanHtml: string,
    rawHtml: string,
    search: string,
    id: string,
    make: string,
  ) => boolean;
  /** Contact details the first catalog page shows for every yard. */
  readonly contactFields?: readonly ContactField[] | undefined;
  readonly parseStock: (raw: string) => string | null;
  readonly parsePhoto: (
    rawUrl: string | null,
    yardCode: string,
    stock: string | null,
  ) => string | null;
  readonly parseRow: (raw: string) => string | null;
  readonly isUsableText: (raw: string) => boolean;
  readonly fallbackMergedDetailsUrl: string;
}

function cardIdentityKey(card: UrgCardRow): string {
  return `${card.stock}\x1f${card.vin.trim().toUpperCase()}\x1f${card.setDate}`;
}

function cardIdentityBindingHash(card: UrgCardRow): string {
  return urgCompactHash64(
    JSON.stringify([
      card.vin.trim().toUpperCase(),
      card.year,
      card.make.toUpperCase(),
      card.model.toUpperCase(),
      card.yardCode,
    ]),
  ).slice(0, IDENTITY_HASH_LEN);
}

function cardIdentifiers(card: UrgCardRow, config: UrgPaginatedCardsConfig): readonly string[] {
  const vin = inventoryVin(card.vin, card.year);
  const stock = config.parseStock(card.stock);

  return [...(vin !== null ? [`vin:${vin}`] : []), ...(stock !== null ? [`stock:${stock}`] : [])];
}

function unpackHashSet(packed: string): Set<string> {
  const set = new Set<string>();

  for (let i = 0; i + CARD_HASH_LEN <= packed.length; i += CARD_HASH_LEN) {
    set.add(packed.slice(i, i + CARD_HASH_LEN));
  }

  return set;
}

function packHashSet(set: ReadonlySet<string>): string {
  return [...set].join("");
}

function unpackBindings(packed: string): Map<string, string> {
  const map = new Map<string, string>();

  for (let i = 0; i + BINDING_ENTRY_LEN <= packed.length; i += BINDING_ENTRY_LEN) {
    map.set(
      packed.slice(i, i + CARD_HASH_LEN),
      packed.slice(i + CARD_HASH_LEN, i + BINDING_ENTRY_LEN),
    );
  }

  return map;
}

function packBindings(map: ReadonlyMap<string, string>): string {
  let out = "";

  for (const [key, val] of map) out += key + val;

  return out;
}

function bindCardIdentity(
  card: UrgCardRow,
  config: UrgPaginatedCardsConfig,
  vinBindings: Map<string, string>,
  stockBindings: Map<string, string>,
  label: string,
): void {
  const vin = inventoryVin(card.vin, card.year);
  const stock = config.parseStock(card.stock);
  const identity = cardIdentityBindingHash(card);

  if (stock !== null) {
    const stockKey = urgCompactHash64(stock);
    const existing = stockBindings.get(stockKey);

    if (existing !== undefined && existing !== identity) {
      throw new Error(
        `${label} native stock "${stock}" has conflicting required identity or physical yard.`,
      );
    }

    stockBindings.set(stockKey, identity);
  }

  if (vin !== null) {
    const vinKey = urgCompactHash64(vin);
    const existing = vinBindings.get(vinKey);

    if (existing !== undefined && existing !== identity) {
      throw new Error(
        `${label} native VIN "${vin}" has conflicting required identity or physical yard.`,
      );
    }

    vinBindings.set(vinKey, identity);
  }
}

function parseCardPagination(
  cleanHtml: string,
  expectedPage: number,
  maxPages: number,
  parsePageUrl: (raw: string) => { readonly page: number; readonly canonicalUrl: string } | null,
  label: string,
): UrgPaginationResult {
  const groups = [...cleanHtml.matchAll(/(<ul\b[^>]*>)([\s\S]*?)<\/ul\s*>/giu)].filter((m) =>
    hasUrgClass(m[1] ?? "", "pagination"),
  );

  if (groups.length === 0) {
    throw new Error(`${label} explicit pagination list is missing.`);
  }

  let firstSig: string | null = null;
  let lastPage = 0;
  let nextUrl: string | null = null;

  for (const group of groups) {
    const items = [...(group[2] ?? "").matchAll(/(<li\b[^>]*>)([\s\S]*?)<\/li\s*>/giu)];

    const links = items.flatMap((li) =>
      [...(li[2] ?? "").matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a\s*>/giu)].map((a) => {
        const href = readUrgDecodedAttr(a[1] ?? "", "href", { strict: false });
        const parsed = href !== null ? parsePageUrl(href) : null;

        if (parsed === null) {
          throw new Error(`${label} pagination has a foreign or filtered URL.`);
        }

        return {
          url: parsed.canonicalUrl,
          label: readUrgText(a[2] ?? "", { strict: false }),
          active: hasUrgClass(li[1] ?? "", "active"),
          number: parsed.page,
        };
      }),
    );

    const active = links.filter((l) => l.active);
    const maxNum = links.reduce((acc, l) => Math.max(acc, l.number), 0);
    const next = links.filter((l) => l.label === "Next \u00bb");
    const prev = links.filter((l) => l.label === "\u00ab Previous");

    if (
      active.length !== 1 ||
      active[0]?.number !== expectedPage ||
      active[0]?.label !== String(expectedPage) ||
      maxNum < expectedPage ||
      maxNum > maxPages ||
      (expectedPage < maxNum
        ? next.length !== 1 || next[0]?.number !== expectedPage + 1
        : next.length !== 0) ||
      (expectedPage > 1
        ? prev.length !== 1 || prev[0]?.number !== expectedPage - 1
        : prev.length !== 0) ||
      links.some((l) => !["Next \u00bb", "\u00ab Previous", String(l.number)].includes(l.label))
    ) {
      throw new Error(`${label} current page, continuation, or terminal controls changed.`);
    }

    const sig = JSON.stringify(links);

    if (firstSig !== null && firstSig !== sig) {
      throw new Error(`${label} duplicated pagination controls disagree.`);
    }

    firstSig = sig;
    lastPage = maxNum;
    nextUrl = next[0]?.url ?? null;
  }

  return { lastPage, nextUrl };
}

function parseCardMakes(cleanHtml: string, label: string): readonly string[] {
  const options = parseUrgSelectByClass(cleanHtml, "upullsimpleMake", label, false);
  const selected = options.filter((o) => o.selected);
  const effective = selected[0] ?? options[0];

  const unfiltered =
    effective?.value === "ANY" ||
    (effective?.value === null && effective.label === "Choose Make...");

  if (
    !unfiltered ||
    selected.length > 1 ||
    selected.some((o) => o.value !== "ANY") ||
    options.some((o) => o.value !== null && o.value !== o.label) ||
    !options.some((o) => o.value === "ANY")
  ) {
    throw new Error(`${label} make selector has a narrowed or changed scope.`);
  }

  return options.map((o) => o.label).filter((v) => v !== "ANY" && v !== "Choose Make...");
}

function parseCardDivs(
  cleanHtml: string,
  makes: readonly string[],
  config: UrgPaginatedCardsConfig,
  label: string,
): readonly UrgCardRow[] {
  const cards = extractUrgBalancedDivs(cleanHtml, "card-price", label);
  const detailsCount = extractUrgBalancedDivs(cleanHtml, "car-details-uPull", label).length;

  if (detailsCount !== cards.length) {
    throw new Error(`${label} unmatched donor card detail containers.`);
  }

  const yardCodeByLabel = new Map(config.yards.map((y) => [y.locationLabel, y.code] as const));
  const makesByLen = [...makes].sort((a, b) => b.length - a.length);

  const allowedKeys = new Set([
    "Stock",
    "Year",
    "Make/Model",
    "Vin",
    "Location",
    "Row",
    "Set Date",
  ]);

  const seenCardIds = new Set<string>();

  return cards.map((card): UrgCardRow => {
    const details = extractUrgBalancedDivs(card.body, "car-details-uPull", label);
    const body = details[0]?.body;

    if (details.length !== 1 || body === undefined) {
      throw new Error(`${label} card has missing or repeated donor details.`);
    }

    const fields = new Map<string, string>();

    for (const m of body.matchAll(/<b\b[^>]*>([\s\S]*?)<\/b\s*>/giu)) {
      const key = readUrgText(m[1] ?? "", { strict: false }).replace(/[ :]+$/gu, "");
      const tail = body.slice(m.index + m[0].length);
      const valMatch = /^([^<]*)<br\s*\/?>/iu.exec(tail);

      if (!allowedKeys.has(key) || fields.has(key) || valMatch?.[1] === undefined) {
        throw new Error(`${label} donor field contract is malformed or duplicated.`);
      }

      fields.set(key, readUrgText(valMatch[1], { strict: false }));
    }

    if (!["Year", "Make/Model", "Vin", "Location"].every((k) => fields.has(k))) {
      throw new Error(`${label} donor required field label is missing.`);
    }

    const location = fields.get("Location") ?? "";
    const yardCode = yardCodeByLabel.get(location);

    if (yardCode === undefined) {
      throw new Error(`${label} donor has unknown physical yard "${location}".`);
    }

    const stock = fields.get("Stock") ?? "";
    const cardId = readUrgHtmlAttribute(card.tag, "id");

    if (config.parseStock(stock) !== null && stock !== cardId) {
      throw new Error(`${label} stock/card binding changed.`);
    }

    if (cardId !== null && cardId.length > 0) {
      if (seenCardIds.has(cardId)) {
        throw new Error(`${label} repeated card id "${cardId}" within one page.`);
      }

      seenCardIds.add(cardId);
    }

    const combined = fields.get("Make/Model") ?? "";

    const make =
      makesByLen.find((mk) => combined.startsWith(`${mk} `)) ??
      (combined.includes(" ") ? (combined.split(" ")[0] ?? "") : combined);

    const model = combined.slice(make.length).trim();

    let imageUrl: string | null = null;

    for (const imgDiv of extractUrgBalancedDivs(card.body, "card-img", label)) {
      if (readUrgHtmlAttribute(imgDiv.tag, "data-vstock-no") !== stock) continue;

      for (const [aTag] of imgDiv.body.matchAll(/<a\b[^>]*>/giu)) {
        if (readUrgHtmlAttribute(aTag, "data-lightbox") !== stock) continue;
        const rawHref = readUrgHtmlAttribute(aTag, "href");

        const resolved =
          rawHref === null
            ? null
            : (URL.parse(decodeUrgHtmlEntities(rawHref, { strict: false }), config.origin)?.href ??
              null);

        imageUrl = config.parsePhoto(resolved, yardCode, config.parseStock(stock));
      }
    }

    return {
      cardId,
      stock,
      year: fields.get("Year") ?? "",
      make,
      model,
      vin: fields.get("Vin") ?? "",
      yardCode,
      row: fields.get("Row") ?? "",
      setDate: fields.get("Set Date") ?? "",
      imageUrl,
    };
  });
}

function terminalUnsetProcessingStart(
  records: readonly UrgCardRow[],
  prevPageLastDate: string | null,
): number {
  if (records.length === 0) return 0;
  const tailDate = records[records.length - 1]?.setDate ?? "";
  let tailStart = records.length;

  while (tailStart > 0) {
    const candidate = records[tailStart - 1];

    if (
      candidate === undefined ||
      candidate.row.trim().toUpperCase() !== "PROCESSING" ||
      candidate.setDate !== tailDate
    ) {
      break;
    }

    tailStart -= 1;
  }

  if (tailStart === records.length) return records.length;

  const predecessorDate =
    tailStart > 0 ? (records[tailStart - 1]?.setDate ?? null) : prevPageLastDate;

  if (predecessorDate === null || tailDate <= predecessorDate) return records.length;

  return tailStart;
}

function mergeSamePageCardRows(
  rows: readonly UrgEmittedCardRow[],
  fallbackDetailsUrl: string,
  label: string,
): readonly UrgEmittedCardRow[] {
  const out: UrgEmittedCardRow[] = [];
  const indexByVin = new Map<string, number>();

  for (const row of rows) {
    const vin = inventoryVin(row.vin, row.year);

    if (vin === null) {
      out.push(row);
      continue;
    }

    const existingIdx = indexByVin.get(vin);

    if (existingIdx === undefined) {
      indexByVin.set(vin, out.length);
      out.push(row);
      continue;
    }

    const prev = out[existingIdx];

    if (prev === undefined) continue;

    if (
      prev.year !== row.year ||
      normalizeCanonicalMake(prev.make).toUpperCase() !==
        normalizeCanonicalMake(row.make).toUpperCase() ||
      prev.model.trim().toUpperCase() !== row.model.trim().toUpperCase() ||
      prev.yardCode !== row.yardCode
    ) {
      throw new Error(`${label} repeated VIN ${vin} has conflicting required identity or yard.`);
    }

    out[existingIdx] = {
      ...prev,
      stock: prev.stock === row.stock ? prev.stock : null,
      imageUrl: prev.imageUrl === row.imageUrl ? prev.imageUrl : null,
      setDate: prev.setDate === row.setDate ? prev.setDate : "",
      row: prev.row === row.row ? prev.row : null,
      detailsUrl: prev.stock === row.stock ? prev.detailsUrl : fallbackDetailsUrl,
    };
  }

  return out;
}

export function createUrgPaginatedCardsSource(
  config: UrgPaginatedCardsConfig,
): SourceDefinition<UrgEmittedCardRow, UrgPaginatedCardsState> {
  const yards = config.yards.map((s) => buildUrgYardDefinition(config.source, s));
  const specByCode = new Map(config.yards.map((s) => [s.code, s] as const));
  const yardCodes = config.yards.map((s) => s.code);

  const makeSearchPageReq = (date: string, step: PendingCardSearchStep): PageRequest =>
    buildUrgPageRequest({
      key: `${config.source}:search:${date}:${step.id}:${step.make}`,
      kind: "directory",
      url: config.searchUrl(date, step.id, step.make),
    });

  const nextPendingSearchReq = (ties: readonly PendingCardTie[]): readonly PageRequest[] => {
    for (const tie of ties) {
      const step = tie.pending[0];

      if (step !== undefined) return [makeSearchPageReq(tie.date, step)];
    }

    return [];
  };

  const makeClosingReReadReqs = (lastPage: number | null): readonly PageRequest[] => {
    if (config.closingAnchorReRead !== true || lastPage === null || lastPage < 1) return [];

    return [...new Set([1, Math.min(2, lastPage), lastPage])].map((p) =>
      buildUrgPageRequest({
        key: `${config.source}:closing:page:${p}`,
        kind: "config-guard",
        url: config.catalogPageUrl(p),
      }),
    );
  };

  const toEmittedCard = (card: UrgCardRow, baseDetailsUrl: string): UrgEmittedCardRow => ({
    yardCode: card.yardCode,
    cardId: card.cardId,
    stock: config.parseStock(card.stock),
    year: card.year,
    make: card.make,
    model: card.model,
    vin: card.vin,
    row: config.parseRow(card.row),
    setDate: card.setDate,
    imageUrl: card.imageUrl,
    detailsUrl: baseDetailsUrl + (card.cardId ? `#${encodeURIComponent(card.cardId)}` : ""),
  });

  // Resetting tie state and returning `transient-empty` holds every yard on
  // mid-crawl drift or structural failure so runner.ts packs a fresh page-1
  // cursor instead of wedging subsequent attempts on stale tie state.
  const holdAndResetOnDrift = (
    reason: string,
  ): ReadOutcome<UrgEmittedCardRow, UrgPaginatedCardsState> => ({
    empty: { kind: "transient-empty", reason },
    state: INITIAL_PAGINATED_CARDS_STATE,
  });

  const readValidated = (
    page: PageRequest,
    body: PageBody,
    state: UrgPaginatedCardsState,
  ): ReadOutcome<UrgEmittedCardRow, UrgPaginatedCardsState> => {
    const raw = PageBody.readText(body);
    const clean = assertCompleteUrgHtml(raw, `${config.source}:${page.key}`);
    const closingPrefix = `${config.source}:closing:page:`;

    if (page.key.startsWith(closingPrefix)) {
      const pageNum = Number(page.key.slice(closingPrefix.length));
      const label = `${config.source} closing page ${pageNum}`;

      if (!Number.isSafeInteger(pageNum) || pageNum < 1 || pageNum > config.maxPages) {
        return holdAndResetOnDrift(`${label} invalid closing page number.`);
      }

      config.verifyOwnerAndScope(clean, raw, "", "ANY", "ANY");

      const paging = parseCardPagination(
        clean,
        pageNum,
        config.maxPages,
        config.parseCatalogPageUrl,
        label,
      );

      const makes = parseCardMakes(clean, label);
      const cards = parseCardDivs(clean, makes, config, label);

      const anchorFp = urgFingerprint(
        JSON.stringify([paging.lastPage, ...cards.map(cardIdentityKey)]),
      );

      if (
        state.lastPage === null ||
        paging.lastPage !== state.lastPage ||
        state.closingAnchors[String(pageNum)] !== anchorFp
      ) {
        return holdAndResetOnDrift(
          `${label} drifted from opening catalog snapshot; completeness unproven.`,
        );
      }

      return { state };
    }

    const searchPrefix = `${config.source}:search:`;

    if (page.key.startsWith(searchPrefix)) {
      const parts = page.key.slice(searchPrefix.length).split(":");
      const date = parts[0] ?? "";
      const id = parts[1] ?? "";
      const make = parts.slice(2).join(":");
      const label = `${config.source} search ${date} ${id} ${make}`;
      const tieIndex = state.pendingTies.findIndex((t) => t.date === date);
      const tie = state.pendingTies[tieIndex];
      const expectedStep = tie?.pending[0];

      if (
        tie === undefined ||
        expectedStep === undefined ||
        expectedStep.id !== id ||
        expectedStep.make !== make
      ) {
        return holdAndResetOnDrift(`${label} does not match next pending tie recovery step.`);
      }

      const isEmpty = config.verifyOwnerAndScope(clean, raw, date, id, make);
      const makes = parseCardMakes(clean, label);
      const restSteps = tie.pending.slice(1);
      let cards: readonly UrgCardRow[] = [];
      let capped = false;

      if (isEmpty) {
        const foundCards = extractUrgBalancedDivs(clean, "card-price", label);

        if (
          foundCards.length > 0 ||
          [...clean.matchAll(/<ul\b[^>]*>/giu)].some(([t]) => hasUrgClass(t, "pagination"))
        ) {
          return holdAndResetOnDrift(
            `${label} reported no results but listed cards or pagination.`,
          );
        }
      } else {
        const toolbars = extractUrgBalancedDivs(clean, "iis-upull-toolbar-pagination", label);

        if (
          toolbars.length === 0 ||
          toolbars.some((t) => t.body.trim().length > 0) ||
          [...clean.matchAll(/<ul\b[^>]*>/giu)].some(([t]) => hasUrgClass(t, "pagination"))
        ) {
          return holdAndResetOnDrift(`${label} published pagination on a Set Date search.`);
        }

        const allCards = parseCardDivs(clean, makes, config, label);

        if (allCards.length < 1 || allCards.length > config.pageSize) {
          return holdAndResetOnDrift(
            `${label} returned ${allCards.length} cards (expected 1..${config.pageSize}).`,
          );
        }

        if (allCards.some((c) => c.setDate !== date)) {
          return holdAndResetOnDrift(`${label} returned cards set on another date.`);
        }

        if (id !== "ANY" && allCards.some((c) => c.yardCode !== id)) {
          return holdAndResetOnDrift(`${label} returned cards outside yard ${id}.`);
        }

        const allowedMakes = make === "ANY" ? null : config.makeGroup(make);

        if (allowedMakes !== null && allCards.some((c) => !allowedMakes.includes(c.make))) {
          return holdAndResetOnDrift(`${label} ignored selected make "${make}".`);
        }

        capped = allCards.length === config.pageSize;
        cards = make === "ANY" ? allCards : allCards.filter((c) => c.make === make);
      }

      const known = new Set([...tie.shownKeys, ...tie.hiddenKeys]);
      const shownIdSet = new Set(tie.shownIdentifiers);
      const seenCards = unpackHashSet(state.seenCardFps);
      const vinBindings = unpackBindings(state.vinBindings);
      const stockBindings = unpackBindings(state.stockBindings);
      const onPage = new Set<string>();
      const newlyFoundCards: UrgCardRow[] = [];
      const newHiddenKeys: string[] = [];

      for (const c of cards) {
        const key = cardIdentityKey(c);

        if (onPage.has(key)) {
          return holdAndResetOnDrift(`${label} listed duplicate card "${c.stock}".`);
        }

        onPage.add(key);

        if (known.has(key)) continue;

        const keyFp = urgCompactHash64(key);

        if (seenCards.has(keyFp)) {
          return holdAndResetOnDrift(
            `${label} recovered donor "${c.stock}" was already shown on a catalog page.`,
          );
        }

        if (cardIdentifiers(c, config).some((token) => shownIdSet.has(token))) {
          return holdAndResetOnDrift(
            `${label} recovered donor "${c.stock || "without stock"}" for ${date} reuses a VIN or stock already shown for ${date} under another card.`,
          );
        }

        bindCardIdentity(c, config, vinBindings, stockBindings, label);
        seenCards.add(keyFp);
        known.add(key);
        newlyFoundCards.push(c);
        newHiddenKeys.push(key);
      }

      const allHiddenKeys = [...tie.hiddenKeys, ...newHiddenKeys];

      if (allHiddenKeys.length > tie.slots) {
        return holdAndResetOnDrift(
          `${label} found ${allHiddenKeys.length} hidden donors, exceeding ${tie.slots} repeated slots.`,
        );
      }

      let nextPending: readonly PendingCardSearchStep[] = restSteps;

      if (allHiddenKeys.length === tie.slots) {
        nextPending = [];
      } else if (capped) {
        if (make !== "ANY") {
          return holdAndResetOnDrift(
            `${label} returned ${config.pageSize} cards on narrowest make split; completeness unproven.`,
          );
        }

        if (id === "ANY") {
          nextPending = [...restSteps, ...yardCodes.map((yc) => ({ id: yc, make: "ANY" }))];
        } else {
          if (
            makes.length === 0 ||
            makes.length > URG_MAX_MAKES ||
            new Set(makes).size !== makes.length ||
            makes.some((mk) => !config.makePattern.test(mk))
          ) {
            return holdAndResetOnDrift(`${label} invalid make selector for capped yard split.`);
          }

          const countsByMake = new Map<string, number>();

          for (const c of cards) {
            countsByMake.set(c.make, (countsByMake.get(c.make) ?? 0) + 1);
          }

          const orderedMakes = makes
            .map((mk, order) => ({ mk, order, count: countsByMake.get(mk) ?? 0 }))
            .sort((a, b) => b.count - a.count || a.order - b.order)
            .map((x) => x.mk);

          nextPending = [...restSteps, ...orderedMakes.map((mk) => ({ id, make: mk }))];
        }
      }

      if (nextPending.length === 0 && allHiddenKeys.length < tie.slots) {
        return holdAndResetOnDrift(
          `${label} exhausted tie searches with ${allHiddenKeys.length}/${tie.slots} hidden donors.`,
        );
      }

      const nextTies =
        nextPending.length === 0
          ? state.pendingTies.filter((_, idx) => idx !== tieIndex)
          : state.pendingTies.map((t, idx) =>
              idx === tieIndex ? { ...t, hiddenKeys: allHiddenKeys, pending: nextPending } : t,
            );

      const baseDetailsUrl = config.searchUrl(date, id, make);

      const merged = mergeSamePageCardRows(
        newlyFoundCards.map((c) => toEmittedCard(c, baseDetailsUrl)),
        config.fallbackMergedDetailsUrl,
        label,
      );

      const cars: RawRowObservation<UrgEmittedCardRow>[] = merged.map((r, idx) => ({
        yardCode: r.yardCode,
        identityKey: inventoryVin(r.vin, r.year) ?? `${r.stock ?? "hidden"}-${idx}`,
        row: r,
      }));

      const searchNext = nextPendingSearchReq(nextTies);
      const next = searchNext.length > 0 ? searchNext : makeClosingReReadReqs(state.lastPage);

      return {
        cars,
        next: next.length > 0 ? next : undefined,
        state: {
          ...state,
          seenCardFps: nextTies.length > 0 ? packHashSet(seenCards) : "",
          vinBindings: nextTies.length > 0 ? packBindings(vinBindings) : "",
          stockBindings: nextTies.length > 0 ? packBindings(stockBindings) : "",
          pendingTies: nextTies,
        },
      };
    }

    const pageNum = Number(page.key.slice(`${config.source}:page:`.length));
    const label = `${config.source} page ${pageNum}`;

    if (!Number.isSafeInteger(pageNum) || pageNum < 1 || pageNum > config.maxPages) {
      return holdAndResetOnDrift(`${label} invalid catalog page number.`);
    }

    config.verifyOwnerAndScope(clean, raw, "", "ANY", "ANY");

    const paging = parseCardPagination(
      clean,
      pageNum,
      config.maxPages,
      config.parseCatalogPageUrl,
      label,
    );

    if (state.lastPage !== null && state.lastPage !== paging.lastPage) {
      return holdAndResetOnDrift(
        `${label} published terminal page drifted from ${state.lastPage} to ${paging.lastPage}.`,
      );
    }

    const makes = parseCardMakes(clean, label);
    const cards = parseCardDivs(clean, makes, config, label);

    if (
      cards.length < 1 ||
      cards.length > config.pageSize ||
      (pageNum < paging.lastPage && cards.length !== config.pageSize)
    ) {
      return holdAndResetOnDrift(
        `${label} returned ${cards.length} cards (expected ${pageNum < paging.lastPage ? config.pageSize : `1..${config.pageSize}`}).`,
      );
    }

    const pageFp = urgFingerprint(JSON.stringify(cards.map(cardIdentityKey)));

    if (state.pageFingerprints.includes(pageFp)) {
      return holdAndResetOnDrift(`${label} repeated an earlier page.`);
    }

    const isTerminal = paging.nextUrl === null;

    const tailStart = isTerminal
      ? terminalUnsetProcessingStart(cards, state.lastDate)
      : cards.length;

    const onPage = new Set<string>();
    const seenCards = unpackHashSet(state.seenCardFps);
    const vinBindings = unpackBindings(state.vinBindings);
    const stockBindings = unpackBindings(state.stockBindings);
    let lastDate = state.lastDate;
    let ordered = state.ordered;
    let curDate = state.currentDate;
    let curKeys = [...state.currentDateKeys];
    let curIdentifiers = [...state.currentDateIdentifiers];
    let curRepeats = state.currentDateRepeats;
    const ties = [...state.pendingTies];
    let hasRepeats = ties.length > 0 || curRepeats > 0;
    const baseDetailsUrl = config.catalogPageUrl(pageNum);
    const pageRows: UrgEmittedCardRow[] = [];

    const flushTieIfRepeated = () => {
      if (curDate !== null && curRepeats > 0) {
        const totalExpected = curKeys.length + curRepeats;

        const initialSteps: readonly PendingCardSearchStep[] =
          totalExpected < config.pageSize
            ? [{ id: "ANY", make: "ANY" }]
            : yardCodes.map((yc) => ({ id: yc, make: "ANY" }));

        ties.push({
          date: curDate,
          slots: curRepeats,
          shownKeys: curKeys,
          shownIdentifiers: [...new Set(curIdentifiers)],
          hiddenKeys: [],
          pending: initialSteps,
        });
      }
    };

    for (let i = 0; i < cards.length; i += 1) {
      const rawCard = cards[i];

      if (rawCard === undefined) continue;
      const isUnsetTail = isTerminal && i >= tailStart;
      const key = cardIdentityKey(rawCard);
      const keyFp = urgCompactHash64(key);

      if (onPage.has(key)) {
        return holdAndResetOnDrift(
          `${label} lists duplicate card "${rawCard.stock}" (${rawCard.setDate}).`,
        );
      }

      onPage.add(key);
      bindCardIdentity(rawCard, config, vinBindings, stockBindings, label);

      if (!isUnsetTail) {
        if (lastDate !== null && rawCard.setDate > lastDate) {
          ordered = false;
        }

        lastDate = rawCard.setDate;
      }

      if (seenCards.has(keyFp)) {
        hasRepeats = true;

        if (isUnsetTail) {
          ordered = false;
        }

        if (!ordered || curDate !== rawCard.setDate) {
          return holdAndResetOnDrift(
            `${label} repeats donors across pages but is no longer ordered by Set Date.`,
          );
        }

        curRepeats += 1;
        continue;
      }

      seenCards.add(keyFp);

      if (!isUnsetTail) {
        if (curDate !== rawCard.setDate) {
          flushTieIfRepeated();
          curDate = rawCard.setDate;
          curKeys = [];
          curIdentifiers = [];
          curRepeats = 0;
        }

        curKeys.push(key);
        curIdentifiers.push(...cardIdentifiers(rawCard, config));
      }

      if (!ordered && hasRepeats) {
        return holdAndResetOnDrift(
          `${label} repeats donors across pages but is no longer ordered by Set Date.`,
        );
      }

      const effectiveCard = isUnsetTail ? { ...rawCard, setDate: "" } : rawCard;
      pageRows.push(toEmittedCard(effectiveCard, baseDetailsUrl));
    }

    if (isTerminal) {
      flushTieIfRepeated();

      if ((ties.length > 0 || hasRepeats) && !ordered) {
        return holdAndResetOnDrift(
          `${label} repeats donors across pages but is no longer ordered by Set Date.`,
        );
      }

      if (ties.length > MAX_URG_TIE_SEARCHES) {
        return holdAndResetOnDrift(`${label} exceeded max Set Date ties (${ties.length}).`);
      }
    }

    const closingAnchors =
      pageNum === 1 || pageNum === 2 || isTerminal
        ? {
            ...state.closingAnchors,
            [String(pageNum)]: urgFingerprint(
              JSON.stringify([paging.lastPage, ...cards.map(cardIdentityKey)]),
            ),
          }
        : state.closingAnchors;

    const merged = mergeSamePageCardRows(pageRows, config.fallbackMergedDetailsUrl, label);

    const cars: RawRowObservation<UrgEmittedCardRow>[] = merged.map((r, idx) => ({
      yardCode: r.yardCode,
      identityKey: inventoryVin(r.vin, r.year) ?? `${r.stock ?? "card"}-${pageNum}-${idx}`,
      row: r,
    }));

    const retainCrawlSets = !isTerminal || ties.length > 0;

    const nextState: UrgPaginatedCardsState = {
      lastPage: paging.lastPage,
      pageFingerprints: [...state.pageFingerprints, pageFp],
      seenCardFps: retainCrawlSets ? packHashSet(seenCards) : "",
      vinBindings: retainCrawlSets ? packBindings(vinBindings) : "",
      stockBindings: retainCrawlSets ? packBindings(stockBindings) : "",
      closingAnchors,
      lastDate: isTerminal ? null : lastDate,
      ordered,
      currentDate: isTerminal ? null : curDate,
      currentDateKeys: isTerminal ? [] : curKeys,
      currentDateIdentifiers: isTerminal ? [] : curIdentifiers,
      currentDateRepeats: isTerminal ? 0 : curRepeats,
      pendingTies: ties,
    };

    const next: readonly PageRequest[] =
      paging.nextUrl !== null
        ? [
            buildUrgPageRequest({
              key: `${config.source}:page:${pageNum + 1}`,
              kind: "listing",
              url: paging.nextUrl,
            }),
          ]
        : ties.length > 0
          ? nextPendingSearchReq(ties)
          : makeClosingReReadReqs(paging.lastPage);

    return {
      cars,
      next: next.length > 0 ? next : undefined,
      state: nextState,
    };
  };

  return {
    source: config.source,
    yards: { kind: "static", yards },
    site: buildUrgSiteConfig(config.origin, config.limitsPreset, {
      enforceTenPercentNotReadCap: true,
    }),
    start: () => ({
      pages: [
        buildUrgPageRequest({
          key: `${config.source}:page:1`,
          kind: "listing",
          url: config.catalogPageUrl(1),
        }),
      ],
      initialState: INITIAL_PAGINATED_CARDS_STATE,
    }),
    read(page, body, { state }): ReadOutcome<UrgEmittedCardRow, UrgPaginatedCardsState> {
      try {
        const outcome = readValidated(page, body, state);

        return page.key === `${config.source}:page:1`
          ? {
              ...outcome,
              contacts: config.yards.flatMap((y) =>
                pageContacts(y.code, PageBody.readText(body), config.contactFields),
              ),
            }
          : outcome;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);

        return holdAndResetOnDrift(message);
      }
    },
    toVehicle(r, yardDef) {
      const vin = inventoryVin(r.vin, r.year);
      const yearNum = /^\d{4}$/u.test(r.year) ? Number(r.year) : null;
      const make = normalizeCanonicalMake(r.make);
      const model = r.model.trim();

      if (
        vin === null ||
        yearNum === null ||
        yearNum < 1886 ||
        yearNum > 2100 ||
        !config.isUsableText(make) ||
        !config.isUsableText(model)
      ) {
        return VehicleResult.rejected("Incomplete required card donor fields.", vin ?? undefined, {
          stockNumber: r.stock,
          partialVin: r.vin || null,
          year: yearNum,
          make: make || null,
          model: model || null,
        });
      }

      const fallbackYard = specByCode.get(yardDef.code);

      return VehicleResult.accepted({
        source: config.source,
        vin,
        year: yearNum,
        make,
        model,
        color: null,
        stockNumber: r.stock,
        imageUrl: r.imageUrl,
        availableDate: parseUrgDate(r.setDate, "iso"),
        locationCode: yardDef.code,
        locationName: yardDef.name,
        locationCity: yardDef.city,
        state: yardDef.stateName,
        stateAbbr: yardDef.state,
        lat: yardDef.lat ?? fallbackYard?.lat ?? 0,
        lng: yardDef.lng ?? fallbackYard?.lng ?? 0,
        section: null,
        row: r.row,
        space: null,
        detailsUrl: r.detailsUrl,
        partsUrl: null,
        pricesUrl: null,
        engine: null,
        trim: null,
        transmission: null,
      });
    },
  };
}
