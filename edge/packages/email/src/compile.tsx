import { writeFileSync } from "node:fs";
import { render } from "@react-email/render";
import type { ReactElement } from "react";
import {
  EmailShellPrimitive,
  FactRowPrimitive,
  FactsBoxPrimitive,
  FooterTextPrimitive,
  InlineLinkPrimitive,
  InlineStrongPrimitive,
  MutedTextPrimitive,
  NeutralCalloutPrimitive,
  ParagraphPrimitive,
  PrimaryButtonPrimitive,
  SearchHeaderPrimitive,
  SENTINEL,
  VehicleActionLinkPrimitive,
  VehicleCardPrimitive,
  VehicleCodeLinePrimitive,
  VehicleMetaPrimitive,
  VehiclePhotoFallbackPrimitive,
  VehiclePhotoPrimitive,
  VehicleTitlePrimitive,
  VehicleYardPrimitive,
  WarningCalloutPrimitive,
} from "./primitives.tsx";

const DOCTYPE_PREFIX =
  '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">';

const REACT_COMMENT_MARKERS = /<!--(?:\$|\/\$|html|head|body| )-->/gu;

async function renderFragment(element: ReactElement, keepDoctype = false): Promise<string> {
  const html = (await render(element, { pretty: false })).replace(REACT_COMMENT_MARKERS, "");

  if (!keepDoctype && html.startsWith(DOCTYPE_PREFIX)) {
    return html.slice(DOCTYPE_PREFIX.length);
  }

  return html;
}

function splitExact(source: string, markers: readonly string[], name: string): readonly string[] {
  const parts: string[] = [];
  let cursor = 0;

  for (const marker of markers) {
    const index = source.indexOf(marker, cursor);

    if (index === -1) {
      throw new Error(`Missing sentinel ${marker} while compiling ${name}.`);
    }

    parts.push(source.slice(cursor, index));
    cursor = index + marker.length;
  }

  parts.push(source.slice(cursor));

  return parts;
}

function lit(value: string): string {
  return JSON.stringify(value);
}

