import * as Engine from "../engine/public.ts";
import {
  assertCompleteHtmlDocument,
  htmlAttribute,
  plainHtmlText,
} from "../platforms/html-scrape.ts";

const ORIGIN = "https://kodakauto.co";
const HOME_URL = `${ORIGIN}/`;
const INVENTORY_URL = `${ORIGIN}/pull-a-part`;
const CODE = "strawberry-plains";
const MAX_DONORS = 200;

const YARD: Engine.YardDefinition = {
  code: CODE,
  name: "Kodak Auto Inc / American Auto Sales & Parts",
  operator: "Kodak Auto Inc",
  address: "647 Asheville Hwy",
  city: "Strawberry Plains",
  state: "TN",
  stateName: "Tennessee",
  postalCode: "37871",
  lat: 36.0198225,
  lng: -83.6432872,
  websiteUrl: HOME_URL,
  phone: "865-401-2898",
  email: null,
  service: Engine.YardService.resolve("kodak", CODE),
  initialMinimumCount: 12,
};

export interface KodakRow {
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly vin: string;
  readonly color: string | null;
  readonly engine: string | null;
  readonly imageUrl: string | null;
}

const strictText = (raw: string) => plainHtmlText(raw, { strict: true });
const preserveText = (raw: string) => plainHtmlText(raw, { strict: false });
const hasUnresolvedEntity = (v: string) => /&(?:#[^;\s]*|[a-z]+);/iu.test(v);

function verifyDocument(raw: string, expectedUrl: string): string {
  if (/<title>\s*(?:just a moment|access denied)|cf-chl-|challenge-platform/iu.test(raw)) {
    throw new Error("Kodak returned an access challenge.");
  }

  const html = assertCompleteHtmlDocument(raw, `Kodak ${expectedUrl}`);

  const canonicals = [...html.matchAll(/<link\b[^>]*>/giu)].filter((m) =>
    htmlAttribute(m[0], "rel")?.split(/\s+/u).includes("canonical"),
  );

  if (
    canonicals.length !== 1 ||
    htmlAttribute(canonicals[0]?.[0] ?? "", "href") !== expectedUrl ||
    !preserveText(html).includes("Kodak Auto Inc") ||
    !/<a\b[^>]*href=["']tel:8654012898["']/iu.test(html)
  ) {
    throw new Error("Kodak canonical URL, provider name, or native phone changed.");
  }

  if (
    [...html.matchAll(/<link\b[^>]*>/giu)].some((m) =>
      htmlAttribute(m[0], "rel")
        ?.toLowerCase()
        .split(/\s+/u)
        .some((rel) => rel === "next" || rel === "last"),
    )
  ) {
    throw new Error("Kodak published an unread continuation link.");
  }

  for (const m of html.matchAll(/<(a|button)\b([^>]*)>([\s\S]*?)<\/\1\s*>/giu)) {
    const tag = `<${m[1] ?? "a"}${m[2] ?? ""}>`;
    const label = preserveText(m[3] ?? "");
    const href = htmlAttribute(tag, "href");
    const url = href === null ? null : URL.parse(strictText(href), expectedUrl);
    const rel = htmlAttribute(tag, "rel")?.toLowerCase().split(/\s+/u) ?? [];

    const continuation =
      rel.some((v) => v === "next" || v === "last") ||
      /^(?:next|previous|last|load more|show more)(?: page)?$/iu.test(label) ||
      (url !== null &&
        [...url.searchParams.keys()].some((k) =>
          /^(?:page|paged|pagenum|offset|cursor)$/iu.test(k),
        ));

    const inventoryLink = /inventor|arrival|pull-a-part|vehicle/iu.test(`${href ?? ""} ${label}`);

    if (continuation || (inventoryLink && url?.href !== INVENTORY_URL)) {
      throw new Error("Kodak published an unread donor or continuation control.");
    }
  }

  if (/<iframe\b/iu.test(html)) {
    throw new Error("Kodak gained an embedded inventory iframe.");
  }

  return html;
}

function parseKodakImage(raw: string | null): string | null {
  if (raw === null) return null;
  const url = URL.parse(raw, ORIGIN);

  return url !== null &&
    url.origin === "https://img1.wsimg.com" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    url.pathname.startsWith("/isteam/ip/874ec5a1-37b8-4882-b105-804723817fcf/")
    ? url.href
    : null;
}

function parseInventory(raw: string) {
  const html = verifyDocument(raw, INVENTORY_URL);

  if (/<form\b/iu.test(html)) {
    throw new Error("Kodak inventory gained a form outside its finite roster.");
  }

  const headings = [
    ...html.matchAll(
      /<h2\b[^>]*data-aid=["']MENU_SECTION_TITLE_RENDERED["'][^>]*>([\s\S]*?)<\/h2>/giu,
    ),
  ];

  if (headings.length !== 1 || strictText(headings[0]?.[1] ?? "") !== "Inventory List") {
    throw new Error("Kodak native Inventory List scope changed.");
  }

  const groups = new Map<string, Map<string, string>>();
  const matched = new Set<string>();

  for (const m of html.matchAll(
    /<([a-z][\w-]*)\b[^>]*\bdata-aid=["'](MENU_SECTION\d+_ITEM\d+_(TITLE|DESC|PRICE|IMAGE))["'][^>]*>/giu,
  )) {
    const aid = m[2] ?? "";

    if (matched.has(aid)) throw new Error(`Kodak donor field ID duplicated: ${aid}.`);
    matched.add(aid);
    const suffix = m[3] ?? "";
    const item = aid.slice(0, -(suffix.length + 1));
    const tagName = m[1] ?? "";
    const idx = m.index ?? 0;
    const after = html.slice(idx + m[0].length);
    const end = new RegExp(`</${tagName}\\s*>`, "iu").exec(after);

    if (suffix !== "IMAGE" && end === null) throw new Error(`Kodak donor field unclosed: ${aid}.`);
    const content = suffix === "IMAGE" ? m[0] : after.slice(0, end?.index ?? 0);

    if (suffix === "TITLE" && /<\/?(?:h[1-6]|div|img|p)\b/iu.test(content)) {
      throw new Error("Kodak donor title crosses another card field.");
    }

    if (suffix === "DESC" && /<div\b/iu.test(content)) {
      throw new Error("Kodak donor description grammar changed.");
    }

    const group = groups.get(item) ?? new Map<string, string>();
    group.set(suffix, content);
    groups.set(item, group);
  }

  if (groups.size === 0 || groups.size > MAX_DONORS) {
    throw new Error("Kodak native donor roster is empty or exceeds 200 cards.");
  }

  const parsedCards: {
    readonly title: string;
    readonly fields: Readonly<Record<string, string>>;
    readonly photo: string | null;
  }[] = [];

  let vinLabels = 0;

  for (const [item, group] of groups) {
    if (!group.has("TITLE") && !group.has("DESC")) {
      throw new Error(`Kodak orphan optional donor field: ${item}.`);
    }

    const fields: Record<string, string> = {};
    const seenLabels = new Set<string>();
    const desc = group.get("DESC") ?? "";

    for (const m of desc.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p\s*>/giu)) {
      const line = preserveText(m[1] ?? "");

      if (line.length === 0) continue;
      const colon = line.indexOf(":");
      const label = line.slice(0, colon).trim();

      if (colon < 1 || hasUnresolvedEntity(label) || (label === "VIN" && seenLabels.has(label))) {
        throw new Error("Kodak native description has ambiguous labelled fields.");
      }

      const value = line.slice(colon + 1).trim();

      if (label === "VIN") {
        if (hasUnresolvedEntity(value)) {
          throw new Error("Kodak VIN contains undecodable native text.");
        }

        fields[label] = value;
        vinLabels += 1;
      } else if (seenLabels.has(label)) {
        delete fields[label];
      } else if (!hasUnresolvedEntity(value)) {
        fields[label] = value;
      }

      seenLabels.add(label);
    }

    const img = group.get("IMAGE");
    parsedCards.push({
      title: strictText(group.get("TITLE") ?? ""),
      fields,
      photo: img === undefined ? null : htmlAttribute(img, "data-srclazy"),
    });
  }

  if ([...preserveText(html).matchAll(/\bVIN\s*:/giu)].length !== vinLabels) {
    throw new Error("Kodak VIN text appears outside complete native donor descriptions.");
  }

  return parsedCards;
}

const isUnusable = (v: string) =>
  !/[a-z0-9]/iu.test(v) || /^(?:unknown|other|none|null|n\/?a)$/iu.test(v);

export const KODAK_SOURCE: Engine.SourceDefinition<KodakRow> = {
  source: "kodak",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "kodak",
    transport: "http",
    userAgentProfile: "mozilla-minimal",
    limits: {
      spacingMs: { value: 1_600, reason: "Kodak Auto Inc 1.6s serial request spacing." },
      maxBodyBytes: { value: 2 * 1024 * 1024, reason: "Kodak 2 MiB HTML bound." },
    },
  },
  start: () => ({
    pages: [
      {
        key: "kodak:home",
        kind: "owner-guard",
        url: HOME_URL,
        expectedMime: "text/html",
        followRedirects: false,
        yardCode: CODE,
      },
    ],
    initialState: undefined,
  }),
  read(page, body) {
    if (page.key === "kodak:home") {
      const html = verifyDocument(body.body, HOME_URL);
      const plain = preserveText(html);

      if (
        ![
          "647 Asheville Hwy",
          "Strawberry Plains",
          "37871",
          "parts stripped from our Salvage lot.",
          "full service salvage yard",
          "Pick and Pay here.",
        ].every((claim) => plain.includes(claim)) ||
        /\bVIN\s*:|MENU_SECTION\d+_ITEM\d+_TITLE/iu.test(html)
      ) {
        return {
          yardGuardFailure: {
            yardCode: CODE,
            reason: "owner-or-config-changed",
            detail: "Kodak physical yard or own-salvage inventory assertion changed.",
          },
        };
      }

      const links = [...html.matchAll(/<a\b[^>]*>/giu)].map((m) => htmlAttribute(m[0], "href"));

      if (
        !links.some(
          (href) => href !== null && URL.parse(strictText(href), ORIGIN)?.href === INVENTORY_URL,
        )
      ) {
        return {
          yardGuardFailure: {
            yardCode: CODE,
            reason: "owner-or-config-changed",
            detail: "Kodak root no longer links /pull-a-part inventory.",
          },
        };
      }

      return {
        next: [
          {
            key: "kodak:inventory",
            kind: "listing",
            url: INVENTORY_URL,
            expectedMime: "text/html",
            followRedirects: false,
            yardCode: CODE,
          },
        ],
      };
    }

    const cards = parseInventory(body.body);
    const sigByVin = new Map<string, string | null>();

    for (const card of cards) {
      const m = /^(\d{4})\s+([A-Za-z]+)\s+(.+)$/u.exec(card.title);
      const native = { year: m?.[1] ?? "", make: m?.[2] ?? "", model: m?.[3] ?? "" };
      const vin = Engine.inventoryVin(card.fields.VIN ?? "", native.year);

      if (vin === null) continue;
      const sig = JSON.stringify(native);
      const prev = sigByVin.get(vin);
      sigByVin.set(vin, prev === undefined ? sig : prev === sig ? prev : null);
    }

    // Resolve optional fields across benign duplicate VIN cards identically to legacy.
    const optByVin = new Map<
      string,
      { readonly color: Set<string>; readonly imageUrl: Set<string>; readonly engine: Set<string> }
    >();

    for (const card of cards) {
      const m = /^(\d{4})\s+([A-Za-z]+)\s+(.+)$/u.exec(card.title);
      const year = m?.[1] ?? "";
      const vin = Engine.inventoryVin(card.fields.VIN ?? "", year);

      if (vin === null || sigByVin.get(vin) === null) continue;
      const opt = optByVin.get(vin) ?? { color: new Set(), imageUrl: new Set(), engine: new Set() };
      const color = Engine.normalizeCanonicalColor(card.fields.Color ?? null);
      const imageUrl = parseKodakImage(card.photo);
      const engine = card.fields.Engine?.trim() || null;

      if (color !== null) opt.color.add(color);

      if (imageUrl !== null) opt.imageUrl.add(imageUrl);

      if (engine !== null) opt.engine.add(engine);
      optByVin.set(vin, opt);
    }

    const cars: Engine.RawRowObservation<KodakRow>[] = [];
    const rejected: Engine.RejectedRowObservation[] = [];

    for (const [idx, card] of cards.entries()) {
      const m = /^(\d{4})\s+([A-Za-z]+)\s+(.+)$/u.exec(card.title);
      const year = m?.[1] ?? "";
      const make = m?.[2] ?? "";
      const model = m?.[3] ?? "";
      const vin = Engine.inventoryVin(card.fields.VIN ?? "", year);

      if (vin !== null && sigByVin.get(vin) === null) {
        rejected.push({ yardCode: CODE, vin, reason: "Conflicting duplicate VIN across cards." });
        continue;
      }

      const opt = vin !== null ? optByVin.get(vin) : undefined;

      const single = (set: Set<string> | undefined): string | null =>
        set !== undefined && set.size === 1 ? ([...set][0] ?? null) : null;

      cars.push({
        yardCode: CODE,
        identityKey: vin ?? `card-${idx}`,
        row: {
          year,
          make,
          model,
          vin: card.fields.VIN ?? "",
          color: single(opt?.color),
          engine: single(opt?.engine),
          imageUrl: single(opt?.imageUrl),
        },
      });
    }

    return { cars, rejected: rejected.length > 0 ? rejected : undefined };
  },
  toVehicle(row, yard) {
    const vin = Engine.inventoryVin(row.vin, row.year);
    const year = Number(row.year);

    if (
      vin === null ||
      !/^\d{4}$/u.test(row.year) ||
      year < 1886 ||
      year > 2100 ||
      isUnusable(row.make) ||
      isUnusable(row.model)
    ) {
      return Engine.VehicleResult.rejected("Incomplete Kodak donor.", vin ?? undefined);
    }

    return Engine.VehicleResult.accepted({
      source: "kodak",
      vin,
      year,
      make: Engine.normalizeCanonicalMake(row.make),
      model: row.model,
      color: row.color,
      imageUrl: row.imageUrl,
      stockNumber: null,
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
      engine: row.engine,
      trim: null,
      transmission: null,
    });
  },
};
