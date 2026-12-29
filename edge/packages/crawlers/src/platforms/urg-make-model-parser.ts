/**
 * Directory and donor-card parsers for URG IIS Make/Model tree catalogs.
 *
 * Supports both URG IIS frontend templates:
 * - "premium": `aps-la-grid` / `aps-la-card-premium` (`central`, `aviation`, `scotts`, `jimsimport`, `calton`)
 * - "classic": `card-deck` / `card-price` / `car-details` (`chaz`, `aplus`, `denton`, `oem`, `pratt`, `urgiis`)
 */

import {
  assertNoContinuation,
  decodeHtmlText,
  extractBalancedElements,
  extractSingleDiv,
  hasHtmlClass,
  normalizeComparisonToken,
  parseBrowsePath,
  readHtmlAttribute,
  readRawAttribute,
  type ContinuationGuardOptions,
} from "./urg-make-model-html.ts";

export interface UrgControl {
  readonly path: string;
  readonly label: string;
  readonly count: number;
}

export type UrgDirectoryStyle = "premium-links" | "menu-list-id" | "classic-menu";

export type UrgCardStyle = "premium" | "classic";

export interface UrgDirectoryConfig {
  readonly style: UrgDirectoryStyle;
  readonly routePrefix: "/parts" | "/used-parts";
  readonly requireIisCont?: boolean | undefined;
  readonly requireIisContOnModels?: boolean | undefined;
  readonly requireApsPartsMain?: boolean | undefined;
  readonly requireMakesMenuContainer?: boolean | undefined;
  readonly requireModelMenuId?: boolean | undefined;
  readonly requireCenterBlockClass?: boolean | undefined;
  readonly allowTrailingSlash?: boolean | undefined;
  readonly requireAbsoluteHref?: boolean | undefined;
  readonly excludePaths?: readonly string[] | undefined;
  readonly maxMakes?: number | undefined;
  readonly maxModels?: number | undefined;
  readonly allowEmptyModelMenu?: boolean | undefined;
  readonly forbidDonorCardsInDirectory?: boolean | undefined;
}

export interface UrgCardParseConfig {
  readonly style: UrgCardStyle;
  readonly origin: string;
  readonly routePrefix: "/parts" | "/used-parts";
  readonly maxCardsPerPage: number;
  readonly requireIisContOnModels?: boolean | undefined;
  readonly requireApsPartsMainOnModels?: boolean | undefined;
  readonly requireCardDeck?: boolean | undefined;
  readonly requireGrid?: boolean | undefined;
  readonly requireWrapperParity?: boolean | undefined;
  readonly requireCarDetailsParity?: boolean | undefined;
  readonly requireCardLinkParity?: boolean | undefined;
  readonly includePartsButtonDestination?: boolean | undefined;
  readonly includePartsPathLinks?: boolean | undefined;
  readonly requireExactSeePartsText?: boolean | undefined;
  readonly detailsFieldDelimiter?: "br" | "next-b" | undefined;
  readonly requireAllBoldLabelsMatched?: boolean | undefined;
  readonly allowDuplicateDetailsFields?: boolean | undefined;
  readonly imageMode:
    | "premium-img-lazy-or-src"
    | "premium-img-src-only"
    | "premium-img-wrap-src"
    | "premium-all-imgs-src"
    | "classic-card-img-primary"
    | "classic-data-src-all"
    | "classic-all-imgs";
  readonly dateLabels?: readonly string[] | undefined;
  readonly readColorAndRow?: boolean | undefined;
  readonly extractInquiries?: boolean | undefined;
  readonly emptyMarker:
    | "none"
    | "aps-no-results-block-error"
    | "aps-no-results-message"
    | "sorry-not-found"
    | "h3-no-results"
    | "text-no-results"
    | "alert-warning-no-results";
  readonly emptyHeadingTag?: "h1" | "h2" | undefined;
  readonly emptyHeadingSuffix?: string | undefined;
  readonly allowAmpersandEmptyHeadingVariant?: boolean | undefined;
  readonly requireAwaitingPartoutBanner?: boolean | undefined;
  readonly modelBindingMode?: "none" | "breadcrumb-or-h1" | "strict-breadcrumb" | undefined;
  readonly arrivalsRegionClass?: string | undefined;
  readonly arrivalsFallbackRegionClass?: string | undefined;
  readonly arrivalsTitle?: string | undefined;
  readonly arrivalsRequiredText?: string | undefined;
  readonly arrivalsAllowNoResultsParagraph?: boolean | undefined;
  readonly allowEmptyArrivals?: boolean | undefined;
  readonly arrivalsCountSpanId?: string | undefined;
  readonly arrivalsRequireCardDeckContainer?: boolean | undefined;
  readonly continuation: ContinuationGuardOptions;
}

export interface UrgParsedCard {
  readonly vin: string | null;
  readonly vins: readonly string[];
  readonly year: string;
  readonly years: readonly string[];
  readonly title: string;
  readonly titles: readonly string[];
  readonly stock: string;
  readonly stocks: readonly string[];
  readonly cardId: string | null;
  readonly destinations: readonly string[];
  readonly images: readonly string[];
  readonly availableDate: string | null;
  readonly color: string | null;
  readonly row: string | null;
  readonly inquiries: readonly string[];
}

export interface UrgParsedDonorPage {
  readonly cards: readonly UrgParsedCard[];
  readonly nativeEmpty: boolean;
}

