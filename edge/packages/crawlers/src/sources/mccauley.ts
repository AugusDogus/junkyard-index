import * as Engine from "../engine/public.ts";
import {
  assertCompleteHtmlDocument,
  extractBalancedElements,
  hasClassToken,
  htmlAttribute,
  plainHtmlText,
} from "../platforms/html-scrape.ts";

const INDEX_URL = "https://www.mccauleysauto.com/parts-vehicles";
const CURRENT_URL = "https://www.mccauleysauto.com/pick-a-part-list-of-parts-vehicles";
const DETAIL_ORIGIN = "http://mccauleysautocom.fatcow.com";
const CODE = "new-bethlehem";

const YARD: Engine.YardDefinition = {
  code: CODE,
  name: "McCauley's Auto LLC",
  operator: "McCauley's Auto LLC",
  address: "5156 Rt 66",
  city: "New Bethlehem",
  state: "PA",
  stateName: "Pennsylvania",
  postalCode: "16242",
  lat: 41.07134,
  lng: -79.31888,
  websiteUrl: INDEX_URL,
  phone: "814-297-0163",
  email: "McCauleysAutoLLC@gmail.com",
  service: Engine.YardService.resolve("mccauley", CODE),
  initialMinimumCount: 8,
};

const MAKE_PATTERN =
  /^(\d{4})\s+(Acura|Chevrolet|Chrysler|Dodge|GMC|Jeep|Kia|Mercury|Scion|Subaru)\s+(.+)$/iu;

const SPECIAL_MODELS = new Map<string, string>([
  ["MDX", "MDX"],
  ["TC", "tC"],
  ["300M", "300M"],
  ["TRAILBLAZER", "TrailBlazer"],
]);

const ENTITY_OVERRIDES = { ndash: "-" } as const;

const cleanText = (raw: string) =>
  plainHtmlText(raw, { strict: true, overrides: ENTITY_OVERRIDES });

export interface MccauleyRow {
  readonly title: string;
  readonly vin: string;
  readonly color: string | null;
  readonly transmission: string | null;
  readonly destination: string;
  readonly listingLabel: string | null;
}

type MccauleyState = {
  readonly labelsByUrl: Readonly<Record<string, string>>;
};

function isDetailUrl(raw: string): boolean {
  const url = URL.parse(raw);

  return (
    url !== null &&
    url.origin === DETAIL_ORIGIN &&
    url.href === raw &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    /^\/mccauleysauto\/parts-[a-z0-9]+(?:-[a-z0-9]+)*\.html$/u.test(url.pathname)
  );
}

