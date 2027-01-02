import { yardOgImageUrlFromCanonical } from "@junkyard-index/marketing/social-card";
import { artMarkup } from "@junkyard-index/marketing/stand-in/page-art";
import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { readPageArt } from "./drawing-art.ts";
import { fetchSiteAssetText, type SiteAssetsBinding } from "./site-asset.ts";

// The API returns React server markup from the authenticated Worker binding.
// Astro owns the document head, navigation, assets and photo fallback script.
export const YardHead = Schema.Struct({
  title: Schema.NonEmptyString,
  description: Schema.String,
  canonical: Schema.String.check(
    Schema.isPattern(/^\/junkyards\/[a-z0-9-]+\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/u),
  ),
  noIndexFollow: Schema.Boolean,
});

export const YardDocument = Schema.Struct({
  ...YardHead.fields,
  html: Schema.NonEmptyString,
  /** The drawings the page points at, as page-art.ts writes them. */
  drawings: Schema.optionalKey(Schema.String),
});

const escape = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

/** Puts a yard page together. `art` is the markup of its drawings. */
export function yardDocument(shell: string, model: typeof YardDocument.Type, art = "") {
  const marker = "<div data-yard-content></div>";

  if (
    !shell.includes(marker) ||
    !shell.includes("YARD_DOCUMENT_TITLE") ||
    !shell.includes("YARD_DOCUMENT_DESCRIPTION") ||
    !shell.includes("/YARD_CANONICAL_PATH")
  )
    return null;

  const imageUrl = yardOgImageUrlFromCanonical(model.canonical);

  const values = new Map([
    ["YARD_DOCUMENT_TITLE", escape(model.title)],
    ["YARD_DOCUMENT_DESCRIPTION", escape(model.description)],
    ["YARD_DOCUMENT_IMAGE_ALT", escape(model.title)],
    ["YARD_DOCUMENT_IMAGE", escape(imageUrl)],
    ["/YARD_CANONICAL_PATH", model.canonical],
    ["%2FYARD_CANONICAL_PATH", encodeURIComponent(model.canonical)],
    [marker, art + model.html],
  ]);

  const template = model.noIndexFollow
    ? shell
        .replace(
          '<meta name="robots" content="index, follow">',
          '<meta name="robots" content="noindex, follow">',
        )
        .replace(/<meta name="googlebot"[^>]*>/u, "")
    : shell;

  return template.replace(
    /YARD_DOCUMENT_TITLE|YARD_DOCUMENT_DESCRIPTION|YARD_DOCUMENT_IMAGE_ALT|YARD_DOCUMENT_IMAGE|\/YARD_CANONICAL_PATH|%2FYARD_CANONICAL_PATH|<div data-yard-content><\/div>/gu,
    (token) => values.get(token) ?? token,
  );
}

export const serveYardDocument = Effect.fnUntraced(function* (
  assets: SiteAssetsBinding,
  url: URL,
  model: typeof YardDocument.Type,
  method: string,
) {
  const shell = yield* fetchSiteAssetText(assets, url, "/build-data/yard-shell/index.html");
  const art = yield* readPageArt(assets, url, model.drawings ?? "");
  const page = yardDocument(shell, model, artMarkup(art));

  if (page === null) return HttpServerResponse.empty({ status: 503 });

  return HttpServerResponse.html(method === "HEAD" ? "" : page);
});