export type UrgDonorPageContext =
  | { readonly kind: "arrivals" }
  | {
      readonly kind: "model";
      readonly make: UrgControl;
      readonly model: UrgControl;
    };

const AWAITING_PARTOUT_TEXT =
  "Some vehicles may not show parts available if we haven't parted them out yet.";

const NO_RESULTS_H3_RE = /^No Results Found\. Try Browsing Our Parts Or Search Again$/iu;
const NO_RESULTS_TEXT_RE = /No Results Found\. Try Browsing Our Parts Or Search Again/iu;

function oneElementText(html: string, tagName: string, className: string): string {
  const matches = extractBalancedElements(html, tagName, (tag) => hasHtmlClass(tag, className));

  if (matches.length > 1) {
    throw new Error(`Repeated <${tagName} class="${className}"> field.`);
  }

  return decodeHtmlText(matches[0]?.body ?? "");
}

function countElementsWithClass(html: string, className: string): number {
  let count = 0;

  for (const [tag] of html.matchAll(/<[a-z][\w-]*\b[^>]*>/giu)) {
    if (hasHtmlClass(tag, className)) count += 1;
  }

  return count;
}

function selectApsMain(html: string, expectedType: "makes" | "models" | "vehicles"): string {
  const block = extractSingleDiv(
    html,
    (tag) => hasHtmlClass(tag, "aps-parts-main"),
    `aps-parts-main[data-type=${expectedType}]`,
    { rejectNestedMatch: true },
  );

  if (readHtmlAttribute(block.tag, "data-type") !== expectedType) {
    throw new Error(
      `Expected aps-parts-main[data-type="${expectedType}"], got "${String(readHtmlAttribute(block.tag, "data-type"))}".`,
    );
  }

  return block.body;
}

export interface UrgParsedDirectory {
  readonly controls: readonly UrgControl[];
  readonly nativeEmpty: boolean;
}