export async function compileEmailTemplates() {
  const shell = splitExact(
    await renderFragment(<EmailShellPrimitive />, true),
    [SENTINEL.preview, SENTINEL.heading, SENTINEL.body, SENTINEL.footer],
    "EmailShellPrimitive",
  );

  const paragraph = splitExact(
    await renderFragment(<ParagraphPrimitive />),
    [SENTINEL.content],
    "ParagraphPrimitive",
  );

  const paragraphLast = splitExact(
    await renderFragment(<ParagraphPrimitive last />),
    [SENTINEL.content],
    "ParagraphPrimitive(last)",
  );

  const mutedLeft = splitExact(
    await renderFragment(<MutedTextPrimitive align="left" />),
    [SENTINEL.content],
    "MutedTextPrimitive(left)",
  );

  const mutedCenter = splitExact(
    await renderFragment(<MutedTextPrimitive align="center" />),
    [SENTINEL.content],
    "MutedTextPrimitive(center)",
  );

  const mutedCenterItalic = splitExact(
    await renderFragment(<MutedTextPrimitive align="center" italic />),
    [SENTINEL.content],
    "MutedTextPrimitive(center,italic)",
  );

  const footer = splitExact(
    await renderFragment(<FooterTextPrimitive />),
    [SENTINEL.content],
    "FooterTextPrimitive",
  );

  const footerSpaced = splitExact(
    await renderFragment(<FooterTextPrimitive spaced />),
    [SENTINEL.content],
    "FooterTextPrimitive(spaced)",
  );

  const footerBreakAll = splitExact(
    await renderFragment(<FooterTextPrimitive breakAll spaced />),
    [SENTINEL.content],
    "FooterTextPrimitive(breakAll,spaced)",
  );

  const factsBox = splitExact(
    await renderFragment(<FactsBoxPrimitive />),
    [SENTINEL.content],
    "FactsBoxPrimitive",
  );

  const factRow = splitExact(
    await renderFragment(<FactRowPrimitive />),
    [SENTINEL.label, SENTINEL.value],
    "FactRowPrimitive",
  );

  const factRowLast = splitExact(
    await renderFragment(<FactRowPrimitive last />),
    [SENTINEL.label, SENTINEL.value],
    "FactRowPrimitive(last)",
  );

  const warnCallout = splitExact(
    await renderFragment(<WarningCalloutPrimitive />),
    [SENTINEL.content],
    "WarningCalloutPrimitive",
  );

  const neutralCallout = splitExact(
    await renderFragment(<NeutralCalloutPrimitive />),
    [SENTINEL.content],
    "NeutralCalloutPrimitive",
  );

  const neutralPreCallout = splitExact(
    await renderFragment(<NeutralCalloutPrimitive preWrap />),
    [SENTINEL.content],
    "NeutralCalloutPrimitive(preWrap)",
  );

  const neutralLabeledPreCallout = splitExact(
    await renderFragment(<NeutralCalloutPrimitive hasLabel preWrap />),
    [SENTINEL.label, SENTINEL.content],
    "NeutralCalloutPrimitive(hasLabel,preWrap)",
  );

  const buttonLeft = splitExact(
    await renderFragment(<PrimaryButtonPrimitive align="left" />),
    [SENTINEL.href, SENTINEL.label],
    "PrimaryButtonPrimitive(left)",
  );

  const buttonCenter = splitExact(
    await renderFragment(<PrimaryButtonPrimitive align="center" />),
    [SENTINEL.href, SENTINEL.label],
    "PrimaryButtonPrimitive(center)",
  );

  const searchHeader = splitExact(
    await renderFragment(<SearchHeaderPrimitive />),
    [SENTINEL.title, SENTINEL.subtitle],
    "SearchHeaderPrimitive",
  );

  const vehicleCard = splitExact(
    await renderFragment(<VehicleCardPrimitive />),
    [SENTINEL.media, SENTINEL.details],
    "VehicleCardPrimitive",
  );

  const vehiclePhoto = splitExact(
    await renderFragment(<VehiclePhotoPrimitive />),
    [SENTINEL.alt, SENTINEL.src],
    "VehiclePhotoPrimitive",
  );

  const vehiclePhotoFallback = await renderFragment(<VehiclePhotoFallbackPrimitive />);

  const vehicleTitle = splitExact(
    await renderFragment(<VehicleTitlePrimitive />),
    [SENTINEL.content],
    "VehicleTitlePrimitive",
  );

  const vehicleYard = splitExact(
    await renderFragment(<VehicleYardPrimitive />),
    [SENTINEL.content],
    "VehicleYardPrimitive",
  );

  const vehicleMeta = splitExact(
    await renderFragment(<VehicleMetaPrimitive />),
    [SENTINEL.content],
    "VehicleMetaPrimitive",
  );

  const vehicleMetaSpaced = splitExact(
    await renderFragment(<VehicleMetaPrimitive spaced />),
    [SENTINEL.content],
    "VehicleMetaPrimitive(spaced)",
  );

  const vehicleCodeLine = splitExact(
    await renderFragment(<VehicleCodeLinePrimitive />),
    [SENTINEL.label, SENTINEL.value],
    "VehicleCodeLinePrimitive",
  );

  const vehicleActionLink = splitExact(
    await renderFragment(<VehicleActionLinkPrimitive />),
    [SENTINEL.href, SENTINEL.label],
    "VehicleActionLinkPrimitive",
  );

  const inlineLink = splitExact(
    await renderFragment(<InlineLinkPrimitive />),
    [SENTINEL.href, SENTINEL.label],
    "InlineLinkPrimitive",
  );

  const inlineSubtleLink = splitExact(
    await renderFragment(<InlineLinkPrimitive subtle />),
    [SENTINEL.href, SENTINEL.label],
    "InlineLinkPrimitive(subtle)",
  );

  const inlineStrong = splitExact(
    await renderFragment(<InlineStrongPrimitive />),
    [SENTINEL.content],
    "InlineStrongPrimitive",
  );

  return {
    shell,
    paragraph,
    paragraphLast,
    mutedLeft,
    mutedCenter,
    mutedCenterItalic,
    footer,
    footerSpaced,
    footerBreakAll,
    factsBox,
    factRow,
    factRowLast,
    warnCallout,
    neutralCallout,
    neutralPreCallout,
    neutralLabeledPreCallout,
    buttonLeft,
    buttonCenter,
    searchHeader,
    vehicleCard,
    vehiclePhoto,
    vehiclePhotoFallback,
    vehicleTitle,
    vehicleYard,
    vehicleMeta,
    vehicleMetaSpaced,
    vehicleCodeLine,
    vehicleActionLink,
    inlineLink,
    inlineSubtleLink,
    inlineStrong,
  };
}

