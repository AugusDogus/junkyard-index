import {
  VehicleResult,
  documentedOverride,
  inventoryVin,
  normalizeCanonicalMake,
  type PageRequest,
  type SourceDefinition,
} from "../engine/public.ts";
import {
  assertCompleteWpHtml,
  buildWpYard,
  validateWpPhotoUrl,
  wpBalancedElements,
  wpHasClass,
  wpHtmlAttribute,
  wpText,
} from "../platforms/wp-html.ts";
import { extractCanonicalLinks } from "../platforms/woocommerce.ts";

const ORIGIN = "https://hagermanparts.com";
const PROFILE_URL = `${ORIGIN}/contact-hagerman/`;
const CATALOG_URL = `${ORIGIN}/shop/?part_type=99000`;

const HAGERMAN_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["lt", "<"],
  ["gt", ">"],
]);

const YARD = buildWpYard({
  source: "hagerman",
  code: "umatilla",
  name: "Hagerman, Inc. - Umatilla",
  operator: "Hagerman, Inc.",
  address: "82891 Bud Draper Road",
  city: "Umatilla",
  state: "OR",
  postalCode: "97882",
  phone: "5419226455",
  email: "partsales@hagermanparts.com",
  lat: 45.919115087534,
  lng: -119.276244647724,
  websiteUrl: ORIGIN,
  initialMinimumCount: 1,
});

const hText = (raw: string) => wpText(raw, { strict: true, allowedNamed: HAGERMAN_ENTITIES });

const scalarOk = (value: string): boolean => {
  const trimmed = value.trim();

  return trimmed.length > 0 && !/^(?:unknown|other|n\/?a|none|null|0|-)$/iu.test(trimmed);
};

const cleanStock = (value: string): string | null => {
  const trimmed = value.trim();

  return trimmed.length <= 128 && /[a-z0-9]/iu.test(trimmed) && scalarOk(trimmed) ? trimmed : null;
};

function donorIdFromUrl(raw: string): string | null {
  const url = URL.parse(raw);

  if (
    url === null ||
    url.origin !== ORIGIN ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0 ||
    url.href !== raw
  ) {
    return null;
  }

  return (
    /^\/item\/[a-z0-9-]+\/[a-z0-9-]+\/dismantled-vehicles\/1125862\/1\/([1-9]\d{0,9})\/$/u.exec(
      url.pathname,
    )?.[1] ?? null
  );
}

function readArticle(raw: string, id: string): string {
  const clean = assertCompleteWpHtml(raw, `Hagerman ${id}`);
  const matches = [...clean.matchAll(/(<article\b[^>]*>)([\s\S]*?)<\/article>/giu)];
  const first = matches[0];

  if (
    matches.length !== 1 ||
    first === undefined ||
    wpHtmlAttribute(first[1] ?? "", "id") !== id ||
    /<article\b/iu.test(first[2] ?? "")
  ) {
    throw new Error(`Hagerman source article ${id} scope changed.`);
  }

  return first[2] ?? "";
}

function scalarBlocks(raw: string, className: string): readonly string[] {
  return wpBalancedElements(raw, "div", (tag) => wpHasClass(tag, className)).map((el) =>
    hText(el.body),
  );
}

function readFields(
  raw: string,
  labelClass: string,
  valueClass: string,
): ReadonlyMap<string, string> {
  const labels = scalarBlocks(raw, labelClass);
  const values = scalarBlocks(raw, valueClass);

  if (labels.length !== values.length || new Set(labels).size !== labels.length) {
    throw new Error("Hagerman field labels are duplicated or incomplete.");
  }

  return new Map(labels.map((label, i) => [label, values[i] ?? ""]));
}

type HagermanMember = {
  readonly id: string;
  readonly url: string;
  readonly stock: string | null;
  readonly title: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
};

type HagermanState = {
  readonly membersByUrl: Readonly<Record<string, HagermanMember>>;
};

export interface HagermanDetailRow {
  readonly vin: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly stockNumber: string | null;
  readonly imageUrl: string | null;
  readonly detailsUrl: string;
}

function verifyProfile(raw: string): void {
  const body = hText(readArticle(raw, "post-21"));

  const identity =
    "Umatilla Office 82891 Bud Draper Rd Umatilla, OR 97882 Phone: 541-922-6455 Toll-Free: 866-922-6455 Email: office@hagermanparts.com Salem Office 11000 Portland Road NE Salem, OR 97305 Phone: 503-289-0637";

  if (
    !body.includes("Contact Hagerman, Inc.") ||
    !body.includes(identity) ||
    !body.includes("We are a family owned and operated business.")
  ) {
    throw new Error("Hagerman operator identity, ownership, or physical locations changed.");
  }
}