export function parseUrgDirectory(
  html: string,
  kind: "makes" | "models",
  origin: string,
  config: UrgDirectoryConfig,
  continuation: ContinuationGuardOptions,
  parent?: UrgControl,
): UrgParsedDirectory {
  let regionHtml = html;

  const needsIisCont =
    config.requireIisCont === true || (kind === "models" && config.requireIisContOnModels === true);

  if (needsIisCont) {
    regionHtml = extractSingleDiv(
      html,
      (tag) => readHtmlAttribute(tag, "id") === "iiscont",
      "#iiscont",
      { rejectNestedMatch: true },
    ).body;
    assertNoContinuation(regionHtml, continuation);
  }

  if (config.requireApsPartsMain === true) {
    regionHtml = selectApsMain(regionHtml, kind);
    assertNoContinuation(regionHtml, continuation);
  } else if (!needsIisCont) {
    assertNoContinuation(html, continuation);
  }

  if (config.forbidDonorCardsInDirectory === true) {
    if (
      countElementsWithClass(html, "aps-la-card-premium") > 0 ||
      countElementsWithClass(html, "aps-la-card-wrapper") > 0 ||
      countElementsWithClass(html, "card-price") > 0 ||
      countElementsWithClass(html, "car-details") > 0
    ) {
      throw new Error("Directory page unexpectedly contains donor cards.");
    }
  }

  const depth: 1 | 2 = kind === "makes" ? 1 : 2;
  const controls: UrgControl[] = [];

  if (config.style === "premium-links") {
    const expectedClass = kind === "makes" ? "aps-make-link" : "aps-model-link";
    let menuHtml = regionHtml;

    if (kind === "makes" && config.requireMakesMenuContainer === true) {
      menuHtml = extractSingleDiv(
        regionHtml,
        (tag) => hasHtmlClass(tag, "iisMakesMenu"),
        ".iisMakesMenu",
      ).body;
    } else if (kind === "models" && config.requireModelMenuId === true) {
      menuHtml = extractSingleDiv(
        regionHtml,
        (tag) => readHtmlAttribute(tag, "id") === "menumodellist",
        "#menumodellist",
      ).body;
    }

    for (const match of menuHtml.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a\s*>/giu)) {
      const tag = match[1] ?? "";
      const body = match[2] ?? "";

      if (
        config.requireApsPartsMain !== true &&
        hasHtmlClass(tag, "iis-center-block") &&
        !hasHtmlClass(tag, expectedClass)
      ) {
        throw new Error("Directory contains an unclassified iis-center-block control.");
      }

      if (!hasHtmlClass(tag, expectedClass)) continue;

      const label = oneElementText(body, "span", "aps-make-link__label");
      const countRaw = oneElementText(body, "span", "aps-make-link__count");
      const href = readHtmlAttribute(tag, "href") ?? "";

      const path = parseBrowsePath(href, origin, config.routePrefix, depth, {
        allowTrailingSlash: config.allowTrailingSlash,
        excludePaths: config.excludePaths,
        requireAbsolute: config.requireAbsoluteHref,
      });

      if (
        path === null ||
        label.length === 0 ||
        !/^\d+$/u.test(countRaw) ||
        (parent !== undefined && !path.startsWith(`${parent.path.replace(/\/$/u, "")}/`))
      ) {
        throw new Error(`Invalid directory control (${href}, ${label}, ${countRaw}).`);
      }

      controls.push({ path, label, count: Number(countRaw) });
    }
  } else if (config.style === "menu-list-id") {
    const menuHtml = extractSingleDiv(
      regionHtml,
      (tag) =>
        kind === "makes"
          ? hasHtmlClass(tag, "iisMakesMenu")
          : readHtmlAttribute(tag, "id") === "menumodellist",
      kind === "makes" ? ".iisMakesMenu" : "#menumodellist",
    ).body;

    const rows = extractBalancedElements(menuHtml, "li");
    const links = extractBalancedElements(menuHtml, "a");

    if (rows.length === 0 || rows.length !== links.length) {
      throw new Error(`Menu list row/link mismatch (${rows.length} vs ${links.length}).`);
    }

    for (const row of rows) {
      const anchors = extractBalancedElements(row.body, "a");

      const labels = extractBalancedElements(row.body, "span", (t) =>
        hasHtmlClass(t, "aps-make-link__label"),
      );

      const badges = extractBalancedElements(row.body, "span", (t) => hasHtmlClass(t, "badge"));
      const idLabel = readHtmlAttribute(row.tag, "id");
      const countRaw = decodeHtmlText(badges[0]?.body ?? "");
      const href = readHtmlAttribute(anchors[0]?.tag ?? "", "href") ?? "";

      const path = parseBrowsePath(href, origin, config.routePrefix, depth, {
        allowTrailingSlash: config.allowTrailingSlash,
        excludePaths: config.excludePaths,
      });

      if (
        path === null ||
        idLabel === null ||
        idLabel.length === 0 ||
        anchors.length !== 1 ||
        labels.length !== 1 ||
        badges.length !== 1 ||
        !/^\d+$/u.test(countRaw) ||
        decodeHtmlText(labels[0]?.body ?? "") !== idLabel.replaceAll("_", " ") ||
        (parent !== undefined && !path.startsWith(`${parent.path.replace(/\/$/u, "")}/`))
      ) {
        throw new Error(`Invalid menu-list-id control (${href}, ${String(idLabel)}, ${countRaw}).`);
      }

      controls.push({ path, label: idLabel, count: Number(countRaw) });
    }
  } else {
    const menuPredicate = (tag: string) =>
      kind === "makes"
        ? hasHtmlClass(tag, "iisMakesMenu")
        : readHtmlAttribute(tag, "id") === "menumodellist";

    const hasEmptyH3 = extractBalancedElements(regionHtml, "h3").some((h3) =>
      NO_RESULTS_H3_RE.test(decodeHtmlText(h3.body)),
    );

    if (
      kind === "models" &&
      config.allowEmptyModelMenu === true &&
      hasEmptyH3 &&
      extractBalancedElements(regionHtml, "div", menuPredicate).length === 0
    ) {
      return { controls: [], nativeEmpty: true };
    }

    let menuHtml = regionHtml;

    if (kind === "makes" && config.requireMakesMenuContainer === true) {
      menuHtml = extractSingleDiv(regionHtml, menuPredicate, ".iisMakesMenu").body;
    } else if (kind === "models" && config.requireModelMenuId === true) {
      menuHtml = extractSingleDiv(regionHtml, menuPredicate, "#menumodellist").body;
    }

    const anchors = extractBalancedElements(menuHtml, "a");

    if (hasEmptyH3 && anchors.length > 0 && config.allowEmptyModelMenu === true) {
      throw new Error("Empty model directory contradicts published menu anchors.");
    }

    for (const anchor of anchors) {
      if (
        config.requireCenterBlockClass === true &&
        !hasHtmlClass(anchor.tag, "iis-center-block")
      ) {
        continue;
      }

      const badges = extractBalancedElements(anchor.body, "span", (t) => hasHtmlClass(t, "badge"));
      const countRaw = decodeHtmlText(badges[0]?.body ?? "");

      const label = decodeHtmlText(
        anchor.body.replace(
          /(<span\b[^>]*>)[\s\S]*?<\/span\s*>/giu,
          (literal: string, spanTag: string) => (hasHtmlClass(spanTag, "badge") ? "" : literal),
        ),
      );

      const href = readHtmlAttribute(anchor.tag, "href") ?? "";

      const path = parseBrowsePath(href, origin, config.routePrefix, depth, {
        allowTrailingSlash: config.allowTrailingSlash,
        excludePaths: config.excludePaths,
      });

      if (
        path === null ||
        badges.length !== 1 ||
        label.length === 0 ||
        !/^\d+$/u.test(countRaw) ||
        (parent !== undefined && !path.startsWith(`${parent.path.replace(/\/$/u, "")}/`))
      ) {
        throw new Error(`Invalid classic directory control (${href}, ${label}, ${countRaw}).`);
      }

      controls.push({ path, label, count: Number(countRaw) });
    }
  }

  const maxControls = kind === "makes" ? (config.maxMakes ?? 1024) : (config.maxModels ?? 1024);
  const uniquePaths = new Set(controls.map((c) => c.path.replace(/\/$/u, "")));

  if (
    controls.length === 0 ||
    controls.length > maxControls ||
    uniquePaths.size !== controls.length
  ) {
    throw new Error(
      `Directory is empty, oversized, or repeats a destination (${controls.length} controls, ${uniquePaths.size} unique).`,
    );
  }

  return { controls, nativeEmpty: false };
}