function serializeTemplates(templates: Awaited<ReturnType<typeof compileEmailTemplates>>): string {
  const entries = [
    `export const shellTemplate = [${templates.shell.map(lit).join(", ")}] as const;`,
    `export const paragraphTemplate = [${templates.paragraph.map(lit).join(", ")}] as const;`,
    `export const paragraphLastTemplate = [${templates.paragraphLast.map(lit).join(", ")}] as const;`,
    `export const mutedLeftTemplate = [${templates.mutedLeft.map(lit).join(", ")}] as const;`,
    `export const mutedCenterTemplate = [${templates.mutedCenter.map(lit).join(", ")}] as const;`,
    `export const mutedCenterItalicTemplate = [${templates.mutedCenterItalic.map(lit).join(", ")}] as const;`,
    `export const footerTemplate = [${templates.footer.map(lit).join(", ")}] as const;`,
    `export const footerSpacedTemplate = [${templates.footerSpaced.map(lit).join(", ")}] as const;`,
    `export const footerBreakAllTemplate = [${templates.footerBreakAll.map(lit).join(", ")}] as const;`,
    `export const factsBoxTemplate = [${templates.factsBox.map(lit).join(", ")}] as const;`,
    `export const factRowTemplate = [${templates.factRow.map(lit).join(", ")}] as const;`,
    `export const factRowLastTemplate = [${templates.factRowLast.map(lit).join(", ")}] as const;`,
    `export const warnCalloutTemplate = [${templates.warnCallout.map(lit).join(", ")}] as const;`,
    `export const neutralCalloutTemplate = [${templates.neutralCallout.map(lit).join(", ")}] as const;`,
    `export const neutralPreCalloutTemplate = [${templates.neutralPreCallout.map(lit).join(", ")}] as const;`,
    `export const neutralLabeledPreCalloutTemplate = [${templates.neutralLabeledPreCallout.map(lit).join(", ")}] as const;`,
    `export const buttonLeftTemplate = [${templates.buttonLeft.map(lit).join(", ")}] as const;`,
    `export const buttonCenterTemplate = [${templates.buttonCenter.map(lit).join(", ")}] as const;`,
    `export const searchHeaderTemplate = [${templates.searchHeader.map(lit).join(", ")}] as const;`,
    `export const vehicleCardTemplate = [${templates.vehicleCard.map(lit).join(", ")}] as const;`,
    `export const vehiclePhotoTemplate = [${templates.vehiclePhoto.map(lit).join(", ")}] as const;`,
    `export const vehiclePhotoFallbackTemplate = ${lit(templates.vehiclePhotoFallback)};`,
    `export const vehicleTitleTemplate = [${templates.vehicleTitle.map(lit).join(", ")}] as const;`,
    `export const vehicleYardTemplate = [${templates.vehicleYard.map(lit).join(", ")}] as const;`,
    `export const vehicleMetaTemplate = [${templates.vehicleMeta.map(lit).join(", ")}] as const;`,
    `export const vehicleMetaSpacedTemplate = [${templates.vehicleMetaSpaced.map(lit).join(", ")}] as const;`,
    `export const vehicleCodeLineTemplate = [${templates.vehicleCodeLine.map(lit).join(", ")}] as const;`,
    `export const vehicleActionLinkTemplate = [${templates.vehicleActionLink.map(lit).join(", ")}] as const;`,
    `export const inlineLinkTemplate = [${templates.inlineLink.map(lit).join(", ")}] as const;`,
    `export const inlineSubtleLinkTemplate = [${templates.inlineSubtleLink.map(lit).join(", ")}] as const;`,
    `export const inlineStrongTemplate = [${templates.inlineStrong.map(lit).join(", ")}] as const;`,
  ];

  return [
    "// Generated from src/primitives.tsx via `bun run --cwd packages/email compile`.",
    "// Do not hand-edit this file; edit src/primitives.tsx and recompile.",
    "",
    entries.join("\n\n"),
    "",
  ].join("\n");
}

if (import.meta.main) {
  const templates = await compileEmailTemplates();
  const source = serializeTemplates(templates);
  const outputPath = new URL("./compiled.ts", import.meta.url);
  writeFileSync(outputPath, source, "utf8");
  console.log(`Compiled React Email primitives -> ${outputPath.pathname} (${source.length} bytes)`);
}
