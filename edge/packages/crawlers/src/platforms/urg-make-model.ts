/**
 * Unified-engine shared platform for URG IIS Make/Model Tree catalogs
 * (`/parts/makes/`, `/used-parts/makes/`, `/used-parts/`).
 *
 * Streams vehicles per page directly into R2 parts via the engine (no vehicle
 * accumulation in cursors). Keeps `sourceState` strictly bounded to directory
 * metadata (~2-30 KB). Reads arrivals right before model pages so recent
 * arrivals supply `availableDate` (`Enter Date` / `Arrive Date`) without a
 * second crawl pass.
 */

import {
  VehicleResult,
  inventoryVin,
  inventoryVinWithCheckDigit,
  normalizeCanonicalMake,
  type IngestionSource,
  type PageRequest,
  type PriorRunSnapshot,
  type RawRowObservation,
  type ReadOutcome,
  type RejectedRowObservation,
  type SiteConfig,
  type SourceDefinition,
  type YardDefinition,
  type YardGuardFailure,
  pageContacts,
  type ContactField,
} from "../engine/public.ts";
import {
  decodeUrgRouteLabel,
  encodeUrgRouteToken,
  parseIsoDate,
  parseOwnedUrl,
  rewriteIisModelRoute,
  verifyCompleteHtml,
  type DocumentGuardOptions,
} from "./urg-make-model-html.ts";
import {
  parseUrgDirectory,
  parseUrgDonorPage,
  type UrgCardParseConfig,
  type UrgControl,
  type UrgDirectoryConfig,
  type UrgParsedCard,
} from "./urg-make-model-parser.ts";

export interface UrgOwnerPageConfig {
  readonly key: string;
  readonly path: string;
  readonly verify?: ((raw: string, html: string) => string | null) | undefined;
  /** Yard contact details this page shows, compared with ours and never required. */
  readonly contactFields?: readonly ContactField[] | undefined;
}

export interface UrgArrivalsPageConfig {
  readonly path: string;
  readonly needsPublishedModels?: boolean | undefined;
  readonly verifyRaw?: ((raw: string, html: string) => string | null) | undefined;
}

export interface UrgRecordValidationConfig {
  readonly imagePrefix: string;
  readonly imageMode:
    | "prefix-stock-numbered"
    | "prefix-card-id-numbered"
    | "prefix-stock-dir"
    | "prefix-any-image";
  readonly imageExtensions: "jpg-jpeg-png-webp" | "jpg-jpeg-png" | "jpg-jpeg";
  readonly imageRequiresStockSubdir?: boolean | undefined;
  readonly rejectPlaceholderImages?: boolean | undefined;
  readonly checkForeignCloudfrontSpill?: boolean | undefined;
  readonly stockRule:
    | "printable-match-tail-optional"
    | "alnum-dash-match-tail-required"
    | "alnum-dash-match-tail-optional"
    | "nonempty-match-tail-and-card-id"
    | "optional-match-tail-if-present"
    | "nonempty-allow-missing-stock-match-tail-and-card-id"
    | "nullable-unvalidated";
  readonly stockFilter?: RegExp | undefined;
  readonly vinCheckDigit?: boolean | undefined;
  readonly titleRule:
    | "strict-make-or-model"
    | "prefix-or-same"
    | "prefix-or-alias-route"
    | "denton-model-or-arrival"
    | "oem-model-or-arrival"
    | "pratt-model-or-arrival";
  readonly requireCardIdEqualsTail?: boolean | undefined;
  readonly destinationScope: "make-prefix" | "model-exact" | "any-route-prefix";
  readonly checkInquiryAssertion?: "none" | "classic" | "pratt" | undefined;
  readonly quarantinedDestinations?: readonly string[] | undefined;
  readonly maxYear?: number | undefined;
  /** Largest badge an empty model page may carry, outside unreachable routes. Unset means any. */
  readonly maxEmptyModelBadge?: number | undefined;
  readonly unreachableModelRoutes?: readonly string[] | undefined;
  readonly rewriteAmpersandModelRoutes?: boolean | undefined;
  readonly allowAmpersandDonorParentAlias?: boolean | undefined;
  readonly encodeParenthesesInModelRoutes?: boolean | undefined;
  readonly literalParenthesisModelRoutes?: readonly string[] | undefined;
  readonly replaceUnderscoresInMenuLabels?: boolean | undefined;
}

export interface UrgMakeModelSourceConfig {
  readonly source: IngestionSource;
  readonly yard: YardDefinition;
  readonly site: SiteConfig;
  readonly expectedUrgId: string;
  readonly makesPath: string;
  readonly makeTrailingSlash?: boolean | undefined;
  readonly minimumBadgeCoverage: number;
  readonly minimumModelMenuBadgeCoverage?: number | undefined;
  readonly ownerPages?: readonly UrgOwnerPageConfig[] | undefined;
  readonly arrivalsPage?: UrgArrivalsPageConfig | undefined;
  /** Yard contact details the makes directory shows, when no owner page does. */
  readonly contactFields?: readonly ContactField[] | undefined;
  readonly documentGuard: Omit<DocumentGuardOptions, "origin" | "requestUrl" | "expectedUrgId">;
  readonly directory: UrgDirectoryConfig;
  readonly cards: UrgCardParseConfig;
  readonly records: UrgRecordValidationConfig;
  readonly extraHeaders?: Readonly<Record<string, string>> | undefined;
  readonly deferrableStatuses?: readonly number[] | undefined;
  readonly deferBackoffMs?: readonly number[] | undefined;
  readonly deferOpeningPage?: boolean | undefined;
}

export interface UrgMakeModelRow {
  readonly vin: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly stockNumber: string | null;
  readonly imageUrl: string | null;
  readonly availableDate: string | null;
  readonly color: string | null;
  readonly row: string | null;
  readonly detailsUrl: string;
}

export type UrgMakeModelState = {
  readonly makes: readonly {
    readonly path: string;
    readonly label: string;
    readonly count: number;
  }[];
  readonly pendingMakeMenus: number;
  readonly arrivalsEnqueued: boolean;
  readonly expectedBadgeTotal: number;
  readonly coveredBadgeTotal: number;
  readonly unreachableBadgeTotal: number;
  readonly observedCardTotal: number;
  readonly publishedModels: readonly {
    readonly makeLabel: string;
    readonly modelLabel: string;
    readonly modelPath: string;
  }[];
  readonly modelIndex: {
    readonly [key: string]: {
      readonly makePath: string;
      readonly makeLabel: string;
      readonly modelPath: string;
      readonly modelLabel: string;
      readonly count: number;
    };
  };
};

const UNUSABLE_VALUE_RE = /^(?:other|unknown|n\/?a|none|null|undefined|[-?]+)$/iu;
const ALNUM_RE = /[A-Z0-9]/iu;
const STOCK_ALNUM_DASH_RE = /^[A-Z0-9][A-Z0-9-]{0,39}$/iu;
const VIN_EMBEDDED_RE = /\b[A-HJ-NPR-Z0-9]{17}\b/giu;