function checkModelBinding(
  html: string,
  origin: string,
  make: UrgControl,
  model: UrgControl,
  mode: "none" | "breadcrumb-or-h1" | "strict-breadcrumb",
): void {
  if (mode === "none") return;

  if (!model.path.startsWith(`${make.path.replace(/\/$/u, "")}/`)) {
    throw new Error(`Model path "${model.path}" is outside make "${make.path}".`);
  }

  const expectedHref = `${origin}${model.path}`.replace(/\/$/u, "");
  const normModel = normalizeComparisonToken(model.label);
  const normMake = normalizeComparisonToken(make.label);

  if (mode === "strict-breadcrumb") {
    const ok = [...html.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a\s*>/giu)].some((m) => {
      const url = URL.parse(readHtmlAttribute(m[1] ?? "", "href") ?? "", origin);

      return (
        url?.origin === origin &&
        url.pathname === `${model.path}/` &&
        decodeHtmlText(m[2] ?? "") === model.label
      );
    });

    if (!ok) {
      throw new Error(`Model breadcrumb failed to bind "${model.path}" (${model.label}).`);
    }

    return;
  }

  const breadcrumbOk = [...html.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a\s*>/giu)].some((m) => {
    const tag = m[1] ?? "";

    if (!hasHtmlClass(tag, "breadcrumb-item")) return false;

    const url = URL.parse(readHtmlAttribute(tag, "href") ?? "", origin);

    return (
      url?.href.replace(/\/$/u, "") === expectedHref &&
      normalizeComparisonToken(decodeHtmlText(m[2] ?? "")) === normModel
    );
  });

  if (breadcrumbOk) return;

  const routeSlug = model.path.replace(/\/$/u, "").split("/").at(-1) ?? "";

  const normCandidates = [normModel, normalizeComparisonToken(routeSlug)].filter(
    (c) => c.length > 0,
  );

  const safeDecode = (raw: string): string => {
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  };

  const headingOk = [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/giu)].some((m) => {
    const rawHeading = decodeHtmlText(m[1] ?? "");
    const decodedHeading = safeDecode(rawHeading);
    const normHeading = normalizeComparisonToken(decodedHeading);

    if (!normHeading.includes(normMake)) return false;

    const headingWithoutMake = normHeading.replaceAll(normMake, "");

    return normCandidates.some((cand) => {
      if (normHeading.includes(cand)) return true;

      const candWithoutMake = cand.replaceAll(normMake, "");

      return candWithoutMake.length > 0 && headingWithoutMake.includes(candWithoutMake);
    });
  });

  if (!headingOk) {
    throw new Error(`Model heading/breadcrumb failed to bind ${make.label} ${model.label}.`);
  }
}