function parseCatalog(raw: string): readonly HagermanMember[] {
  const body = readArticle(raw, "post-64");
  const forms = [...body.matchAll(/(<form\b[^>]*>)([\s\S]*?)<\/form>/giu)];
  const form = forms[0];

  if (
    forms.length !== 1 ||
    form === undefined ||
    wpHtmlAttribute(form[1] ?? "", "method") !== "get" ||
    (wpHtmlAttribute(form[1] ?? "", "action") ?? "").length > 0
  ) {
    throw new Error("Hagerman public donor search form changed.");
  }

  const formBody = form[2] ?? "";

  const selected = [...formBody.matchAll(/(<option\b[^>]*>)([\s\S]*?)<\/option>/giu)].filter(
    ([tag]) => wpHtmlAttribute(tag, "selected") !== null,
  );

  if (
    selected.length !== 1 ||
    wpHtmlAttribute(selected[0]?.[1] ?? "", "value") !== "99000" ||
    hText(selected[0]?.[2] ?? "") !== "Dismantled Vehicles"
  ) {
    throw new Error("Hagerman catalog is not the complete Dismantled Vehicles category.");
  }

  const selects = [...formBody.matchAll(/(<select\b[^>]*>)([\s\S]*?)<\/select>/giu)];

  const defaults = new Map([
    ["part_type", "99000"],
    ["make_manufacturer", ""],
    ["model", ""],
    ["year_start", "0"],
    ["year_end", "0"],
    ["orderby", ""],
  ]);

  if (
    selects.length !== defaults.size ||
    ![...defaults].every(([name, expected]) => {
      const matching = selects.filter((m) => wpHtmlAttribute(m[1] ?? "", "name") === name);

      const opts = [
        ...(matching[0]?.[2] ?? "").matchAll(/(<option\b[^>]*>)([\s\S]*?)<\/option>/giu),
      ];

      const chosen = opts.find(([tag]) => wpHtmlAttribute(tag, "selected") !== null) ?? opts[0];

      return matching.length === 1 && wpHtmlAttribute(chosen?.[1] ?? "", "value") === expected;
    })
  ) {
    throw new Error("Hagerman donor category has active or ambiguous search filters.");
  }

  const inputs = [...formBody.matchAll(/<input\b[^>]*>/giu)];

  if (
    inputs.length !== 3 ||
    !["keywords", "vendor", "store"].every((name) => {
      const matching = inputs.filter(([tag]) => wpHtmlAttribute(tag, "name") === name);

      return matching.length === 1 && wpHtmlAttribute(matching[0]?.[0] ?? "", "value") === "";
    })
  ) {
    throw new Error("Hagerman catalog has active or unverified input filters.");
  }

  const totals = [...hText(body).matchAll(/Showing all (\d+) results/gu)];
  const total = Number(totals[0]?.[1]);

  if (
    totals.length !== 1 ||
    total < 1 ||
    total > 25 ||
    /<a\b[^>]*class="[^"]*page-numbers/iu.test(body) ||
    !/<span\b[^>]*aria-current="page"[^>]*>1<\/span>/u.test(body)
  ) {
    throw new Error("Hagerman terminal single-page membership is unproven.");
  }

  const cards = wpBalancedElements(
    body,
    "div",
    (tag) => wpHtmlAttribute(tag, "id") === "column-item",
  );

  const members = cards.map((card): HagermanMember => {
    const links = [...card.body.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/giu)].filter(([tag]) =>
      (wpHtmlAttribute(tag, "href") ?? "").includes("/item/"),
    );

    const destinations = links.map((link) => {
      const href = hText(wpHtmlAttribute(link[1] ?? "", "href") ?? "");
      const abs = href.startsWith("/") && !href.startsWith("//") ? `${ORIGIN}${href}` : href;
      const canonical = abs.endsWith("/") ? abs : `${abs}/`;

      if (donorIdFromUrl(canonical) === null) {
        throw new Error(`Foreign or malformed Hagerman donor destination ${canonical}.`);
      }

      return canonical;
    });

    const url = destinations[0] ?? "";
    const id = donorIdFromUrl(url);

    if (
      id === null ||
      links.length !== 3 ||
      destinations.some((val) => val !== url) ||
      links.filter((link) => hText(link[2] ?? "") === "View Details").length !== 1
    ) {
      throw new Error("Hagerman card destinations disagree or omit a donor.");
    }

    const values = readFields(card.body, "e64-e71", "e64-e73");

    if ([...values.keys()].some((k) => !["Type", "Make", "Model", "Year"].includes(k))) {
      throw new Error("Unassessed Hagerman catalog field.");
    }

    const headings = [...card.body.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/giu)];
    const title = headings.length === 1 ? hText(headings[0]?.[1] ?? "") : "";

    if (headings.length !== 1 || !title.endsWith(" Dismantled Vehicles")) {
      throw new Error("Hagerman card heading missing or left donor scope.");
    }

    const stocks = scalarBlocks(card.body, "e64-e62");

    if (stocks.length > 1) throw new Error("Ambiguous Hagerman card stock.");

    return {
      id,
      url,
      title,
      stock: cleanStock((stocks[0] ?? "").replace(/^#/u, "")),
      year: values.get("Year") ?? "",
      make: values.get("Make") ?? "",
      model: values.get("Model") ?? "",
    };
  });

  const allItemLinks = [...body.matchAll(/<a\b[^>]*>/giu)].filter(([tag]) =>
    (wpHtmlAttribute(tag, "href") ?? "").includes("/item/"),
  );

  if (
    members.length !== total ||
    new Set(members.map((m) => m.id)).size !== total ||
    allItemLinks.length !== cards.length * 3 ||
    [...body.matchAll(/<h3\b/giu)].length !== cards.length
  ) {
    throw new Error("Hagerman catalog has unaccounted donor rows or links.");
  }

  return members;
}

