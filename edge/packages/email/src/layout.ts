import {
  buttonCenterTemplate,
  buttonLeftTemplate,
  factRowLastTemplate,
  factRowTemplate,
  factsBoxTemplate,
  footerBreakAllTemplate,
  footerSpacedTemplate,
  footerTemplate,
  inlineLinkTemplate,
  inlineStrongTemplate,
  inlineSubtleLinkTemplate,
  mutedCenterItalicTemplate,
  mutedCenterTemplate,
  mutedLeftTemplate,
  neutralCalloutTemplate,
  neutralLabeledPreCalloutTemplate,
  neutralPreCalloutTemplate,
  paragraphLastTemplate,
  paragraphTemplate,
  searchHeaderTemplate,
  shellTemplate,
  vehicleActionLinkTemplate,
  vehicleCardTemplate,
  vehicleCodeLineTemplate,
  vehicleMetaSpacedTemplate,
  vehicleMetaTemplate,
  vehiclePhotoFallbackTemplate,
  vehiclePhotoTemplate,
  vehicleTitleTemplate,
  vehicleYardTemplate,
  warnCalloutTemplate,
} from "./compiled.ts";
import { escapeHtml, safeHref, safeImageSrc } from "./escape.ts";

const emailFragmentBrand: unique symbol = Symbol("EmailFragment");

export interface EmailFragment {
  readonly [emailFragmentBrand]: true;
  readonly html: string;
}

export type InlineSegment =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "strong"; readonly value: string }
  | {
      readonly kind: "link";
      readonly label: string;
      readonly href: string;
      readonly subtle?: boolean | undefined;
    };

export interface FactItem {
  readonly label: string;
  readonly value: string;
}

export interface VehicleCardData {
  readonly name: string;
  readonly imageUrl?: string | null | undefined;
  readonly color?: string | undefined;
  readonly yardName: string;
  readonly locationLine: string;
  readonly rowLine?: string | undefined;
  readonly arrivalLine: string;
  readonly stockLine?: string | undefined;
  readonly lastCheckedLine?: string | undefined;
  readonly explanation?: string | undefined;
  readonly identifier?: { readonly label: string; readonly value: string } | undefined;
  readonly actionLink?: { readonly label: string; readonly href: string } | undefined;
}

export interface FooterLine {
  readonly segments: readonly InlineSegment[];
  readonly breakAll?: boolean | undefined;
}

export interface EmailDocument {
  readonly preview: string;
  readonly heading: string;
  readonly blocks: readonly EmailFragment[];
  readonly footer: readonly FooterLine[];
}

function fragment(html: string): EmailFragment {
  return { [emailFragmentBrand]: true, html };
}

export function textSegment(value: string): InlineSegment {
  return { kind: "text", value };
}

export function strongSegment(value: string): InlineSegment {
  return { kind: "strong", value };
}

export function linkSegment(
  label: string,
  href: string,
  options?: { readonly subtle?: boolean | undefined },
): InlineSegment {
  return options?.subtle
    ? { kind: "link", label, href, subtle: true }
    : { kind: "link", label, href };
}

function renderInline(segments: readonly InlineSegment[]): string {
  let out = "";

  for (const segment of segments) {
    if (segment.kind === "text") {
      out += escapeHtml(segment.value);
    } else if (segment.kind === "strong") {
      const [before, after] = inlineStrongTemplate;
      out += before + escapeHtml(segment.value) + after;
    } else {
      const [beforeHref, beforeLabel, after] = segment.subtle
        ? inlineSubtleLinkTemplate
        : inlineLinkTemplate;

      out += beforeHref + safeHref(segment.href) + beforeLabel + escapeHtml(segment.label) + after;
    }
  }

  return out;
}

export function paragraphBlock(
  segments: readonly InlineSegment[],
  options?: { readonly last?: boolean | undefined },
): EmailFragment {
  const [before, after] = options?.last ? paragraphLastTemplate : paragraphTemplate;

  return fragment(before + renderInline(segments) + after);
}

export function mutedBlock(
  segments: readonly InlineSegment[],
  options?: {
    readonly align?: "left" | "center" | undefined;
    readonly italic?: boolean | undefined;
  },
): EmailFragment {
  const tuple =
    options?.align === "center"
      ? options.italic
        ? mutedCenterItalicTemplate
        : mutedCenterTemplate
      : mutedLeftTemplate;

  return fragment(tuple[0] + renderInline(segments) + tuple[1]);
}

export function factsBlock(rows: readonly FactItem[]): EmailFragment {
  if (rows.length === 0) return fragment("");

  let rowsHtml = "";

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];

    if (!row) continue;

    const isLast = index === rows.length - 1;
    const [beforeLabel, beforeValue, after] = isLast ? factRowLastTemplate : factRowTemplate;

    rowsHtml += beforeLabel + escapeHtml(row.label) + beforeValue + escapeHtml(row.value) + after;
  }

  const [boxBefore, boxAfter] = factsBoxTemplate;

  return fragment(boxBefore + rowsHtml + boxAfter);
}