function checkEmptyModelHeading(
  html: string,
  make: UrgControl,
  model: UrgControl,
  tag: "h1" | "h2",
  suffix: string,
  allowAmpersandVariant: boolean,
): void {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}\\s*>`, "giu");
  const headings = [...html.matchAll(re)].map((m) => decodeHtmlText(m[1] ?? ""));
  const expected = new Set<string>([`Used ${make.label} ${model.label}${suffix}`.toLowerCase()]);

  if (model.label.startsWith(`${make.label} `)) {
    expected.add(`Used ${model.label}${suffix}`.toLowerCase());
  }

  if (allowAmpersandVariant) {
    for (const candidate of [...expected]) {
      if (candidate.includes("&")) {
        expected.add(candidate.replaceAll("&", "-and"));
      }
    }
  }

  if (!headings.some((h) => expected.has(h.toLowerCase()))) {
    throw new Error(
      `Empty model page heading does not match ${make.label} ${model.label} (found: ${headings.join(" | ")}).`,
    );
  }
}

function parsePremiumCards(
  html: string,
  context: UrgDonorPageContext,
  config: UrgCardParseConfig,
): UrgParsedDonorPage {
  let regionHtml = html;

  if (context.kind === "arrivals") {
    if (
      config.arrivalsRequiredText !== undefined &&
      !decodeHtmlText(html).includes(config.arrivalsRequiredText)
    ) {
      throw new Error(`Arrivals page missing required text "${config.arrivalsRequiredText}".`);
    }

    const regionClass = config.arrivalsRegionClass ?? "aps-latest-arrivals";

    const primaryRegions = extractBalancedElements(
      html,
      "div",
      (t) => hasHtmlClass(t, regionClass),
      { rejectNestedMatch: true },
    );

    if (primaryRegions.length === 1 && primaryRegions[0] !== undefined) {
      regionHtml = primaryRegions[0].body;
    } else if (primaryRegions.length === 0 && config.arrivalsFallbackRegionClass !== undefined) {
      const fallbackClass = config.arrivalsFallbackRegionClass;
      regionHtml = extractSingleDiv(
        html,
        (t) => hasHtmlClass(t, fallbackClass),
        `.${fallbackClass}`,
        { rejectNestedMatch: true },
      ).body;
    } else {
      throw new Error(
        `Expected exactly one .${regionClass} region (found ${primaryRegions.length}).`,
      );
    }

    assertNoContinuation(regionHtml, config.continuation);

    if (config.arrivalsAllowNoResultsParagraph === true) {
      const emptyParagraphs = extractBalancedElements(regionHtml, "p", (t) =>
        hasHtmlClass(t, "aps-la-no-results"),
      );

      if (
        emptyParagraphs.length === 1 &&
        decodeHtmlText(emptyParagraphs[0]?.body ?? "") === "No vehicles found." &&
        extractBalancedElements(regionHtml, "div", (t) => hasHtmlClass(t, "aps-la-card-premium"))
          .length === 0
      ) {
        return { cards: [], nativeEmpty: true };
      }

      if (emptyParagraphs.length > 0) {
        throw new Error("Arrivals aps-la-no-results marker is ambiguous.");
      }
    }
  } else {
    if (config.requireIisContOnModels === true) {
      regionHtml = extractSingleDiv(
        html,
        (t) => readHtmlAttribute(t, "id") === "iiscont",
        "#iiscont",
        { rejectNestedMatch: true },
      ).body;
      assertNoContinuation(regionHtml, config.continuation);
    }

    if (config.requireApsPartsMainOnModels === true) {
      regionHtml = selectApsMain(regionHtml, "vehicles");
      assertNoContinuation(regionHtml, config.continuation);
    } else if (config.requireIisContOnModels !== true) {
      assertNoContinuation(html, config.continuation);
    }

    if (
      config.emptyMarker === "aps-no-results-block-error" &&
      extractBalancedElements(regionHtml, "div", (t) =>
        hasHtmlClass(t, "aps-no-results-block"),
      ).some((block) =>
        decodeHtmlText(block.body).includes("No Results.. Try Browsing Our Parts Or Search Again"),
      )
    ) {
      throw new Error(
        `Model ${context.make.label} ${context.model.label} returned native No Results block.`,
      );
    }

    const sorryEmpty =
      config.emptyMarker === "sorry-not-found" &&
      decodeHtmlText(regionHtml).includes("Sorry Not Found On The Website, But We Can Get It!");

    const noResultsMsgEmpty =
      config.emptyMarker === "aps-no-results-message" &&
      (() => {
        const msgs = extractBalancedElements(regionHtml, "div", (t) =>
          hasHtmlClass(t, "aps-no-results__message"),
        );

        return (
          msgs.length === 1 &&
          decodeHtmlText(msgs[0]?.body ?? "") ===
            "No Results.. Try Browsing Our Parts Or Search Again"
        );
      })();

    const explicitEmpty = sorryEmpty || noResultsMsgEmpty;

    const initialBlocks = extractBalancedElements(
      regionHtml,
      "div",
      (t) => hasHtmlClass(t, "aps-la-card-premium"),
      { rejectNestedMatch: true },
    );

    if (explicitEmpty && initialBlocks.length === 0) {
      return { cards: [], nativeEmpty: true };
    }

    if (explicitEmpty && initialBlocks.length > 0) {
      throw new Error("Model page contradicts empty marker with donor cards.");
    }

    if (
      config.requireAwaitingPartoutBanner === true &&
      !decodeHtmlText(regionHtml).replaceAll("’", "'").includes(AWAITING_PARTOUT_TEXT)
    ) {
      throw new Error("Model page missing awaiting-partout donor scope statement.");
    }

    checkModelBinding(
      html,
      config.origin,
      context.make,
      context.model,
      config.modelBindingMode ?? "none",
    );
  }

  const blocks = extractBalancedElements(
    regionHtml,
    "div",
    (t) => hasHtmlClass(t, "aps-la-card-premium"),
    { rejectNestedMatch: true },
  );

  if (blocks.length === 0 || blocks.length > config.maxCardsPerPage) {
    throw new Error(
      `Premium donor list count (${blocks.length}) is empty or exceeds cap ${config.maxCardsPerPage}.`,
    );
  }

  if (config.requireGrid === true) {
    const grid = extractSingleDiv(
      regionHtml,
      (t) => hasHtmlClass(t, "aps-la-grid"),
      ".aps-la-grid",
      {
        rejectNestedMatch: true,
      },
    );

    const gridCards = extractBalancedElements(grid.body, "div", (t) =>
      hasHtmlClass(t, "aps-la-card-premium"),
    );

    if (gridCards.length !== blocks.length) {
      throw new Error("Donor cards exist outside .aps-la-grid.");
    }
  }

  if (config.requireWrapperParity === true) {
    const wrappers = extractBalancedElements(regionHtml, "div", (t) =>
      hasHtmlClass(t, "aps-la-card-wrapper"),
    );

    if (wrappers.length !== blocks.length) {
      throw new Error(`Card/wrapper count mismatch (${blocks.length} vs ${wrappers.length}).`);
    }
  }

  if (config.requireCarDetailsParity === true) {
    const detailsCount = extractBalancedElements(regionHtml, "div", (t) =>
      hasHtmlClass(t, "aps-la-car-details"),
    ).length;

    if (detailsCount !== blocks.length) {
      throw new Error(`Card/details count mismatch (${blocks.length} vs ${detailsCount}).`);
    }
  }

  if (config.requireCardLinkParity === true) {
    const allLinks = extractBalancedElements(regionHtml, "a", (t) =>
      hasHtmlClass(t, "aps-la-card-link-premium"),
    );

    if (allLinks.length !== blocks.length) {
      throw new Error(`Card/link count mismatch (${blocks.length} vs ${allLinks.length}).`);
    }
  }

  const cards = blocks.map(({ tag, body }): UrgParsedCard => {
    const cardLinks = extractBalancedElements(body, "a", (t) =>
      hasHtmlClass(t, "aps-la-card-link-premium"),
    );

    const destinations =
      config.includePartsButtonDestination === true
        ? extractBalancedElements(
            body,
            "a",
            (t) =>
              hasHtmlClass(t, "aps-la-card-link-premium") || hasHtmlClass(t, "aps-la-parts-btn"),
          ).map((a) => readHtmlAttribute(a.tag, "href") ?? "")
        : cardLinks.map((a) => readHtmlAttribute(a.tag, "href") ?? "");

    if (config.includePartsButtonDestination !== true && cardLinks.length !== 1) {
      throw new Error(`Premium donor card expected 1 link, found ${cardLinks.length}.`);
    }

    const identityScope =
      config.includePartsButtonDestination === true ? body : (cardLinks[0]?.body ?? body);

    const vinEls = extractBalancedElements(identityScope, "p", (t) =>
      hasHtmlClass(t, "aps-la-subtitle-premium--vin"),
    );

    const titleEls = extractBalancedElements(identityScope, "h3", (t) =>
      hasHtmlClass(t, "aps-la-title-premium"),
    );

    const yearEls = extractBalancedElements(identityScope, "div", (t) =>
      hasHtmlClass(t, "aps-la-right-val-premium"),
    );

    if (vinEls.length > 1 || titleEls.length > 1 || yearEls.length > 1) {
      throw new Error("Repeated required identity elements on premium donor card.");
    }

    const rawVin =
      vinEls.length === 1 ? decodeHtmlText(vinEls[0]?.body ?? "").replace(/^VIN:\s*/iu, "") : null;

    const title = decodeHtmlText(titleEls[0]?.body ?? "");
    const yearBody = yearEls[0]?.body ?? "";

    const year = decodeHtmlText(
      yearBody.replace(/<span\b[^>]*>[\s\S]*?<\/span\s*>/giu, ""),
    ).replace(/^Year\s*/iu, "");

    const stockRegions = extractBalancedElements(identityScope, "div", (t) =>
      hasHtmlClass(t, "aps-la-stat--stock"),
    );

    const stockVals = stockRegions.flatMap((sr) =>
      extractBalancedElements(sr.body, "div", (t) => hasHtmlClass(t, "aps-la-stat-value")).map(
        (v) => decodeHtmlText(v.body),
      ),
    );

    const uniqueStocks = [...new Set(stockVals)];
    const stock = uniqueStocks.length === 1 ? (uniqueStocks[0] ?? "") : "";

    let availableDate: string | null = null;

    const arriveRegions = extractBalancedElements(identityScope, "div", (t) =>
      hasHtmlClass(t, "aps-la-stat--arrive"),
    );

    if (arriveRegions.length === 1) {
      const dateVals = extractBalancedElements(arriveRegions[0]?.body ?? "", "div", (t) =>
        hasHtmlClass(t, "aps-la-stat-value"),
      );

      if (dateVals.length > 1) throw new Error("Repeated arrive date stat value.");
      const rawDate = decodeHtmlText(dateVals[0]?.body ?? "");
      availableDate = rawDate.length > 0 ? rawDate : null;
    } else if (arriveRegions.length > 1) {
      throw new Error("Repeated arrive date stat region.");
    } else {
      const enterDates: string[] = [];

      for (const stat of extractBalancedElements(identityScope, "div", (t) =>
        hasHtmlClass(t, "aps-la-stat-premium"),
      )) {
        const label = decodeHtmlText(
          extractBalancedElements(stat.body, "div", (t) => hasHtmlClass(t, "aps-la-stat-label"))[0]
            ?.body ?? "",
        ).toLowerCase();

        if (label !== "enter date") continue;

        for (const val of extractBalancedElements(stat.body, "div", (t) =>
          hasHtmlClass(t, "aps-la-stat-value"),
        )) {
          const text = decodeHtmlText(val.body);

          if (text.length > 0) enterDates.push(text);
        }
      }

      const uniqueDates = [...new Set(enterDates)];

      if (uniqueDates.length === 1) availableDate = uniqueDates[0] ?? null;
    }

    const images: string[] = [];

    if (config.imageMode === "premium-all-imgs-src") {
      for (const [imgTag] of body.matchAll(/<img\b[^>]*>/giu)) {
        try {
          const src = readHtmlAttribute(imgTag, "src");

          if (src !== null && src.length > 0) images.push(src);
        } catch {
          // Optional malformed image attributes cannot invalidate required identity.
        }
      }
    } else if (config.imageMode === "premium-img-wrap-src") {
      try {
        const wraps = extractBalancedElements(body, "div", (t) =>
          hasHtmlClass(t, "aps-la-img-wrap-premium"),
        );

        if (wraps.length === 1) {
          const imgs = [...(wraps[0]?.body ?? "").matchAll(/<img\b[^>]*>/giu)];

          if (imgs.length === 1) {
            const src = readHtmlAttribute(imgs[0]?.[0] ?? "", "src");

            if (src !== null) images.push(src);
          }
        }
      } catch {
        // Optional image attributes cannot invalidate required identity.
      }
    } else {
      const collected: (string | null)[] = [];

      for (const [imgTag] of body.matchAll(/<img\b[^>]*>/giu)) {
        try {
          if (!hasHtmlClass(imgTag, "aps-la-img-premium")) continue;

          const attr =
            config.imageMode === "premium-img-src-only"
              ? readHtmlAttribute(imgTag, "src")
              : (readHtmlAttribute(imgTag, "data-src") ?? readHtmlAttribute(imgTag, "src"));

          collected.push(attr);
        } catch {
          collected.push(null);
        }
      }

      if (config.imageMode === "premium-img-src-only") {
        const first = collected[0];

        if (first !== undefined && first !== null) images.push(first);
      } else {
        const distinct = new Set(collected);

        if (distinct.size === 1) {
          const only = [...distinct][0];

          if (only !== undefined && only !== null) images.push(only);
        }
      }
    }

    const cardId = readHtmlAttribute(tag, "id");

    return {
      vin: rawVin,
      vins: rawVin !== null ? [rawVin] : [],
      year,
      years: year.length > 0 ? [year] : [],
      title,
      titles: title.length > 0 ? [title] : [],
      stock,
      stocks: stock.length > 0 ? [stock] : [],
      cardId,
      destinations,
      images,
      availableDate,
      color: null,
      row: null,
      inquiries: [],
    };
  });

  return { cards, nativeEmpty: false };
}

function parseClassicCards(
  html: string,
  context: UrgDonorPageContext,
  config: UrgCardParseConfig,
): UrgParsedDonorPage {
  assertNoContinuation(html, config.continuation);

  if (context.kind === "arrivals" && config.arrivalsTitle !== undefined) {
    const titles = extractBalancedElements(html, "title");

    if (titles.length !== 1 || decodeHtmlText(titles[0]?.body ?? "") !== config.arrivalsTitle) {
      throw new Error(
        `Arrivals title mismatch: expected "${config.arrivalsTitle}", got "${decodeHtmlText(titles[0]?.body ?? "")}".`,
      );
    }
  }

  let regionHtml = html;

  if (context.kind === "model" && config.requireIisContOnModels === true) {
    regionHtml = extractSingleDiv(
      html,
      (t) => readHtmlAttribute(t, "id") === "iiscont",
      "#iiscont",
      { rejectNestedMatch: true },
    ).body;
  } else if (context.kind === "arrivals" && config.arrivalsRequireCardDeckContainer === true) {
    regionHtml = extractSingleDiv(html, (t) => hasHtmlClass(t, "card-deck"), ".card-deck").body;
  }

  const allPageCards = extractBalancedElements(html, "div", (t) => hasHtmlClass(t, "card-price"));
  const blocks = extractBalancedElements(regionHtml, "div", (t) => hasHtmlClass(t, "card-price"));

  if (allPageCards.length !== blocks.length) {
    throw new Error("Donor cards exist outside the selected inventory container.");
  }

  let isExplicitEmpty = false;

  if (config.emptyMarker === "h3-no-results") {
    isExplicitEmpty = extractBalancedElements(regionHtml, "h3").some((h3) =>
      NO_RESULTS_H3_RE.test(decodeHtmlText(h3.body)),
    );
  } else if (config.emptyMarker === "text-no-results") {
    isExplicitEmpty = NO_RESULTS_TEXT_RE.test(decodeHtmlText(regionHtml));
  } else if (config.emptyMarker === "alert-warning-no-results") {
    const alerts = extractBalancedElements(
      regionHtml,
      "div",
      (t) => hasHtmlClass(t, "alert-warning") && readHtmlAttribute(t, "role") === "alert",
    );

    isExplicitEmpty =
      alerts.length === 1 && NO_RESULTS_H3_RE.test(decodeHtmlText(alerts[0]?.body ?? ""));
  }

  if (context.kind === "model" && config.modelBindingMode !== undefined) {
    checkModelBinding(html, config.origin, context.make, context.model, config.modelBindingMode);
  }

  if (blocks.length === 0) {
    if (isExplicitEmpty && (context.kind === "model" || config.allowEmptyArrivals === true)) {
      if (context.kind === "model" && config.emptyHeadingTag !== undefined) {
        checkEmptyModelHeading(
          html,
          context.make,
          context.model,
          config.emptyHeadingTag,
          config.emptyHeadingSuffix ?? "",
          config.allowAmpersandEmptyHeadingVariant === true,
        );
      }

      return { cards: [], nativeEmpty: true };
    }

    throw new Error("Donor cards missing without an explicit native empty marker.");
  }

  if (isExplicitEmpty || blocks.length > config.maxCardsPerPage) {
    throw new Error(
      `Classic donor region contradictory or exceeds cap (${blocks.length} > ${config.maxCardsPerPage}).`,
    );
  }

  if (config.requireCardDeck === true) {
    const decks = extractBalancedElements(regionHtml, "div", (t) => hasHtmlClass(t, "card-deck"));

    if (decks.length !== 1) {
      throw new Error(`Expected 1 .card-deck, found ${decks.length}.`);
    }
  }

  if (config.requireCarDetailsParity === true) {
    const detailsCount = countElementsWithClass(regionHtml, "car-details");

    if (detailsCount !== blocks.length) {
      throw new Error(`Card/car-details count mismatch (${blocks.length} vs ${detailsCount}).`);
    }
  }

  if (
    context.kind === "model" &&
    config.requireAwaitingPartoutBanner === true &&
    !decodeHtmlText(regionHtml).replaceAll("’", "'").includes(AWAITING_PARTOUT_TEXT)
  ) {
    throw new Error("Model page missing awaiting-partout donor scope statement.");
  }

  const fieldRe =
    config.detailsFieldDelimiter === "next-b"
      ? /<b\b[^>]*>([\s\S]*?)<\/b\s*>([\s\S]*?)(?=<b\b|$)/giu
      : /<b\b[^>]*>([\s\S]*?)<\/b\s*>([\s\S]*?)<br\s*\/?\s*>/giu;

  const dateLabels = config.dateLabels ?? ["enter date"];

  const cards = blocks.map(({ tag, body }): UrgParsedCard => {
    const details = extractSingleDiv(
      body,
      (t) => hasHtmlClass(t, "car-details"),
      ".car-details",
    ).body;

    const fieldMap = new Map<string, string[]>();
    let parsedFieldCount = 0;

    for (const match of details.matchAll(fieldRe)) {
      parsedFieldCount += 1;

      const key = decodeHtmlText(match[1] ?? "")
        .replace(/\s*:\s*$/u, "")
        .toLowerCase();

      const val = decodeHtmlText(match[2] ?? "");
      const existing = fieldMap.get(key);

      if (existing !== undefined) {
        if (config.allowDuplicateDetailsFields === false) {
          throw new Error(`Repeated donor card field "${key}".`);
        }

        existing.push(val);
      } else {
        fieldMap.set(key, [val]);
      }
    }

    if (config.requireAllBoldLabelsMatched === true) {
      const boldCount = [...details.matchAll(/<b\b/giu)].length;

      if (boldCount !== parsedFieldCount) {
        throw new Error(
          `Donor card <b> label count mismatch (${boldCount} vs ${parsedFieldCount}).`,
        );
      }
    }

    const fieldValues = (label: string): readonly string[] => fieldMap.get(label) ?? [];

    const uniqueNonEmpty = (labels: readonly string[]): string | null => {
      const vals = [...new Set(labels.flatMap((l) => fieldValues(l)).map((v) => v.trim()))].filter(
        (v) => v.length > 0,
      );

      return vals.length === 1 ? (vals[0] ?? null) : null;
    };

    const rawVins = fieldValues("vin");
    const rawYears = fieldValues("year");
    const rawTitles = fieldValues("make/model");
    const rawStocks = fieldValues("stock");

    const singleField = (vals: readonly string[]) => {
      const distinct = [...new Set(vals.map((v) => v.trim()))];

      return distinct.length === 1 ? (distinct[0] ?? "") : "";
    };

    const anchors = extractBalancedElements(body, "a");
    const destinations: string[] = [];

    for (const anchor of anchors) {
      const label = decodeHtmlText(anchor.body);
      const href = readHtmlAttribute(anchor.tag, "href");

      if (config.includePartsPathLinks === true) {
        const parsed = href !== null ? URL.parse(href, config.origin) : null;

        if (
          /^See Parts\b/u.test(label) ||
          parsed?.pathname.startsWith(`${config.routePrefix}/`) === true
        ) {
          destinations.push(parsed?.href ?? href ?? "");
        }
      } else if (
        config.requireExactSeePartsText === true
          ? label === "See Parts"
          : /^See Parts\b/u.test(label)
      ) {
        if (href !== null) destinations.push(href);
      }
    }

    const inquiries: string[] = [];

    if (config.extractInquiries === true) {
      for (const [elTag] of body.matchAll(/<[^/!][^>]*>/gu)) {
        const val = readRawAttribute(elTag, "data-vehicle");

        if (val !== null) inquiries.push(decodeHtmlText(val));
      }
    }

    const images: string[] = [];

    if (config.imageMode === "classic-card-img-primary") {
      const cardImg = extractBalancedElements(body, "div", (t) => hasHtmlClass(t, "card-img"))[0]
        ?.body;

      const primary =
        cardImg !== undefined ? [...cardImg.matchAll(/<img\b[^>]*>/giu)][0]?.[0] : undefined;

      if (primary !== undefined) {
        try {
          const val = readHtmlAttribute(primary, "data-src") ?? readHtmlAttribute(primary, "src");

          if (val !== null) images.push(val);
        } catch {
          // Malformed optional image attributes cannot erase required identity.
        }
      }
    } else if (config.imageMode === "classic-data-src-all") {
      for (const [imgTag] of body.matchAll(/<img\b[^>]*>/giu)) {
        const val = readHtmlAttribute(imgTag, "data-src");

        if (val !== null) images.push(val);
      }
    } else {
      const seenImg = new Set<string>();

      for (const [imgTag] of body.matchAll(/<img\b[^>]*>/giu)) {
        const val = readHtmlAttribute(imgTag, "data-src") ?? readHtmlAttribute(imgTag, "src");

        if (val !== null && val.length > 0 && !seenImg.has(val)) {
          seenImg.add(val);
          images.push(val);
        }
      }
    }

    const rawDate = uniqueNonEmpty(dateLabels);

    return {
      vin: rawVins.length > 0 ? singleField(rawVins) : null,
      vins: rawVins,
      year: singleField(rawYears),
      years: rawYears,
      title: singleField(rawTitles),
      titles: rawTitles,
      stock: singleField(rawStocks),
      stocks: rawStocks,
      cardId: readHtmlAttribute(tag, "id"),
      destinations,
      images,
      availableDate: rawDate !== null && rawDate.length <= 100 ? rawDate : null,
      color: config.readColorAndRow === true ? uniqueNonEmpty(["color"]) : null,
      row: config.readColorAndRow === true ? uniqueNonEmpty(["row"]) : null,
      inquiries,
    };
  });

  if (context.kind === "arrivals" && config.arrivalsCountSpanId !== undefined) {
    const counts = [
      ...html.matchAll(/<span\b([^>]*)>\s*(\d+)\s*(?:<\/span\s*>\s*)?<\/div\s*>/giu),
    ].filter((m) => readHtmlAttribute(m[1] ?? "", "id") === config.arrivalsCountSpanId);

    if (counts.length !== 1 || counts[0]?.[2] !== String(cards.length)) {
      throw new Error(
        `Arrivals #${config.arrivalsCountSpanId} (${counts[0]?.[2] ?? "missing"}) disagreed with parsed card count (${cards.length}).`,
      );
    }
  }

  return { cards, nativeEmpty: false };
}

export function parseUrgDonorPage(
  html: string,
  context: UrgDonorPageContext,
  config: UrgCardParseConfig,
): UrgParsedDonorPage {
  return config.style === "premium"
    ? parsePremiumCards(html, context, config)
    : parseClassicCards(html, context, config);
}