function verifyYardIdentity(plain: string): void {
  if (
    !/mccauleys auto\b/iu.test(plain.replace(/['’]/gu, "")) ||
    !plain.includes("Junkyard, Salvage Yard")
  ) {
    throw new Error("McCauley native yard identity changed or is missing.");
  }
}

function normalizeModel(raw: string): string {
  const primary =
    raw
      .split(
        /\s+(?:AWD|FWD|4WD|V[468]|[468]C|[24]D|CREW|EXT|TOURING|LAREDO|LIMITED|EX|SXT|ST|LT)\b/iu,
      )[0]
      ?.trim() ?? "";

  const silverado = /^(\d{4}HD)\s+SILVERADO$/iu.exec(primary);

  if (silverado !== null) return `Silverado ${(silverado[1] ?? "").toUpperCase()}`;

  return (
    SPECIAL_MODELS.get(primary.toUpperCase()) ??
    primary.toLowerCase().replace(/\b\w/gu, (c) => c.toUpperCase())
  );
}

function parseIdentity(title: string) {
  const m = MAKE_PATTERN.exec(title);
  const year = m?.[1] ?? "";
  const make = m !== null ? Engine.normalizeCanonicalMake(m[2] ?? "") : "";
  const model = normalizeModel(m?.[3] ?? "");

  return { year, make, model };
}

function parseCatalog(raw: string): readonly { readonly url: string; readonly label: string }[] {
  const html = assertCompleteHtmlDocument(raw, "McCauley Parts Vehicles index");
  verifyYardIdentity(cleanText(html));

  if (!/<title>\s*Parts Vehicles - Mccauleys Auto Llc\s*<\/title>/iu.test(html)) {
    throw new Error("McCauley Parts Vehicles catalog title changed.");
  }

  const posts = new Map<string, string>();
  const emptyAliases: string[] = [];

  for (const m of html.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a\s*>/giu)) {
    const href = htmlAttribute(m[1] ?? "", "href");

    if (href === null) continue;
    const url = cleanText(href);

    if (!url.includes("/mccauleysauto/parts-")) continue;
    const label = cleanText(m[2] ?? "");

    if (label.length === 0 && isDetailUrl(url)) {
      emptyAliases.push(url);
      continue;
    }

    if (!isDetailUrl(url) || !/^\d{4}\s+\S/u.test(label)) {
      throw new Error("McCauley catalog donor URL or label is invalid.");
    }

    const prev = posts.get(url);

    if (prev !== undefined && prev !== label) {
      throw new Error("McCauley catalog destination has conflicting native labels.");
    }

    posts.set(url, label);
  }

  if (posts.size === 0 || posts.size > 100 || emptyAliases.some((u) => !posts.has(u))) {
    throw new Error("McCauley catalog is empty, oversized, or has unlabelled donor destination.");
  }

  if (/<(?:a|button)\b[^>]*(?:rel=["']next["']|class=["'][^"']*pagination)/iu.test(html)) {
    throw new Error("McCauley catalog gained pagination.");
  }

  return [...posts.entries()].map(([url, label]) => ({ url, label }));
}

function parseDetailPage(raw: string, url: string, listingLabel: string) {
  const html = assertCompleteHtmlDocument(raw, `McCauley detail ${url}`);
  const plain = cleanText(html);

  if (!plain.includes("MCCAULEY'S AUTO") || !/\bparts\b/iu.test(plain)) {
    throw new Error("McCauley parts vehicle detail changed ownership or scope.");
  }

  const headings = [...html.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2\s*>/giu)].flatMap((m) => {
    const t = cleanText(m[1] ?? "");

    return /^\d{4}\s+\S/u.test(t) ? [t] : [];
  });

  const heading = headings[0];

  if (headings.length !== 1 || heading === undefined) {
    throw new Error("McCauley donor detail must have one native vehicle heading.");
  }

  const paragraphs = extractBalancedElements(
    html,
    "div",
    (tag) => hasClassToken(tag, "paragraph"),
    { forbidNestedMatch: true },
  ).map((block) =>
    block.outerHtml
      .split(/<br\s*\/?>/giu)
      .map(cleanText)
      .filter((l) => l.length > 0)
      .join("\n"),
  );

  if (
    [...plain.matchAll(/\bVIN\s*:/giu)].length !==
    [...paragraphs.join("\n").matchAll(/^VIN\s*:/gimu)].length
  ) {
    throw new Error("McCauley donor VIN appears outside paragraph grammar.");
  }

  if (
    /\b(?:vehicle|donor)\s+(?:is\s+|has been\s+)?(?:sold|removed|unavailable)\b|\bno longer parting\b/iu.test(
      paragraphs.join(" "),
    )
  ) {
    throw new Error("McCauley whole-donor availability language changed.");
  }

  const records: MccauleyRow[] = [];
  let title = heading;
  let transmission: string | null = null;

  for (const line of paragraphs.flatMap((p) => p.split("\n"))) {
    if (/^\d{4}\s+\S/u.test(line)) {
      title = heading.toUpperCase().startsWith(`${line.toUpperCase()} `) ? heading : line;
      transmission = null;
    }

    const trans = /^Transmission:\s*(.*)$/iu.exec(line)?.[1];

    if (trans !== undefined) transmission = /^Automatic$/iu.test(trans) ? "Automatic" : null;

    const vin = /^VIN\s*:\s*(.*)$/iu.exec(line)?.[1];

    if (vin !== undefined) {
      records.push({
        title,
        vin: vin.trim(),
        transmission,
        color: /\(RED\)/iu.test(title) ? "Red" : /\(SILVER\)/iu.test(title) ? "Silver" : null,
        destination: url,
        listingLabel,
      });
    }
  }

  if (records.length === 0) {
    records.push({
      title: heading,
      vin: "",
      color: null,
      transmission: null,
      destination: url,
      listingLabel,
    });
  }

  const headerId = parseIdentity(heading);

  if (
    records.some((r) => {
      const id = parseIdentity(r.title);

      return id.year !== headerId.year || id.make !== headerId.make || id.model !== headerId.model;
    })
  ) {
    throw new Error("McCauley detail heading conflicts with donor identity paragraph.");
  }

  const normalizedText = paragraphs.join(" ").replace(/[’‘]/gu, "'");

  const twoMdx =
    /one of two 03' MDX's/iu.test(normalizedText) ||
    /We have two of these 03' MDX's/iu.test(normalizedText);

  const otherClaims = normalizedText
    .replace(/one of two 03' MDX's/giu, "")
    .replace(/We have two of these 03' MDX's/giu, "");

  if (/\b(?:one of|we have)\s+\S+/iu.test(otherClaims)) {
    throw new Error("McCauley donor cardinality claim changed.");
  }

  if (twoMdx && (headerId.model !== "MDX" || records.length !== 1)) {
    throw new Error("McCauley two-MDX description no longer matches one identified donor.");
  }

  return { records, missingIdentities: twoMdx ? 1 : 0 };
}

function parseCurrentList(raw: string): readonly MccauleyRow[] {
  const html = assertCompleteHtmlDocument(raw, "McCauley current parting list");
  const plain = cleanText(html);
  verifyYardIdentity(plain);

  if (
    !plain.includes("Salvage Vehicles") ||
    !plain.includes("Here are current vehicles we are parting out.")
  ) {
    throw new Error("McCauley native current donor scope changed.");
  }

  const cards = extractBalancedElements(
    html,
    "div",
    (tag) => hasClassToken(tag, "kv-ee-content-card"),
    { forbidNestedMatch: true },
  );

  const headings = cards.map((card) => {
    const matches = [...card.outerHtml.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3\s*>/giu)];
    const heading = cleanText(matches[0]?.[1] ?? "");

    if (matches.length !== 1 || !/^Vehicle\s+\d+\b/iu.test(heading)) {
      throw new Error("McCauley current donor card is incomplete or has unrecognized header.");
    }

    if ([...heading.matchAll(/\bVIN\s*:/giu)].length > 1) {
      throw new Error("McCauley current donor card contains multiple VIN identities.");
    }

    return heading;
  });

  if (
    headings.length === 0 ||
    [...html.matchAll(/<h3\b[^>]*>\s*Vehicle\b/giu)].length !== headings.length
  ) {
    throw new Error("McCauley current donor identity appears outside complete native card.");
  }

  return headings.map((heading) => {
    const content = heading.replace(/^Vehicle\s+\d+\s*/iu, "");
    const marker = /\s*-?\s*VIN\s*:\s*/iu.exec(content);

    return {
      title: marker !== null ? content.slice(0, marker.index).trim() : content,
      vin: marker !== null ? content.slice(marker.index + marker[0].length).trim() : "",
      color: null,
      transmission: null,
      destination: CURRENT_URL,
      listingLabel: null,
    };
  });
}

export const MCCAULEY_SOURCE: Engine.SourceDefinition<MccauleyRow, MccauleyState> = {
  source: "mccauley",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: INDEX_URL,
    platform: "mccauley",
    transport: "http",
    limits: {
      spacingMs: { value: 1_600, reason: "McCauley 1.6s serial request spacing." },
      maxBodyBytes: { value: 2 * 1024 * 1024, reason: "McCauley 2 MiB HTML bound." },
    },
  },
  start: () => ({
    pages: [
      {
        key: "mccauley:index",
        kind: "directory",
        url: INDEX_URL,
        expectedMime: "text/html",
        followRedirects: false,
        yardCode: CODE,
      },
    ],
    initialState: { labelsByUrl: {} },
  }),
  read(page, body, { state }) {
    if (page.key === "mccauley:index") {
      const posts = parseCatalog(body.body);
      const labelsByUrl: Record<string, string> = {};
      const next: Engine.PageRequest[] = [];

      // Visit detail pages before the current-list page so detail destinations,
      // colors, and transmissions win naturally on duplicate VINs.
      for (const [idx, post] of posts.entries()) {
        labelsByUrl[post.url] = post.label;
        next.push({
          key: `mccauley:detail:${idx}`,
          kind: "detail",
          url: post.url,
          expectedMime: "text/html",
          followRedirects: false,
          yardCode: CODE,
        });
      }

      next.push({
        key: "mccauley:current",
        kind: "listing",
        url: CURRENT_URL,
        expectedMime: "text/html",
        followRedirects: false,
        yardCode: CODE,
      });

      return {
        contacts: Engine.pageContacts(CODE, body.body, ["address", "postalCode", "phone"]),
        next,
        state: { labelsByUrl },
      };
    }

    if (page.key === "mccauley:current") {
      const rows = parseCurrentList(body.body);

      return {
        cars: rows.map((row, i) => ({
          yardCode: CODE,
          identityKey: Engine.inventoryVin(row.vin, parseIdentity(row.title).year) ?? `cur-${i}`,
          row,
        })),
      };
    }

    const label = state.labelsByUrl[page.url];

    if (label === undefined) throw new Error(`Missing McCauley listing label for ${page.url}.`);
    const parsed = parseDetailPage(body.body, page.url, label);
    const rejected: Engine.RejectedRowObservation[] = [];

    for (let i = 0; i < parsed.missingIdentities; i += 1) {
      rejected.push({
        yardCode: CODE,
        vin: null,
        reason: "Additional unnamed donor described without VIN on detail page.",
      });
    }

    return {
      cars: parsed.records.map((row, i) => ({
        yardCode: CODE,
        identityKey:
          Engine.inventoryVin(row.vin, parseIdentity(row.title).year) ?? `${page.key}-${i}`,
        row,
      })),
      rejected: rejected.length > 0 ? rejected : undefined,
    };
  },
  toVehicle(row, yard) {
    const parsed = parseIdentity(row.title);
    const year = Number(parsed.year);
    const vin = Engine.inventoryVin(row.vin, parsed.year);
    const listingYear = row.listingLabel?.match(/^(\d{4})\b/u)?.[1];

    const listingModel =
      row.listingLabel === null
        ? null
        : normalizeModel(
            row.listingLabel
              .replace(/^\d{4}\s+/u, "")
              .replace(new RegExp(`^${parsed.make}\\s+`, "iu"), ""),
          );

    const normKey = (v: string) =>
      v
        .toLowerCase()
        .replace(/hd\b/gu, "")
        .replace(/[^a-z0-9]/gu, "");

    if (
      vin === null ||
      year < 1886 ||
      year > 2100 ||
      parsed.make.length === 0 ||
      parsed.model.length === 0 ||
      /^(?:unknown|other|none|null|n\/a)$/iu.test(parsed.model) ||
      (listingYear !== undefined && listingYear !== parsed.year) ||
      (listingModel !== null && normKey(listingModel) !== normKey(parsed.model))
    ) {
      return Engine.VehicleResult.rejected("Incomplete McCauley donor.", vin ?? undefined);
    }

    return Engine.VehicleResult.accepted({
      source: "mccauley",
      vin,
      year,
      make: parsed.make,
      model: parsed.model,
      color: row.color,
      transmission: row.transmission,
      stockNumber: null,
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
      detailsUrl: row.destination,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
    });
  },
};