export function warningCalloutBlock(text: string): EmailFragment {
  const [before, after] = warnCalloutTemplate;

  return fragment(before + escapeHtml(text) + after);
}

export function neutralCalloutBlock(
  text: string,
  options?: { readonly label?: string | undefined; readonly preWrap?: boolean | undefined },
): EmailFragment {
  if (options?.label) {
    const [beforeLabel, beforeContent, after] = neutralLabeledPreCalloutTemplate;

    return fragment(
      beforeLabel + escapeHtml(options.label) + beforeContent + escapeHtml(text) + after,
    );
  }

  const [before, after] = options?.preWrap ? neutralPreCalloutTemplate : neutralCalloutTemplate;

  return fragment(before + escapeHtml(text) + after);
}

export function primaryButtonBlock(
  label: string,
  href: string,
  align: "left" | "center" = "left",
): EmailFragment {
  const [beforeHref, beforeLabel, after] =
    align === "center" ? buttonCenterTemplate : buttonLeftTemplate;

  return fragment(beforeHref + safeHref(href) + beforeLabel + escapeHtml(label) + after);
}

export function searchHeaderBlock(title: string, subtitle: string): EmailFragment {
  const [beforeTitle, beforeSubtitle, after] = searchHeaderTemplate;

  return fragment(beforeTitle + escapeHtml(title) + beforeSubtitle + escapeHtml(subtitle) + after);
}

export function vehicleCardBlock(vehicle: VehicleCardData): EmailFragment {
  const safeSrc = safeImageSrc(vehicle.imageUrl);
  const [photoBeforeAlt, photoBeforeSrc, photoAfter] = vehiclePhotoTemplate;

  const mediaHtml = safeSrc
    ? photoBeforeAlt + escapeHtml(vehicle.name) + photoBeforeSrc + safeSrc + photoAfter
    : vehiclePhotoFallbackTemplate;

  const [titleBefore, titleAfter] = vehicleTitleTemplate;
  const [yardBefore, yardAfter] = vehicleYardTemplate;
  const [metaBefore, metaAfter] = vehicleMetaTemplate;
  const [metaSpacedBefore, metaSpacedAfter] = vehicleMetaSpacedTemplate;

  let detailsHtml =
    titleBefore +
    escapeHtml(vehicle.name) +
    titleAfter +
    yardBefore +
    escapeHtml(vehicle.yardName) +
    yardAfter +
    metaBefore +
    escapeHtml(vehicle.locationLine) +
    metaAfter;

  if (vehicle.rowLine) {
    detailsHtml += metaBefore + escapeHtml(vehicle.rowLine) + metaAfter;
  }

  detailsHtml += metaBefore + escapeHtml(vehicle.arrivalLine) + metaAfter;

  const secondaryParts: string[] = [];

  if (vehicle.color) secondaryParts.push(vehicle.color);

  if (vehicle.stockLine) secondaryParts.push(vehicle.stockLine);

  if (vehicle.lastCheckedLine) secondaryParts.push(vehicle.lastCheckedLine);

  if (secondaryParts.length > 0) {
    detailsHtml += metaBefore + escapeHtml(secondaryParts.join(" · ")) + metaAfter;
  }

  if (vehicle.explanation) {
    detailsHtml += metaSpacedBefore + escapeHtml(vehicle.explanation) + metaSpacedAfter;
  }

  if (vehicle.identifier) {
    const [codeBeforeLabel, codeBeforeValue, codeAfter] = vehicleCodeLineTemplate;

    detailsHtml +=
      codeBeforeLabel +
      escapeHtml(vehicle.identifier.label) +
      codeBeforeValue +
      escapeHtml(vehicle.identifier.value) +
      codeAfter;
  }

  if (vehicle.actionLink) {
    const [linkBeforeHref, linkBeforeLabel, linkAfter] = vehicleActionLinkTemplate;

    detailsHtml +=
      linkBeforeHref +
      safeHref(vehicle.actionLink.href) +
      linkBeforeLabel +
      escapeHtml(vehicle.actionLink.label) +
      linkAfter;
  }

  const [cardBeforeMedia, cardBeforeDetails, cardAfter] = vehicleCardTemplate;

  return fragment(cardBeforeMedia + mediaHtml + cardBeforeDetails + detailsHtml + cardAfter);
}

export function renderEmailLayout(doc: EmailDocument): string {
  let bodyHtml = "";

  for (const block of doc.blocks) {
    bodyHtml += block.html;
  }

  let footerHtml = "";

  for (let index = 0; index < doc.footer.length; index += 1) {
    const line = doc.footer[index];

    if (!line) continue;

    const [before, after] = line.breakAll
      ? footerBreakAllTemplate
      : index > 0
        ? footerSpacedTemplate
        : footerTemplate;

    footerHtml += before + renderInline(line.segments) + after;
  }

  const [beforePreview, beforeHeading, beforeBody, beforeFooter, afterFooter] = shellTemplate;

  return (
    beforePreview +
    escapeHtml(doc.preview) +
    beforeHeading +
    escapeHtml(doc.heading) +
    beforeBody +
    bodyHtml +
    beforeFooter +
    footerHtml +
    afterFooter
  );
}