function isUsableToken(raw: string): boolean {
  return ALNUM_RE.test(raw) && !UNUSABLE_VALUE_RE.test(raw);
}

function isUsablePrintableStock(raw: string): boolean {
  if (raw.length === 0 || raw.length > 100 || !isUsableToken(raw) || /[/?#]/u.test(raw)) {
    return false;
  }

  for (const ch of raw) {
    const code = ch.charCodeAt(0);

    if (code < 32 || code === 127) return false;
  }

  return true;
}

function isUsableAlnumDashStock(raw: string): boolean {
  return STOCK_ALNUM_DASH_RE.test(raw) && isUsableToken(raw);
}

function decodeSegment(segment: string | undefined): string | null {
  if (segment === undefined) return null;

  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function imageExtPattern(ext: UrgRecordValidationConfig["imageExtensions"]): RegExp {
  if (ext === "jpg-jpeg") return /\.(?:jpe?g)$/iu;

  if (ext === "jpg-jpeg-png") return /\.(?:jpe?g|png)$/iu;

  return /\.(?:jpe?g|png|webp)$/iu;
}

interface ValidatedImageResult {
  readonly imageUrl: string | null;
  readonly foreignSpill: boolean;
}

function validateImageUrl(
  rawImages: readonly string[],
  stockKey: string | null,
  config: UrgRecordValidationConfig,
): ValidatedImageResult {
  let foreignSpill = false;

  if (config.checkForeignCloudfrontSpill === true) {
    const expectedPathPrefix = URL.parse(config.imagePrefix)?.pathname ?? "";

    for (const raw of rawImages) {
      const parsed = URL.parse(raw);

      if (
        parsed?.hostname === "da8h1v3w8q6n5.cloudfront.net" &&
        /^\/[^/]+\/images\//u.test(parsed.pathname) &&
        !parsed.pathname.startsWith(expectedPathPrefix)
      ) {
        foreignSpill = true;
      }
    }
  }

  const extRe = imageExtPattern(config.imageExtensions);

  for (const raw of rawImages) {
    const parsed = URL.parse(raw.includes(":") ? raw : `${config.imagePrefix}${raw}`);

    if (
      parsed === null ||
      parsed.username.length > 0 ||
      parsed.password.length > 0 ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0 ||
      !extRe.test(parsed.pathname)
    ) {
      continue;
    }

    if (
      config.rejectPlaceholderImages === true &&
      /(?:placeholder|no[-_ ]?(?:image|photo)|coming[-_ ]?soon|logo)/iu.test(parsed.pathname)
    ) {
      continue;
    }

    if (config.imageMode === "prefix-any-image") {
      if (parsed.href.startsWith(config.imagePrefix)) {
        if (config.imageRequiresStockSubdir === true) {
          const rest = parsed.href.slice(config.imagePrefix.length);

          if (!/^[^/]+\/[^/]+$/u.test(rest)) continue;
        }

        return { imageUrl: parsed.href, foreignSpill };
      }

      continue;
    }

    if (stockKey === null || stockKey.length === 0) continue;

    if (config.imageMode === "prefix-stock-dir") {
      const dirPrefix = `${config.imagePrefix}${encodeURIComponent(stockKey)}/`;

      if (parsed.href.startsWith(dirPrefix)) {
        return { imageUrl: parsed.href, foreignSpill };
      }

      continue;
    }

    const prefix = `${config.imagePrefix}${stockKey}/`;
    const file = parsed.pathname.split("/").at(-1) ?? "";

    if (
      parsed.href.startsWith(prefix) &&
      file.startsWith(`${stockKey}_`) &&
      /^\d+\.(?:jpe?g|png|webp)$/iu.test(file.slice(stockKey.length + 1))
    ) {
      return { imageUrl: parsed.href, foreignSpill };
    }
  }

  return { imageUrl: null, foreignSpill };
}

interface AssessedCard {
  readonly card: UrgParsedCard;
  readonly validVins: readonly string[];
  readonly destinationHref: string | null;
  readonly identitySignature: string;
  readonly row: UrgMakeModelRow | null;
  readonly reason: string | null;
  readonly foreignSpill: boolean;
}

function extractValidVins(card: UrgParsedCard, checkDigit: boolean): readonly string[] {
  const validateVin = checkDigit ? inventoryVinWithCheckDigit : inventoryVin;
  const candidates = [...card.vins];

  for (const inq of card.inquiries) {
    for (const match of inq.matchAll(VIN_EMBEDDED_RE)) {
      candidates.push(match[0]);
    }
  }

  const years = card.years.length > 0 ? ["", ...card.years] : [""];
  const out = new Set<string>();

  for (const raw of candidates) {
    const embedded = [...raw.matchAll(VIN_EMBEDDED_RE)].map((m) => m[0]);

    for (const token of [raw, ...embedded]) {
      for (const y of years) {
        const canonical = validateVin(token, y);

        if (canonical !== null) out.add(canonical);
      }
    }
  }

  return [...out];
}

function assessCard(
  card: UrgParsedCard,
  context:
    | { readonly kind: "arrivals" }
    | {
        readonly kind: "model";
        readonly makePath: string;
        readonly makeLabel: string;
        readonly modelPath: string;
        readonly modelLabel: string;
      },
  state: UrgMakeModelState,
  config: UrgMakeModelSourceConfig,
): AssessedCard {
  const rules = config.records;
  const origin = config.site.baseUrl.replace(/\/$/u, "");
  const routePrefix = config.directory.routePrefix;
  const checkDigit = rules.vinCheckDigit === true;
  const validateVin = checkDigit ? inventoryVinWithCheckDigit : inventoryVin;
  const validVins = extractValidVins(card, checkDigit);

  const distinctDests = [...new Set(card.destinations)];

  const parsedUrl =
    distinctDests.length === 1 ? parseOwnedUrl(distinctDests[0] ?? "", origin) : null;

  const destinationHref = parsedUrl?.href ?? null;
  const rawYear = card.year;
  const yearNum = /^\d{4}$/u.test(rawYear) ? Number(rawYear) : null;
  const maxYear = rules.maxYear ?? 2100;
  const validYear = yearNum !== null && yearNum >= 1886 && yearNum <= maxYear ? yearNum : null;
  const vin = card.vin !== null ? validateVin(card.vin, rawYear) : null;

  const makeLabelsSorted = [...state.makes].map((m) => m.label).sort((a, b) => b.length - a.length);

  let resolvedMake = "";
  let resolvedModel = "";
  let resolvedLeaf = "";
  let titleOk = false;

  const title = card.title;

  if (context.kind === "model") {
    const rawMake = rules.replaceUnderscoresInMenuLabels
      ? context.makeLabel.replaceAll("_", " ")
      : context.makeLabel;

    const rawLeaf = rules.replaceUnderscoresInMenuLabels
      ? context.modelLabel.replaceAll("_", " ")
      : context.modelLabel;

    resolvedLeaf = rawLeaf;

    if (rules.titleRule === "strict-make-or-model") {
      const allowed = [rawLeaf, `${rawMake} ${rawLeaf}`];

      if (allowed.includes(title)) {
        if (rawMake.length > 0 && title.startsWith(`${rawMake} `)) {
          resolvedMake = rawMake;
          resolvedModel = title.slice(rawMake.length).trim();
          titleOk = true;
        } else if (title.length > 0 && title === rawMake && rawLeaf === rawMake) {
          resolvedMake = rawMake;
          resolvedModel = rawLeaf;
          titleOk = true;
        }
      }
    } else if (rules.titleRule === "denton-model-or-arrival") {
      resolvedMake = rawMake;
      resolvedModel = title.startsWith(`${rawMake} `) ? title.slice(rawMake.length + 1).trim() : "";
      titleOk = [`${rawMake} ${rawLeaf}`, rawLeaf].includes(title) && resolvedModel.length > 0;
    } else if (rules.titleRule === "oem-model-or-arrival") {
      resolvedMake = rawMake;
      resolvedModel = title.startsWith(`${rawMake} `) ? title.slice(rawMake.length + 1).trim() : "";
      titleOk =
        (title === `${rawMake} ${rawLeaf}` ||
          (rawLeaf.startsWith(`${rawMake} `) && title === rawLeaf)) &&
        resolvedModel.length > 0;
    } else if (rules.titleRule === "pratt-model-or-arrival") {
      resolvedMake = rawMake;
      const full = `${rawMake} ${rawLeaf}`;

      const match =
        title === full ||
        (title === rawLeaf && (rawLeaf === rawMake || rawLeaf.startsWith(`${rawMake} `)));

      resolvedModel =
        match && title.startsWith(`${rawMake} `)
          ? title.slice(rawMake.length).trim()
          : match && title === rawMake && rawLeaf === rawMake
            ? rawLeaf
            : "";
      titleOk = match && resolvedModel.length > 0;
    } else {
      const prefixMatches =
        title === `${rawMake} ${rawLeaf}` ||
        (title === rawLeaf && (rawLeaf === rawMake || rawLeaf.startsWith(`${rawMake} `)));

      if (rules.replaceUnderscoresInMenuLabels === true) {
        resolvedMake = rawMake;
        resolvedModel =
          prefixMatches && title.startsWith(`${rawMake} `)
            ? title.slice(rawMake.length + 1)
            : prefixMatches && title === rawMake && rawLeaf === rawMake
              ? rawLeaf
              : "";
        titleOk = prefixMatches && resolvedModel.length > 0;
      } else {
        resolvedMake = rawMake;
        resolvedModel = title.startsWith(`${rawMake} `)
          ? title.slice(rawMake.length).trim()
          : title === rawMake && rawLeaf === rawMake
            ? rawLeaf
            : "";
        titleOk = resolvedModel.length > 0;
      }
    }
  } else {
    const pathSegments = parsedUrl?.pathname.split("/") ?? [];

    if (rules.titleRule === "denton-model-or-arrival") {
      const isNissanAlias =
        title.startsWith("NISSAN/DATSUN ") &&
        state.makes.some((m) => m.label === "NISSAN") &&
        parsedUrl?.pathname.startsWith("/used-parts/NISSAN.DATSUN/") === true;

      resolvedMake = isNissanAlias
        ? "NISSAN"
        : (makeLabelsSorted.find((m) => title.startsWith(`${m} `)) ?? "");
      const nativeMake = isNissanAlias ? "NISSAN/DATSUN" : resolvedMake;
      resolvedModel =
        nativeMake.length > 0 && title.startsWith(`${nativeMake} `)
          ? title.slice(nativeMake.length + 1).trim()
          : "";
      const seg2 = decodeSegment(pathSegments[2]);
      const seg3 = decodeSegment(pathSegments[3]);

      const arrivalPathOk =
        seg2 === encodeUrgRouteToken(nativeMake) &&
        [encodeUrgRouteToken(resolvedModel), encodeUrgRouteToken(title)].includes(seg3 ?? "");

      titleOk = resolvedMake.length > 0 && resolvedModel.length > 0 && arrivalPathOk;
    } else if (rules.titleRule === "oem-model-or-arrival") {
      const isNissanAlias =
        title.startsWith("NISSAN/DATSUN ") &&
        state.makes.some((m) => m.label === "NISSAN") &&
        parsedUrl?.pathname.startsWith("/parts/NISSAN.DATSUN/") === true;

      resolvedMake = isNissanAlias
        ? "NISSAN"
        : (makeLabelsSorted.find((m) => title.startsWith(`${m} `)) ?? "");
      const nativeMake = isNissanAlias ? "NISSAN/DATSUN" : resolvedMake;
      resolvedModel =
        nativeMake.length > 0 && title.startsWith(`${nativeMake} `)
          ? title.slice(nativeMake.length + 1).trim()
          : "";
      titleOk = resolvedMake.length > 0 && resolvedModel.length > 0;
    } else if (rules.titleRule === "pratt-model-or-arrival") {
      const donorPath = pathSegments.slice(0, 4).join("/");

      const known = state.publishedModels?.find(
        (m) => rewriteIisModelRoute(m.modelPath).donorPath.replace(/\/$/u, "") === donorPath,
      );

      const publishedParent = makeLabelsSorted.find(
        (label) => title.startsWith(`${label} `) || title === label,
      );

      resolvedMake =
        known?.makeLabel ??
        (pathSegments[2] !== undefined && pathSegments[2].length > 0
          ? decodeUrgRouteLabel(pathSegments[2])
          : (publishedParent ?? ""));

      const arrivalLeaf = card.inquiries.includes(
        `${rawYear} ${resolvedMake} ${title} - VIN ${card.vin ?? ""}`.trim(),
      )
        ? title
        : title.startsWith(`${resolvedMake} `)
          ? title.slice(resolvedMake.length).trim()
          : "";

      resolvedLeaf = known?.modelLabel ?? arrivalLeaf;
      const full = `${resolvedMake} ${resolvedLeaf}`;

      const match =
        title === full ||
        (title === resolvedLeaf &&
          (resolvedLeaf === resolvedMake || resolvedLeaf.startsWith(`${resolvedMake} `)));

      resolvedModel =
        match && title.startsWith(`${resolvedMake} `)
          ? title.slice(resolvedMake.length).trim()
          : match && title === resolvedMake && resolvedLeaf === resolvedMake
            ? resolvedLeaf
            : "";
      titleOk = match && resolvedModel.length > 0;
    } else if (rules.titleRule === "prefix-or-alias-route") {
      const matchedMake = makeLabelsSorted.find((m) => title.startsWith(`${m} `)) ?? "";

      if (matchedMake.length > 0) {
        resolvedMake = matchedMake;
        resolvedModel = title.slice(matchedMake.length).trim();
        titleOk = resolvedModel.length > 0;
      } else {
        const routeMake = decodeUrgRouteLabel(pathSegments[2] ?? "");
        const routeModel = decodeUrgRouteLabel(pathSegments[3] ?? "");

        if (
          routeMake.length > 0 &&
          routeModel.length > 0 &&
          (title === `${routeMake} ${routeModel}` ||
            (routeModel.startsWith(`${routeMake} `) && title === routeModel))
        ) {
          resolvedMake = routeMake;
          resolvedModel = title.slice(routeMake.length).trim();
          titleOk = resolvedModel.length > 0;
        }
      }
    } else {
      const matchedMake =
        makeLabelsSorted.find((m) => title.startsWith(`${m} `)) ??
        (config.source === "chaz" ? (title.split(" ")[0] ?? "") : "");

      resolvedMake = matchedMake;
      resolvedModel =
        matchedMake.length > 0 && title.startsWith(`${matchedMake} `)
          ? title.slice(matchedMake.length).trim()
          : "";
      titleOk = resolvedMake.length > 0 && resolvedModel.length > 0;
    }
  }

  const identitySignature = JSON.stringify([rawYear, resolvedMake, resolvedModel, destinationHref]);
  const reasons: string[] = [];

  if (vin === null) reasons.push("missing-or-invalid-vin");

  if (validYear === null) reasons.push("missing-or-invalid-year");

  if (!titleOk || !isUsableToken(resolvedMake) || !isUsableToken(resolvedModel)) {
    reasons.push("missing-or-conflicting-make-model");
  }

  if (
    parsedUrl !== null &&
    rules.quarantinedDestinations?.some(
      (q) => q.replace(/\/$/u, "") === parsedUrl.href.replace(/\/$/u, ""),
    ) === true
  ) {
    reasons.push("preserved-failed-native-destination");
  }

  const destPattern = new RegExp(
    `^${routePrefix.replaceAll("/", "\\/")}\\/[^/]+\\/[^/]+\\/[^/]+\\/\\d{4}$`,
    "u",
  );

  const tail = parsedUrl?.pathname.split("/").slice(-2);
  const tailStock = decodeSegment(tail?.[0]);
  const tailYear = tail?.[1];

  if (parsedUrl === null || !destPattern.test(parsedUrl.pathname) || tailYear !== rawYear) {
    reasons.push("invalid-destination-url");
  } else if (context.kind === "model") {
    const expectedModelPath = (
      rules.rewriteAmpersandModelRoutes === true
        ? rewriteIisModelRoute(context.modelPath).donorPath
        : context.modelPath
    ).replace(/\/$/u, "");

    const expectedMakePath = context.makePath.replace(/\/$/u, "");

    if (rules.destinationScope === "make-prefix") {
      if (!parsedUrl.pathname.startsWith(`${expectedMakePath}/`)) {
        reasons.push("destination-outside-make");
      }
    } else if (rules.destinationScope === "model-exact") {
      const destModelPrefix = parsedUrl.pathname.split("/").slice(0, 4).join("/");

      const allowedPrefixes =
        rules.allowAmpersandDonorParentAlias === true
          ? [
              context.modelPath.replace(/\/$/u, ""),
              rewriteIisModelRoute(context.modelPath).donorPath.replace(/\/$/u, ""),
            ]
          : [expectedModelPath];

      if (!allowedPrefixes.includes(destModelPrefix)) {
        reasons.push("destination-outside-model");
      }
    }
  }

  if (rules.checkInquiryAssertion === "classic") {
    const allowedInquiries = new Set<string>([
      `${rawYear} ${title} - VIN ${card.vin ?? ""}`.replace(/\s+/gu, " ").trim(),
    ]);

    if (
      context.kind === "model" &&
      title.startsWith(`${context.makeLabel} `) &&
      context.modelLabel === title
    ) {
      allowedInquiries.add(
        `${rawYear} ${context.makeLabel} ${context.modelLabel} - VIN ${card.vin ?? ""}`
          .replace(/\s+/gu, " ")
          .trim(),
      );
    } else if (context.kind === "arrivals") {
      const words = title.split(" ");

      for (let len = 1; len < words.length; len += 1) {
        allowedInquiries.add(
          `${rawYear} ${words.slice(0, len).join(" ")} ${title} - VIN ${card.vin ?? ""}`
            .replace(/\s+/gu, " ")
            .trim(),
        );
      }
    }

    if (card.inquiries.length === 0 || card.inquiries.some((i) => !allowedInquiries.has(i))) {
      reasons.push("inquiry-assertion-mismatch");
    }
  } else if (rules.checkInquiryAssertion === "pratt") {
    const full = `${resolvedMake} ${resolvedLeaf}`;
    const expectedInq = `${rawYear} ${full} - VIN ${card.vin ?? ""}`.trim();

    if (card.inquiries.length === 0 || card.inquiries.some((i) => i !== expectedInq)) {
      reasons.push("inquiry-assertion-mismatch");
    }
  }

  let stockNumber: string | null = null;
  let imageKey: string | null = null;

  if (rules.stockRule === "printable-match-tail-optional") {
    const supplied = isUsablePrintableStock(card.stock) ? card.stock : null;
    stockNumber = supplied !== null && supplied === tail?.[0] ? supplied : null;
    imageKey = rules.imageMode === "prefix-card-id-numbered" ? card.cardId : stockNumber;

    if (rules.requireCardIdEqualsTail === true) {
      if (card.cardId === null || card.cardId.length === 0 || tail?.[0] !== card.cardId) {
        reasons.push("card-id-destination-mismatch");
      }
    }
  } else if (rules.stockRule === "alnum-dash-match-tail-required") {
    if (tail?.[0] !== card.stock) reasons.push("stock-destination-mismatch");
    stockNumber = isUsableAlnumDashStock(card.stock) ? card.stock : null;
    imageKey = card.stock;
  } else if (rules.stockRule === "alnum-dash-match-tail-optional") {
    const supplied = isUsableAlnumDashStock(card.stock) ? card.stock : null;
    stockNumber = supplied !== null && supplied === tail?.[0] ? supplied : null;
    imageKey = stockNumber;
  } else if (rules.stockRule === "nonempty-match-tail-and-card-id") {
    if (card.stock.length === 0 || tail?.[0] !== card.stock || card.cardId !== card.stock) {
      reasons.push("stock-or-card-id-mismatch");
    }

    stockNumber = card.stock.length > 0 ? card.stock : null;
    imageKey = card.stock;
  } else if (rules.stockRule === "optional-match-tail-if-present") {
    if (config.source === "denton") {
      const rawStock = card.stock.length > 0 ? card.stock : null;

      if (parsedUrl !== null && rawStock !== null && tailStock !== rawStock) {
        reasons.push("stock-destination-mismatch");
      }

      stockNumber = rawStock !== null && isUsableToken(rawStock) ? rawStock : null;
      imageKey = rawStock;
    } else {
      stockNumber = isUsableAlnumDashStock(card.stock) ? card.stock : null;

      if (stockNumber !== null && tail?.[0] !== stockNumber) {
        reasons.push("stock-destination-mismatch");
      }

      imageKey = card.stock;
    }
  } else if (rules.stockRule === "nonempty-allow-missing-stock-match-tail-and-card-id") {
    if (
      tailStock === null ||
      !isUsableToken(tailStock) ||
      [...card.stocks, card.cardId].some(
        (v) => v !== null && v.length > 0 && isUsableToken(v) && v !== tailStock,
      )
    ) {
      reasons.push("stock-or-card-id-destination-mismatch");
    }

    const usableStocks = [...new Set(card.stocks.filter(isUsableToken))];
    stockNumber = usableStocks.length === 1 ? (usableStocks[0] ?? null) : null;
    imageKey = tailStock;
  } else {
    stockNumber =
      card.stock.length > 0 && card.stock.length <= 100 && isUsableToken(card.stock)
        ? card.stock
        : null;
    imageKey = stockNumber;
  }

  const imageCheck = validateImageUrl(card.images, imageKey, rules);

  if (imageCheck.foreignSpill) {
    reasons.push("foreign-supplier-image-spill");
  }

  if (reasons.length > 0 || vin === null || validYear === null || parsedUrl === null) {
    return {
      card,
      validVins,
      destinationHref,
      identitySignature,
      row: null,
      reason: reasons.join(",") || "invalid-record",
      foreignSpill: imageCheck.foreignSpill,
    };
  }

  const colorVal = card.color !== null && isUsableToken(card.color) ? card.color : null;

  const rowVal = card.row !== null && isUsableToken(card.row) ? card.row : null;

  return {
    card,
    validVins,
    destinationHref: parsedUrl.href,
    identitySignature,
    row: {
      vin,
      year: validYear,
      make: normalizeCanonicalMake(resolvedMake),
      model: resolvedModel,
      stockNumber,
      imageUrl: imageCheck.imageUrl,
      availableDate: parseIsoDate(card.availableDate),
      color: colorVal,
      row: rowVal,
      detailsUrl: parsedUrl.href,
    },
    reason: null,
    foreignSpill: false,
  };
}

function buildPageRequest(
  config: UrgMakeModelSourceConfig,
  params: {
    readonly key: string;
    readonly kind: PageRequest["kind"];
    readonly url: string;
    readonly slice?: PageRequest["slice"];
    readonly isOpening?: boolean | undefined;
  },
): PageRequest {
  const deferStatuses =
    params.isOpening === true && config.deferOpeningPage !== true
      ? undefined
      : config.deferrableStatuses;

  const deferBackoff =
    params.isOpening === true && config.deferOpeningPage !== true
      ? undefined
      : config.deferBackoffMs;

  const request: PageRequest = {
    key: params.key,
    kind: params.kind,
    url: params.url,
    expectedMime: "text/html",
    followRedirects: false,
    yardCode: config.yard.code,
    extraHeaders: config.extraHeaders,
    deferrableStatuses:
      deferStatuses !== undefined && deferStatuses.length > 0 ? [...deferStatuses] : undefined,
    deferBackoffMs:
      deferBackoff !== undefined && deferBackoff.length > 0 ? [...deferBackoff] : undefined,
    slice: params.slice,
  };

  return request;
}

const MODEL_TO_MAKE_BADGE_COVERAGE_FLOOR = 0.95;
const PRIOR_MAKE_VEHICLE_COVERAGE_FLOOR = 0.85;
const PRIOR_MAKE_COUNT_COVERAGE_FLOOR = 0.8;
const PRIOR_INVENTORY_COVERAGE_FLOOR = 0.8;

function checkModelMenuBadgeTotal(
  config: UrgMakeModelSourceConfig,
  state: Pick<UrgMakeModelState, "makes" | "expectedBadgeTotal">,
): YardGuardFailure | null {
  const makeBadgeTotal = state.makes.reduce((sum, m) => sum + m.count, 0);
  const floor = config.minimumModelMenuBadgeCoverage ?? MODEL_TO_MAKE_BADGE_COVERAGE_FLOOR;

  if (makeBadgeTotal > 0 && state.expectedBadgeTotal < Math.ceil(makeBadgeTotal * floor)) {
    return {
      yardCode: config.yard.code,
      reason: "claimed-total-mismatch",
      detail: `${config.source} model menus advertised ${state.expectedBadgeTotal} of ${makeBadgeTotal} make-menu badge cards (${((state.expectedBadgeTotal / makeBadgeTotal) * 100).toFixed(1)}%), below the ${(floor * 100).toFixed(0)}% model-menu coverage floor.`,
    };
  }

  return null;
}

function checkMakeDirectoryAgainstPrior(
  config: UrgMakeModelSourceConfig,
  controls: readonly UrgControl[],
  priorRun: PriorRunSnapshot | undefined,
): YardGuardFailure | null {
  if (priorRun === undefined) return null;

  const priorVehicles = priorRun.priorVehiclesByYard?.get(config.yard.code) ?? [];

  const priorCount = Math.max(
    priorRun.priorCountsByYard.get(config.yard.code) ?? 0,
    priorVehicles.length,
  );

  const discoveredBadgeTotal = controls.reduce((sum, c) => sum + c.count, 0);

  if (
    priorCount >= 20 &&
    discoveredBadgeTotal > 0 &&
    discoveredBadgeTotal < Math.ceil(priorCount * PRIOR_INVENTORY_COVERAGE_FLOOR)
  ) {
    return {
      yardCode: config.yard.code,
      reason: "below-minimum-floor",
      detail: `${config.source} make directory advertised ${discoveredBadgeTotal} badges against ${priorCount} prior live vehicles (${((discoveredBadgeTotal / priorCount) * 100).toFixed(1)}%), below the ${(PRIOR_INVENTORY_COVERAGE_FLOOR * 100).toFixed(0)}% prior-run floor.`,
    };
  }

  if (priorVehicles.length >= 20) {
    const discoveredMakes = new Set(
      controls.map((c) => normalizeCanonicalMake(c.label.replaceAll("_", " ")).toUpperCase()),
    );

    const priorMakeSet = new Set<string>();
    const matchedPriorMakes = new Set<string>();
    let coveredPriorVehicles = 0;

    for (const pv of priorVehicles) {
      const canonical = normalizeCanonicalMake(pv.make).toUpperCase();

      const sourceCanonical =
        pv.sourceMake !== null && pv.sourceMake !== undefined && pv.sourceMake.trim().length > 0
          ? normalizeCanonicalMake(pv.sourceMake).toUpperCase()
          : null;

      priorMakeSet.add(canonical);

      const matched =
        discoveredMakes.has(canonical) ||
        (sourceCanonical !== null && discoveredMakes.has(sourceCanonical));

      if (matched) {
        coveredPriorVehicles += 1;
        matchedPriorMakes.add(canonical);
      }
    }

    if (
      coveredPriorVehicles < Math.ceil(priorVehicles.length * PRIOR_MAKE_VEHICLE_COVERAGE_FLOOR)
    ) {
      return {
        yardCode: config.yard.code,
        reason: "below-minimum-floor",
        detail: `${config.source} make directory covered ${coveredPriorVehicles}/${priorVehicles.length} prior live vehicles (${((coveredPriorVehicles / priorVehicles.length) * 100).toFixed(1)}%), below the ${(PRIOR_MAKE_VEHICLE_COVERAGE_FLOOR * 100).toFixed(0)}% prior make-coverage floor.`,
      };
    }

    if (
      priorMakeSet.size >= 4 &&
      matchedPriorMakes.size < Math.ceil(priorMakeSet.size * PRIOR_MAKE_COUNT_COVERAGE_FLOOR)
    ) {
      return {
        yardCode: config.yard.code,
        reason: "below-minimum-floor",
        detail: `${config.source} make directory matched ${matchedPriorMakes.size}/${priorMakeSet.size} prior makes (${((matchedPriorMakes.size / priorMakeSet.size) * 100).toFixed(1)}%), below the ${(PRIOR_MAKE_COUNT_COVERAGE_FLOOR * 100).toFixed(0)}% prior make-count floor.`,
      };
    }
  }

  return null;
}

function checkFinalizationCoverage(
  config: UrgMakeModelSourceConfig,
  state: Pick<
    UrgMakeModelState,
    | "makes"
    | "expectedBadgeTotal"
    | "coveredBadgeTotal"
    | "unreachableBadgeTotal"
    | "observedCardTotal"
  >,
  priorRun: PriorRunSnapshot | undefined,
): YardGuardFailure | null {
  const modelMenuFailure = checkModelMenuBadgeTotal(config, state);

  if (modelMenuFailure !== null) return modelMenuFailure;

  if (
    state.unreachableBadgeTotal > 0 &&
    state.unreachableBadgeTotal * 100 > state.expectedBadgeTotal
  ) {
    return {
      yardCode: config.yard.code,
      reason: "claimed-total-mismatch",
      detail: `${config.source} allowlisted unreachable model routes account for ${state.unreachableBadgeTotal}/${state.expectedBadgeTotal} advertised badge cards (> 1% allowance).`,
    };
  }

  if (
    state.expectedBadgeTotal > 0 &&
    state.coveredBadgeTotal < Math.ceil(state.expectedBadgeTotal * config.minimumBadgeCoverage)
  ) {
    return {
      yardCode: config.yard.code,
      reason: "claimed-total-mismatch",
      detail: `${config.source} model pages covered ${state.coveredBadgeTotal} of ${state.expectedBadgeTotal} advertised badge cards (${((state.coveredBadgeTotal / state.expectedBadgeTotal) * 100).toFixed(1)}%), below the ${(config.minimumBadgeCoverage * 100).toFixed(1)}% badge coverage floor.`,
    };
  }

  if (priorRun !== undefined) {
    const priorVehicles = priorRun.priorVehiclesByYard?.get(config.yard.code) ?? [];

    const priorCount = Math.max(
      priorRun.priorCountsByYard.get(config.yard.code) ?? 0,
      priorVehicles.length,
    );

    if (
      priorCount >= 20 &&
      state.observedCardTotal < Math.ceil(priorCount * PRIOR_INVENTORY_COVERAGE_FLOOR)
    ) {
      return {
        yardCode: config.yard.code,
        reason: "below-minimum-floor",
        detail: `${config.source} model pages listed ${state.observedCardTotal} cards against ${priorCount} prior live vehicles (${((state.observedCardTotal / priorCount) * 100).toFixed(1)}%), below the ${(PRIOR_INVENTORY_COVERAGE_FLOOR * 100).toFixed(0)}% prior-run floor.`,
      };
    }
  }

  return null;
}

interface ModelStateUpdate {
  readonly state: UrgMakeModelState | undefined;
  readonly isFinalModelPage: boolean;
}

export function createUrgMakeModelSource(
  config: UrgMakeModelSourceConfig,
): SourceDefinition<UrgMakeModelRow, UrgMakeModelState> {
  const origin = config.site.baseUrl.replace(/\/$/u, "");
  const ownerPages = config.ownerPages ?? [];

  const makesRequest = (isOpening: boolean) =>
    buildPageRequest(config, {
      key: "makes",
      kind: "directory",
      url: `${origin}${config.makesPath}`,
      isOpening,
    });

  const ownerRequest = (page: UrgOwnerPageConfig, index: number) =>
    buildPageRequest(config, {
      key: `owner:${page.key}`,
      kind: "owner-guard",
      url: `${origin}${page.path}`,
      isOpening: index === 0,
    });

  return {
    source: config.source,
    realVinConflictPolicy: "quarantine-on-identity-mismatch",
    yards: { kind: "static", yards: [config.yard] },
    site: config.site,

    start() {
      const firstOwner = ownerPages[0];

      return {
        pages: firstOwner !== undefined ? [ownerRequest(firstOwner, 0)] : [makesRequest(true)],
        initialState: {
          makes: [],
          pendingMakeMenus: 0,
          arrivalsEnqueued: false,
          expectedBadgeTotal: 0,
          coveredBadgeTotal: 0,
          unreachableBadgeTotal: 0,
          observedCardTotal: 0,
          publishedModels: [],
          modelIndex: {},
        },
      };
    },

    read(page, body, ctx) {
      const docCheck = verifyCompleteHtml(body.body, {
        ...config.documentGuard,
        origin,
        requestUrl: page.url,
        expectedUrgId: config.expectedUrgId,
      });

      if (!docCheck.ok) {
        if (docCheck.isOwnerFailure || page.kind === "owner-guard") {
          return {
            yardGuardFailure: {
              yardCode: config.yard.code,
              reason: "owner-or-config-changed",
              detail: `${page.key}: ${docCheck.reason}`,
            },
          };
        }

        throw new Error(`${page.key}: ${docCheck.reason}`);
      }

      const html = docCheck.html;

      if (page.key.startsWith("owner:")) {
        const ownerKey = page.key.slice("owner:".length);
        const ownerIdx = ownerPages.findIndex((o) => o.key === ownerKey);
        const ownerCfg = ownerIdx >= 0 ? ownerPages[ownerIdx] : undefined;

        if (ownerCfg === undefined) {
          throw new Error(`Unknown owner guard page "${page.key}".`);
        }

        const err = ownerCfg.verify?.(body.body, html) ?? null;

        if (err !== null) {
          return {
            yardGuardFailure: {
              yardCode: config.yard.code,
              reason: "owner-or-config-changed",
              detail: `${page.key}: ${err}`,
            },
          };
        }

        const nextOwner = ownerPages[ownerIdx + 1];

        return {
          contacts: pageContacts(config.yard.code, body.body, ownerCfg.contactFields),
          next:
            nextOwner !== undefined
              ? [ownerRequest(nextOwner, ownerIdx + 1)]
              : [makesRequest(false)],
        };
      }

      if (page.key === "makes") {
        const parsed = parseUrgDirectory(
          html,
          "makes",
          origin,
          config.directory,
          config.cards.continuation,
        );

        const priorMakesFailure = checkMakeDirectoryAgainstPrior(
          config,
          parsed.controls,
          ctx.priorRun,
        );

        if (priorMakesFailure !== null) {
          return { yardGuardFailure: priorMakesFailure };
        }

        const nextPages = parsed.controls.map((make) => {
          const reqPath =
            config.makeTrailingSlash === true && !make.path.endsWith("/")
              ? `${make.path}/`
              : make.path;

          return buildPageRequest(config, {
            key: `make:${make.path}`,
            kind: "directory",
            url: `${origin}${reqPath}`,
          });
        });

        const nextState: UrgMakeModelState = {
          makes: parsed.controls.map((m) => ({ path: m.path, label: m.label, count: m.count })),
          pendingMakeMenus: parsed.controls.length,
          arrivalsEnqueued: false,
          expectedBadgeTotal: 0,
          coveredBadgeTotal: 0,
          unreachableBadgeTotal: 0,
          observedCardTotal: 0,
          publishedModels: [],
          modelIndex: {},
        };

        return {
          contacts: pageContacts(config.yard.code, body.body, config.contactFields),
          next: nextPages,
          state: nextState,
        };
      }

      if (page.key.startsWith("make:")) {
        const makePath = page.key.slice("make:".length);
        const makeEntry = ctx.state.makes.find((m) => m.path === makePath);

        if (makeEntry === undefined) {
          throw new Error(`Unknown make directory "${makePath}".`);
        }

        const parentControl: UrgControl = {
          path: makeEntry.path,
          label: makeEntry.label,
          count: makeEntry.count,
        };

        const parsed = parseUrgDirectory(
          html,
          "models",
          origin,
          config.directory,
          config.cards.continuation,
          parentControl,
        );

        if (parsed.nativeEmpty && makeEntry.count > 0) {
          return {
            yardGuardFailure: {
              yardCode: config.yard.code,
              reason: "claimed-total-mismatch",
              detail: `Make ${makeEntry.path} advertises ${makeEntry.count} donor(s) but its model directory is empty.`,
            },
          };
        }

        const nextModelIndex = { ...ctx.state.modelIndex };

        const nextPublished =
          config.arrivalsPage?.needsPublishedModels === true ? [...ctx.state.publishedModels] : [];

        const modelPages: PageRequest[] = [];
        let addedBadgeTotal = 0;

        for (const model of parsed.controls) {
          const modelKey = `model:${model.path}`;

          let reqPath =
            config.records.rewriteAmpersandModelRoutes === true
              ? rewriteIisModelRoute(model.path).requestPath
              : model.path;

          if (
            config.records.encodeParenthesesInModelRoutes === true &&
            config.records.literalParenthesisModelRoutes?.includes(model.path) !== true
          ) {
            reqPath = reqPath.replaceAll("(", "%28").replaceAll(")", "%29");
          }

          if (nextModelIndex[modelKey] === undefined) {
            addedBadgeTotal += model.count;
          }

          nextModelIndex[modelKey] = {
            makePath: makeEntry.path,
            makeLabel: makeEntry.label,
            modelPath: model.path,
            modelLabel: model.label,
            count: model.count,
          };

          if (config.arrivalsPage?.needsPublishedModels === true) {
            nextPublished.push({
              makeLabel: makeEntry.label,
              modelLabel: model.label,
              modelPath: model.path,
            });
          }

          modelPages.push(
            buildPageRequest(config, {
              key: modelKey,
              kind: "listing",
              url: `${origin}${reqPath}`,
              slice: {
                key: model.path,
                make: makeEntry.label,
                model: model.label,
              },
            }),
          );
        }

        const remaining = Math.max(0, ctx.state.pendingMakeMenus - 1);

        const enqueueArrivalsNow =
          remaining === 0 && !ctx.state.arrivalsEnqueued && config.arrivalsPage !== undefined;

        const nextState: UrgMakeModelState = {
          makes: ctx.state.makes,
          pendingMakeMenus: remaining,
          arrivalsEnqueued: ctx.state.arrivalsEnqueued || enqueueArrivalsNow,
          expectedBadgeTotal: ctx.state.expectedBadgeTotal + addedBadgeTotal,
          coveredBadgeTotal: ctx.state.coveredBadgeTotal,
          unreachableBadgeTotal: ctx.state.unreachableBadgeTotal,
          observedCardTotal: ctx.state.observedCardTotal,
          publishedModels: nextPublished,
          modelIndex: nextModelIndex,
        };

        if (remaining === 0) {
          const modelMenuFailure = checkModelMenuBadgeTotal(config, nextState);

          if (modelMenuFailure !== null) {
            return { yardGuardFailure: modelMenuFailure, state: nextState };
          }

          if (Object.keys(nextModelIndex).length === 0) {
            const coverageFailure = checkFinalizationCoverage(config, nextState, ctx.priorRun);

            if (coverageFailure !== null) {
              return { yardGuardFailure: coverageFailure, state: nextState };
            }
          }
        }

        if (enqueueArrivalsNow && config.arrivalsPage !== undefined) {
          const arrivalsReq = buildPageRequest(config, {
            key: "arrivals",
            kind: "listing",
            url: `${origin}${config.arrivalsPage.path}`,
          });

          // Enqueue arrivals before model pages so arrivals-only cars and
          // arrival Enter/Arrive dates take precedence in the first sighting.
          return {
            next: [arrivalsReq, ...modelPages],
            nextPlacement: "front",
            state: nextState,
          };
        }

        return { next: modelPages, state: nextState };
      }

      const isArrivals = page.key === "arrivals";
      const modelMeta = isArrivals ? undefined : ctx.state.modelIndex?.[page.key];

      if (!isArrivals && modelMeta === undefined) {
        throw new Error(`Missing model metadata for "${page.key}".`);
      }

      if (isArrivals && config.arrivalsPage?.verifyRaw !== undefined) {
        const arrivalsErr = config.arrivalsPage.verifyRaw(body.body, html);

        if (arrivalsErr !== null) {
          return {
            yardGuardFailure: {
              yardCode: config.yard.code,
              reason: "owner-or-config-changed",
              detail: `arrivals: ${arrivalsErr}`,
            },
          };
        }
      }

      const nextModelState = (pageCardCount: number, unreachableCount = 0): ModelStateUpdate => {
        if (isArrivals) return { state: undefined, isFinalModelPage: false };

        const { [page.key]: _removed, ...restIndex } = ctx.state.modelIndex;

        const nextState: UrgMakeModelState = {
          ...ctx.state,
          coveredBadgeTotal:
            ctx.state.coveredBadgeTotal + Math.min(pageCardCount, modelMeta?.count ?? 0),
          unreachableBadgeTotal: ctx.state.unreachableBadgeTotal + unreachableCount,
          observedCardTotal: ctx.state.observedCardTotal + pageCardCount,
          modelIndex: restIndex,
        };

        return {
          state: nextState,
          isFinalModelPage: ctx.state.pendingMakeMenus === 0 && Object.keys(restIndex).length === 0,
        };
      };

      const parsedPage = parseUrgDonorPage(
        html,
        isArrivals
          ? { kind: "arrivals" }
          : {
              kind: "model",
              make: {
                path: modelMeta?.makePath ?? "",
                label: modelMeta?.makeLabel ?? "",
                count: 0,
              },
              model: {
                path: modelMeta?.modelPath ?? "",
                label: modelMeta?.modelLabel ?? "",
                count: modelMeta?.count ?? 0,
              },
            },
        config.cards,
      );

      if (parsedPage.nativeEmpty) {
        if (isArrivals) {
          return { empty: { kind: "confirmed-empty" } };
        }

        // A model can sell out between its menu and this page.
        const isAllowlistedUnreachable =
          (modelMeta?.count ?? 0) > 0 &&
          config.records.unreachableModelRoutes?.includes(modelMeta?.modelPath ?? "") === true;

        const updated = nextModelState(0, isAllowlistedUnreachable ? (modelMeta?.count ?? 0) : 0);
        const maxBadge = config.records.maxEmptyModelBadge;

        if (
          !isAllowlistedUnreachable &&
          maxBadge !== undefined &&
          (modelMeta?.count ?? 0) > maxBadge
        ) {
          return {
            yardGuardFailure: {
              yardCode: config.yard.code,
              reason: "claimed-total-mismatch",
              detail: `Badged model ${modelMeta?.modelPath ?? page.key} (count=${modelMeta?.count ?? 0}) returned empty.`,
            },
            state: updated.state,
          };
        }

        if (updated.isFinalModelPage && updated.state !== undefined) {
          const coverageFailure = checkFinalizationCoverage(config, updated.state, ctx.priorRun);

          if (coverageFailure !== null) {
            return { yardGuardFailure: coverageFailure, state: updated.state };
          }
        }

        const emptyOutcome: ReadOutcome<UrgMakeModelRow, UrgMakeModelState> = {
          empty: { kind: "confirmed-empty" },
          state: updated.state,
        };

        return emptyOutcome;
      }

      const updated = nextModelState(parsedPage.cards.length);

      if (updated.isFinalModelPage && updated.state !== undefined) {
        const coverageFailure = checkFinalizationCoverage(config, updated.state, ctx.priorRun);

        if (coverageFailure !== null) {
          return { yardGuardFailure: coverageFailure, state: updated.state };
        }
      }

      const stockFilter = config.records.stockFilter;
      let cardsToAssess = parsedPage.cards;

      if (stockFilter !== undefined) {
        for (const card of parsedPage.cards) {
          const nonEmptyStocks = [...new Set(card.stocks.map((s) => s.trim()).filter(Boolean))];

          if (nonEmptyStocks.length > 1) {
            throw new Error(
              `Conflicting stock codes (${nonEmptyStocks.join(", ")}) on donor card; donor eligibility cannot be established.`,
            );
          }
        }

        cardsToAssess = parsedPage.cards.filter((card) => stockFilter.test(card.stock));

        if (cardsToAssess.length === 0) {
          return {
            empty: { kind: "confirmed-empty" },
            state: updated.state,
          };
        }
      }

      const assessed = cardsToAssess.map((card) =>
        assessCard(
          card,
          isArrivals
            ? { kind: "arrivals" }
            : {
                kind: "model",
                makePath: modelMeta?.makePath ?? "",
                makeLabel: modelMeta?.makeLabel ?? "",
                modelPath: modelMeta?.modelPath ?? "",
                modelLabel: modelMeta?.modelLabel ?? "",
              },
          ctx.state,
          config,
        ),
      );

      if (assessed.some((a) => a.foreignSpill)) {
        return {
          yardGuardFailure: {
            yardCode: config.yard.code,
            reason: "owner-or-config-changed",
            detail: `${page.key}: detected foreign CloudFront supplier image spill.`,
          },
        };
      }

      // Same-page VIN and destination conflict quarantine.
      const vinSigs = new Map<string, Set<string>>();
      const destVins = new Map<string, Set<string>>();

      for (const item of assessed) {
        for (const v of item.validVins) {
          const sigs = vinSigs.get(v) ?? new Set<string>();
          sigs.add(item.identitySignature);
          vinSigs.set(v, sigs);
        }

        if (item.destinationHref !== null) {
          const vins = destVins.get(item.destinationHref) ?? new Set<string>();

          for (const v of item.validVins) vins.add(v);
          destVins.set(item.destinationHref, vins);
        }
      }

      const conflictingVins = new Set<string>();

      for (const [v, sigs] of vinSigs) {
        if (sigs.size > 1) conflictingVins.add(v);
      }

      for (const vins of destVins.values()) {
        if (vins.size > 1) {
          for (const v of vins) conflictingVins.add(v);
        }
      }

      const cars: RawRowObservation<UrgMakeModelRow>[] = [];
      const rejected: RejectedRowObservation[] = [];

      for (const item of assessed) {
        const isConflicting = item.validVins.some((v) => conflictingVins.has(v));

        if (item.row === null || isConflicting) {
          const vinForReject = item.row?.vin ?? item.validVins[0] ?? null;
          const extraVins = item.validVins.filter((v) => v !== vinForReject);

          rejected.push({
            yardCode: config.yard.code,
            vin: vinForReject,
            reason: isConflicting ? "same-page-identity-conflict" : (item.reason ?? "invalid-row"),
            context: {
              stockNumber: item.card.stock.length > 0 ? item.card.stock : null,
              partialVin: item.card.vin,
              year: /^\d{4}$/u.test(item.card.year) ? Number(item.card.year) : null,
              make: modelMeta?.makeLabel ?? null,
              model: modelMeta?.modelLabel ?? null,
              detailsUrl: item.destinationHref,
              extraVins: extraVins.length > 0 ? extraVins : undefined,
            },
          });
          continue;
        }

        cars.push({
          yardCode: config.yard.code,
          identityKey: item.row.vin,
          row: item.row,
        });
      }

      const outcome: ReadOutcome<UrgMakeModelRow, UrgMakeModelState> = {
        cars,
        rejected,
        empty: cars.length === 0 && rejected.length > 0 ? { kind: "confirmed-empty" } : undefined,
        state: updated.state,
      };

      return outcome;
    },

    toVehicle(row, yard) {
      return VehicleResult.accepted({
        source: config.source,
        vin: row.vin,
        year: row.year,
        make: row.make,
        model: row.model,
        color: row.color,
        stockNumber: row.stockNumber,
        imageUrl: row.imageUrl,
        availableDate: row.availableDate,
        locationCode: yard.code,
        locationName: yard.name,
        locationCity: yard.city,
        state: yard.stateName,
        stateAbbr: yard.state,
        lat: yard.lat ?? 0,
        lng: yard.lng ?? 0,
        section: null,
        row: row.row,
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
}