function parseDetailAndAssess(raw: string, member: HagermanMember) {
  const cleanHtml = assertCompleteWpHtml(raw, `Hagerman detail ${member.id}`);

  const canonicals = extractCanonicalLinks(cleanHtml, " ").filter(
    (c) => c.boundary === "canonical",
  );

  if (canonicals.length !== 1 || canonicals[0]?.value !== member.url.replace(/\/$/u, "")) {
    throw new Error("Hagerman detail canonical identity disagrees with catalog membership.");
  }

  const body = readArticle(raw, "post-72");
  const sections = wpBalancedElements(body, "div", (tag) => wpHasClass(tag, "e72-e18"));
  const section = sections[0];

  if (sections.length !== 1 || section === undefined) {
    throw new Error("Expected one Hagerman primary detail section.");
  }

  const values = readFields(section.body, "e72-e43", "e72-e45");

  const allowedKeys = new Set([
    "Condition",
    "Part Model",
    "Vehicle Make",
    "Vehicle Model",
    "Year",
    "VIN",
    "Category",
  ]);

  if ([...values.keys()].some((k) => !allowedKeys.has(k))) {
    throw new Error("Unassessed Hagerman primary detail field.");
  }

  const titles = scalarBlocks(section.body, "e72-e21");
  const title = titles[0] ?? "";

  if (titles.length !== 1 || !title.endsWith(" Dismantled Vehicles")) {
    throw new Error("Hagerman detail title missing or left donor scope.");
  }

  const tags = scalarBlocks(section.body, "e72-e20");

  if (tags.length > 1) throw new Error("Ambiguous Hagerman detail tag.");
  const owners = scalarBlocks(section.body, "e72-e34");
  const owner = owners[0] ?? "";

  if (owners.length !== 1) throw new Error("Expected one Hagerman owner block.");

  const imagePathRe = new RegExp(
    `^/full_image/[A-Za-z0-9_+%-]+_1125862_1_${member.id}_[1-9]\\d*\\.jpg$`,
    "u",
  );

  const imageUrl =
    [...body.matchAll(/<img\b[^>]*>/giu)].flatMap(([tag]) => {
      if (!wpHasClass(tag, "htp_img")) return [];

      const photo = validateWpPhotoUrl(
        hText(wpHtmlAttribute(tag, "src") ?? ""),
        ["imagehost.heavytruckparts.net"],
        imagePathRe,
      );

      return photo !== null ? [photo] : [];
    })[0] ?? null;

  const donorYear = values.get("Year") ?? "";
  const donorMake = values.get("Vehicle Make") ?? "";
  const donorModel = values.get("Vehicle Model") ?? "";
  const donorVinRaw = values.get("VIN") ?? "";
  const donorPartModel = values.get("Part Model") ?? "";
  const donorStock = cleanStock((tags[0] ?? "").replace(/^Tag #:\s*/u, ""));

  const vin = inventoryVin(donorVinRaw, donorYear);
  const reasons: string[] = [];

  if (vin === null) reasons.push("missing-or-invalid-native-identity");

  if (
    !/^\d{4}$/u.test(donorYear) ||
    Number(donorYear) < 1886 ||
    Number(donorYear) > 2100 ||
    !scalarOk(donorMake) ||
    !/[A-Z]/iu.test(donorMake) ||
    !scalarOk(donorModel)
  ) {
    reasons.push("missing-or-invalid-native-ymm");
  }

  const expectedDetailTitle = `${donorPartModel.length > 0 ? `${donorPartModel} ` : ""}${donorMake} ${donorModel} ${donorYear} Dismantled Vehicles`;

  if (
    member.year !== donorYear ||
    member.make !== donorMake ||
    member.model !== donorModel ||
    member.title !== `${donorYear} ${donorMake} ${donorModel} Dismantled Vehicles` ||
    title !== expectedDetailTitle ||
    (member.stock !== null && donorStock !== null && member.stock !== donorStock)
  ) {
    reasons.push("conflicting-opening-and-primary-detail");
  }

  if (owner !== "82891 Bud Draper Rd UMATILLA, OR") {
    reasons.push("unverified-native-yard-ownership");
  }

  if (reasons.length > 0 || vin === null) {
    const parsedYear = /^\d{4}$/u.test(donorYear) ? Number(donorYear) : null;

    return {
      kind: "rejected" as const,
      vin,
      reason: reasons.join("; "),
      context: {
        stockNumber: member.stock ?? donorStock,
        partialVin: donorVinRaw || null,
        year: parsedYear,
        make: scalarOk(donorMake) ? normalizeCanonicalMake(donorMake) : null,
        model: scalarOk(donorModel) ? donorModel : null,
      },
    };
  }

  return {
    kind: "accepted" as const,
    row: {
      vin,
      year: Number(donorYear),
      make: normalizeCanonicalMake(donorMake),
      model: donorModel,
      stockNumber: donorStock,
      imageUrl,
      detailsUrl: member.url,
    } satisfies HagermanDetailRow,
  };
}

export const HAGERMAN_SOURCE: SourceDefinition<HagermanDetailRow, HagermanState> = {
  source: "hagerman",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "woocommerce",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      spacingMs: documentedOverride(2_500, "Hagerman legacy 2.5s serial request gap."),
      notReadMaxRatio: documentedOverride(0.1, "Preserve legacy 10% maximum rejection ratio."),
    },
  },
  start: () => ({
    pages: [
      {
        key: "hagerman:profile",
        kind: "owner-guard",
        url: PROFILE_URL,
        expectedMime: "text/html",
        followRedirects: false,
        extraHeaders: { Accept: "text/html" },
        yardCode: YARD.code,
      },
    ],
    initialState: { membersByUrl: {} },
  }),
  read(page, body, ctx) {
    if (page.kind === "owner-guard") {
      verifyProfile(body.body);

      return {
        next: [
          {
            key: "hagerman:catalog",
            kind: "directory",
            url: CATALOG_URL,
            expectedMime: "text/html",
            followRedirects: false,
            extraHeaders: { Accept: "text/html" },
            yardCode: YARD.code,
          },
        ],
      };
    }

    if (page.kind === "directory") {
      const members = parseCatalog(body.body);
      const membersByUrl: Record<string, HagermanMember> = {};
      const next: PageRequest[] = [];

      for (const m of members) {
        membersByUrl[m.url] = m;
        next.push({
          key: `hagerman:detail:${m.id}`,
          kind: "detail",
          url: m.url,
          expectedMime: "text/html",
          followRedirects: false,
          extraHeaders: { Accept: "text/html" },
          yardCode: YARD.code,
        });
      }

      return { next, state: { membersByUrl } };
    }

    const member = ctx.state.membersByUrl[page.url];

    if (member === undefined) {
      throw new Error(`Hagerman detail ${page.url} missing catalog member.`);
    }

    const assessed = parseDetailAndAssess(body.body, member);

    if (assessed.kind === "rejected") {
      return {
        empty: { kind: "confirmed-empty" },
        rejected: [
          {
            yardCode: YARD.code,
            vin: assessed.vin,
            reason: assessed.reason,
            context: assessed.context,
          },
        ],
      };
    }

    return {
      cars: [
        {
          yardCode: YARD.code,
          identityKey: assessed.row.vin,
          row: assessed.row,
        },
      ],
    };
  },
  toVehicle(row, yard) {
    return VehicleResult.accepted({
      source: "hagerman",
      vin: row.vin,
      year: row.year,
      make: row.make,
      model: row.model,
      color: null,
      stockNumber: row.stockNumber,
      imageUrl: row.imageUrl,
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
      detailsUrl: row.detailsUrl,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
