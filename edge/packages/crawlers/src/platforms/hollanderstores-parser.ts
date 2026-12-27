import {
  detachHtmlString,
  matchCanonicalMakePrefix,
  parseHtmlStream,
  type PageBody,
} from "../engine/public.ts";

export type HollanderPhotoVariant = "card" | "full";

export type HollanderDetailsUrlMode = "show-parts" | "part-search";

export interface HollanderParseTarget {
  readonly code: string;
  readonly tenant: string;
  readonly logo: string;
  readonly storeOrigin: string;
  readonly storeUrl: string;
  readonly photoVariant: HollanderPhotoVariant;
  readonly detailsUrlMode: HollanderDetailsUrlMode;
}

export type HollanderParsedCard = {
  readonly displayYear: string;
  readonly make: string | null;
  readonly model: string;
  readonly vin: string;
  readonly stock: string;
  readonly url: string;
  readonly imageUrl: string | null;
};

export type HollanderCardParseResult =
  | { readonly kind: "logo-mismatch"; readonly detail: string }
  | { readonly kind: "empty"; readonly total: 0 }
  | {
      readonly kind: "cards";
      readonly total: number;
      readonly rows: readonly HollanderParsedCard[];
    };

const MAX_YARD_CARDS = 25_000;
const MAX_FIELD_LENGTH = 100;
const COUNT_WINDOW_KEEP = 80;
const COUNT_RE = /Showing (\d+) Vehicles in Inventory/gu;
const DISPLAY_YEAR_HEADING_RE = /^('\d{2}) (.*)$/u;
const CLOUDFRONT_PHOTO_PATH_RE = /^\/(?:[A-Z0-9]+\/){4}[A-Z0-9]+(?:-T)?\.jpg$/u;
const PLACEHOLDER_PHOTO_RE = /(?:placeholder|no[-_ ]?(?:image|photo)|coming[-_ ]?soon|logo)/iu;

const BLOCK_TAGS = new Set([
  "p",
  "div",
  "li",
  "ul",
  "ol",
  "tr",
  "td",
  "th",
  "br",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "section",
  "header",
  "footer",
]);

function normalizeSpace(raw: string): string {
  return raw.replace(/\s+/gu, " ").trim();
}

function hasCssClass(rawClass: string | undefined, target: string): boolean {
  if (rawClass === undefined || rawClass.length === 0) return false;

  return rawClass.split(/\s+/u).includes(target);
}

export function hollanderPhoto(
  raw: string | null | undefined,
  variant: HollanderPhotoVariant = "card",
): string | null {
  const url = raw !== undefined && raw !== null ? URL.parse(raw.trim()) : null;

  if (
    url === null ||
    url.protocol !== "https:" ||
    url.host !== "d1vnbry5hm94g5.cloudfront.net" ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0 ||
    PLACEHOLDER_PHOTO_RE.test(url.pathname) ||
    !CLOUDFRONT_PHOTO_PATH_RE.test(url.pathname)
  ) {
    return null;
  }

  if (variant === "full" && url.pathname.endsWith("-T.jpg")) {
    return `${url.origin}${url.pathname.slice(0, -6)}.jpg`;
  }

  return url.href;
}

function resolveDestinationWithPattern(
  rawHref: string,
  target: Pick<HollanderParseTarget, "tenant" | "storeOrigin" | "storeUrl" | "detailsUrlMode">,
  pathRe: RegExp,
): string | null {
  const url = URL.parse(rawHref.trim(), target.storeUrl);

  if (
    url === null ||
    url.origin !== target.storeOrigin ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0
  ) {
    return null;
  }

  const donorId = pathRe.exec(url.pathname)?.[1];

  if (donorId === undefined) return null;

  return target.detailsUrlMode === "part-search"
    ? `${target.storeOrigin}/VehiclePartSearch/${target.tenant}/${donorId}`
    : url.href;
}

export function hollanderDestinationUrl(
  rawHref: string,
  target: Pick<HollanderParseTarget, "tenant" | "storeOrigin" | "storeUrl" | "detailsUrlMode">,
): string | null {
  return resolveDestinationWithPattern(
    rawHref,
    target,
    new RegExp(`^/VehicleDealerShowParts/${target.tenant}/([1-9][0-9]*)$`, "u"),
  );
}

function checkShortField(value: string, label: string): string {
  if (value.length > MAX_FIELD_LENGTH) {
    throw new Error(`Hollander Stores card ${label} exceeded ${MAX_FIELD_LENGTH} characters.`);
  }

  return detachHtmlString(value);
}

/**
 * Streams a Hollander Stores card-view HTML response through `htmlparser2`
 * chunk by chunk so 5,000 to 12,500+ car rosters (up to 50 MiB) stay well
 * below container memory bounds.
 */
export async function parseHollanderCardStream(
  body: PageBody,
  target: HollanderParseTarget,
): Promise<HollanderCardParseResult> {
  const logos: string[] = [];
  const counts: number[] = [];
  const rows: HollanderParsedCard[] = [];
  const seenUrls = new Set<string>();

  const destinationPathRe = new RegExp(
    `^/VehicleDealerShowParts/${target.tenant}/([1-9][0-9]*)$`,
    "u",
  );

  let htmlClosed = false;
  let inLogo = false;
  let logoDepth = 0;
  let logoParts: string[] = [];
  let textWindow = "";

  let inCard = false;
  let cardDepth = 0;
  let inSpan = false;
  let spanDepth = 0;
  let spanParts: string[] = [];
  let inLi = false;
  let liDepth = 0;
  let liParts: string[] = [];

  let cardHeadings: string[] = [];
  let cardVins: string[] = [];
  let cardStocks: string[] = [];
  let cardLinks: string[] = [];
  let cardPhoto: string | null = null;

  const scanCountWindow = (piece: string) => {
    if (piece.length === 0) return;

    textWindow = (textWindow + piece).replace(/\s+/gu, " ");
    COUNT_RE.lastIndex = 0;
    let lastMatchEnd = 0;
    let match: RegExpExecArray | null;

    while ((match = COUNT_RE.exec(textWindow)) !== null) {
      if (match[1] !== undefined) counts.push(Number(match[1]));
      lastMatchEnd = match.index + match[0].length;
    }

    if (lastMatchEnd > 0) {
      textWindow = textWindow.slice(lastMatchEnd);
    } else if (textWindow.length > COUNT_WINDOW_KEEP) {
      textWindow = textWindow.slice(-COUNT_WINDOW_KEEP);
    }
  };

  const resetCard = () => {
    inSpan = false;
    spanDepth = 0;
    spanParts = [];
    inLi = false;
    liDepth = 0;
    liParts = [];
    cardHeadings = [];
    cardVins = [];
    cardStocks = [];
    cardLinks = [];
    cardPhoto = null;
  };

  const flushCard = () => {
    if (rows.length >= MAX_YARD_CARDS) {
      throw new Error(`Hollander Stores card roster exceeded ${MAX_YARD_CARDS} rows.`);
    }

    if (cardHeadings.length !== 1) {
      throw new Error(`Hollander Stores card heading changed for ${target.code}.`);
    }

    const heading = cardHeadings[0] ?? "";
    const match = DISPLAY_YEAR_HEADING_RE.exec(heading);
    const displayYear = match?.[1];
    const remainder = match?.[2] ?? "";

    if (displayYear === undefined) {
      throw new Error(`Hollander Stores make/model fields changed for ${target.code}.`);
    }

    // An empty native make occupies a leading blank field before whitespace collapse.
    const blankMake = remainder.startsWith(" ");
    const text = normalizeSpace(remainder);
    const matchedPrefix = blankMake ? null : matchCanonicalMakePrefix(text);
    const rawMake = matchedPrefix !== null ? text.slice(0, matchedPrefix.end).trim() : null;

    const rawModel =
      matchedPrefix !== null ? text.slice(matchedPrefix.end).trim() : blankMake ? text : "";

    if (cardVins.length !== 1) {
      throw new Error(`Hollander Stores card requires one VIN field for ${target.code}.`);
    }

    if (cardStocks.length !== 1) {
      throw new Error(`Hollander Stores card requires one Stock# field for ${target.code}.`);
    }

    if (cardLinks.length !== 1) {
      throw new Error(`Hollander Stores card destination changed for ${target.code}.`);
    }

    const resolvedUrl = resolveDestinationWithPattern(
      cardLinks[0] ?? "",
      target,
      destinationPathRe,
    );

    if (resolvedUrl === null) {
      throw new Error(`Hollander Stores foreign or invalid destination URL for ${target.code}.`);
    }

    if (seenUrls.has(resolvedUrl)) {
      throw new Error(`Hollander Stores duplicate destination URL in ${target.code}.`);
    }

    seenUrls.add(resolvedUrl);

    rows.push({
      displayYear: detachHtmlString(displayYear),
      make: rawMake !== null ? checkShortField(rawMake, "make") : null,
      model: checkShortField(rawModel, "model"),
      vin: checkShortField(cardVins[0] ?? "", "VIN"),
      stock: checkShortField(cardStocks[0] ?? "", "stock"),
      url: detachHtmlString(resolvedUrl),
      imageUrl: cardPhoto !== null ? detachHtmlString(cardPhoto) : null,
    });

    resetCard();
  };

  await parseHtmlStream(body, {
    onOpenTag(tag, attribs) {
      if (!inCard && BLOCK_TAGS.has(tag)) scanCountWindow(" ");

      if (tag === "a" && hasCssClass(attribs.class, "hpdcLogo")) {
        inLogo = true;
        logoDepth = 1;
        logoParts = [];
      } else if (inLogo) {
        logoDepth += 1;
      }

      if (tag === "div" && hasCssClass(attribs.class, "individualPartHolder")) {
        if (inCard) flushCard();
        inCard = true;
        cardDepth = 1;
        resetCard();

        return;
      }

      if (!inCard) return;

      if (tag === "div") {
        cardDepth += 1;

        return;
      }

      if (tag === "span") {
        if (!inSpan) {
          inSpan = true;
          spanDepth = 1;
          spanParts = [];
        } else {
          spanDepth += 1;
        }

        return;
      }

      if (tag === "li") {
        if (!inLi) {
          inLi = true;
          liDepth = 1;
          liParts = [];
        } else {
          liDepth += 1;
        }

        return;
      }

      if (tag === "a") {
        const href = attribs.href?.trim() ?? "";

        if (href.startsWith("/VehicleDealerShowParts/")) {
          cardLinks.push(href);
        }

        return;
      }

      if (tag === "img" && cardPhoto === null) {
        const photo = hollanderPhoto(attribs.src, target.photoVariant);

        if (photo !== null) cardPhoto = photo;
      }
    },

    onText(text) {
      if (inLogo) logoParts.push(text);

      if (!inCard) {
        scanCountWindow(text);

        return;
      }

      if (inSpan) spanParts.push(text);

      if (inLi) liParts.push(text);
    },

    onCloseTag(tag, isImplied) {
      if (!inCard && BLOCK_TAGS.has(tag)) scanCountWindow(" ");

      if (tag === "html" && !isImplied) {
        htmlClosed = true;
      }

      if (inLogo) {
        logoDepth -= 1;

        if (logoDepth <= 0) {
          logos.push(detachHtmlString(normalizeSpace(logoParts.join(""))));
          inLogo = false;
          logoParts = [];
        }
      }

      if (!inCard) return;

      if (tag === "span" && inSpan) {
        spanDepth -= 1;

        if (spanDepth <= 0) {
          const trimmed = spanParts.join("").trim();

          if (DISPLAY_YEAR_HEADING_RE.test(trimmed)) {
            cardHeadings.push(trimmed);
          }

          inSpan = false;
          spanParts = [];
        }

        return;
      }

      if (tag === "li" && inLi) {
        liDepth -= 1;

        if (liDepth <= 0) {
          const item = normalizeSpace(liParts.join(""));

          if (item.startsWith("VIN ")) {
            cardVins.push(item.slice(4).trim());
          } else if (item.startsWith("Stock# ")) {
            cardStocks.push(item.slice(7).trim());
          }

          inLi = false;
          liParts = [];
        }

        return;
      }

      if (tag === "div") {
        cardDepth -= 1;

        if (cardDepth <= 0) {
          flushCard();
          inCard = false;
        }
      }
    },
  });

  if (inCard) flushCard();

  if (!htmlClosed) {
    throw new Error(`Hollander Stores document is truncated for ${target.code}.`);
  }

  if (logos.length !== 1 || logos[0] !== target.logo) {
    return {
      kind: "logo-mismatch",
      detail: `Hollander Stores logo mismatch for ${target.code}: expected "${target.logo}", saw ${JSON.stringify(logos)}.`,
    };
  }

  if (counts.length !== 1) {
    throw new Error(`Hollander Stores inventory count is missing or ambiguous for ${target.code}.`);
  }

  const total = counts[0];

  if (total === undefined || !Number.isSafeInteger(total) || total < 0 || total > MAX_YARD_CARDS) {
    throw new Error(`Hollander Stores stated total out of bounds for ${target.code}.`);
  }

  if (total === 0) {
    if (rows.length !== 0) {
      throw new Error(
        `Hollander Stores ${target.code} reported 0 vehicles but rendered ${rows.length} cards.`,
      );
    }

    return { kind: "empty", total: 0 };
  }

  if (rows.length !== total) {
    throw new Error(
      `Hollander Stores card count mismatch for ${target.code}: parsed ${rows.length} cards vs stated ${total}.`,
    );
  }

  return { kind: "cards", total, rows };
}
