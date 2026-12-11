import { Effect, Schema } from "effect";
import {
  attribute as caltonAttribute,
  hasClass as caltonClass,
  inventoryHtmlAttribute,
  visibleText,
} from "../inventory-html.ts";
import {
  caltonContinuations,
  caltonDocument,
  caltonElements,
  caltonOwnedUrl,
  caltonRegion,
} from "./html.ts";
import { CaltonContext, CaltonControl, CaltonRecord } from "./record.ts";

class InvalidCaltonDocument extends Schema.TaggedError<InvalidCaltonDocument>()(
  "InvalidCaltonDocument",
  { url: Schema.String, message: Schema.String },
) {}

function readDocument<A>(url: string, read: () => A) {
  return Effect.try({
    try: read,
    catch: (cause) =>
      new InvalidCaltonDocument({
        url,
        message:
          cause instanceof Error ? cause.message : "Unable to parse a Calton native response.",
      }),
  });
}

const detach = (value: string) => Buffer.from(value, "utf8").toString("utf8");
const caltonText = (raw: string) => detach(visibleText(raw));

function markers(html: string, name: string) {
  let count = 0;

  for (const [tag] of html.matchAll(/<[a-z][\w-]*\b[^>]*>/gi)) if (caltonClass(tag, name)) count++;

  return count;
}

const browse = (raw: string, depth: 2 | 3) => {
  const url = caltonOwnedUrl(raw);

  return url &&
    url.pathname.split("/").length === depth + 1 &&
    /^\/parts\/[^/]+(?:\/[^/]+)?$/.test(url.pathname)
    ? url.pathname
    : null;
};

type CaltonDirectoryContext =
  | { kind: "makes"; sourceUrl: string }
  | { kind: "models"; sourceUrl: string; make: CaltonControl };

export function readCaltonDirectory(raw: string, context: CaltonDirectoryContext) {
  return readDocument(context.sourceUrl, () => {
    const source = caltonOwnedUrl(context.sourceUrl);

    if (
      !source ||
      (context.kind === "makes"
        ? source.pathname !== "/parts/"
        : browse(context.make.literal, 2) !== context.make.path ||
          source.pathname !== context.make.path)
    )
      throw new Error("Menu source is outside its literal owned parent");

    if (context.kind === "models") Schema.decodeUnknownSync(CaltonControl)(context.make);
    const html = caltonDocument(raw, source);

    if (markers(html, "aps-la-card-premium"))
      throw new Error("Menu gained unclassified native donor cards");

    const inventory = caltonRegion(html, (tag) =>
      context.kind === "makes"
        ? caltonClass(tag, "iisMakesMenu")
        : caltonAttribute(tag, "id") === "menumodellist",
    );

    const controls = caltonElements(inventory, "a").map(({ tag, body }) => {
      const labels = caltonElements(body, "span", (tag) =>
        caltonClass(tag, "aps-make-link__label"),
      );

      const counts = caltonElements(body, "span", (tag) =>
        caltonClass(tag, "aps-make-link__count"),
      );

      const literal = detach(caltonAttribute(tag, "href") ?? "");
      const path = browse(literal, context.kind === "makes" ? 2 : 3);

      const label = caltonText(labels[0]?.body ?? ""),
        count = caltonText(counts[0]?.body ?? "");

      if (
        labels.length !== 1 ||
        counts.length !== 1 ||
        !/^\d+$/.test(count) ||
        !path ||
        (context.kind === "models" && !path.startsWith(context.make.path + "/"))
      )
        throw new Error(
          "Native menu control has a malformed label, count, destination or parent. Inspect the complete menu before retrying.",
        );

      return Schema.decodeUnknownSync(CaltonControl)({
        path,
        literal,
        label,
        count: Number(count),
      });
    });

    if (
      !controls.length ||
      controls.length > 1000 ||
      new Set(controls.map((control) => control.path)).size !== controls.length
    )
      throw new Error("Native menu is missing, oversized or repeats a literal destination");

    return {
      controls,
      continuationControls: caltonContinuations(html),
    };
  });
}

function detachedHref(tag: string) {
  const value = inventoryHtmlAttribute(tag, "href");

  return value === null ? null : detach(value);
}

const optionalAttribute = (tag: string, name: string) => {
  try {
    const value = caltonAttribute(tag, name);

    return value === null ? null : detach(value);
  } catch {
    return null;
  }
};

/** A page observation only. Counts and unread controls remain explicit for traversal. */
export function readCaltonPage(raw: string, input: CaltonContext) {
  return readDocument(input.sourceUrl, () => {
    const context = Schema.decodeUnknownSync(CaltonContext)(input),
      source = caltonOwnedUrl(context.sourceUrl);

    if (
      !source ||
      (context.kind === "arrivals"
        ? source.pathname !== "/"
        : browse(context.make.literal, 2) !== context.make.path ||
          browse(context.model.literal, 3) !== context.model.path ||
          !context.model.path.startsWith(context.make.path + "/") ||
          source.pathname !== context.model.path)
    )
      throw new Error("Donor page lacks an owned literal source and published parent");
    const html = caltonDocument(raw, source);

    const inventory =
      context.kind === "model"
        ? caltonRegion(html, (tag) => caltonAttribute(tag, "id") === "iiscont")
        : caltonRegion(html, (tag) => caltonClass(tag, "aps-la-grid"));

    const cards = caltonElements(inventory, "div", (tag) =>
      caltonClass(tag, "aps-la-card-premium"),
    );

    const emptyMessages = caltonElements(inventory, "div", (tag) =>
      caltonClass(tag, "aps-no-results__message"),
    );

    const nativeEmptyResult =
      context.kind === "model" &&
      emptyMessages.length === 1 &&
      caltonText(emptyMessages[0]?.body ?? "") ===
        "No Results.. Try Browsing Our Parts Or Search Again"
        ? caltonText(emptyMessages[0]?.body ?? "")
        : null;

    if (
      (!cards.length && nativeEmptyResult === null) ||
      (cards.length > 0 && emptyMessages.length > 0) ||
      markers(html, "aps-la-card-premium") !== cards.length ||
      markers(html, "aps-la-car-details") !== cards.length ||
      markers(html, "aps-la-card-link-premium") !== cards.length
    )
      throw new Error(
        "Native donor cards, identity regions and card links disagree. Inspect the complete response before retrying.",
      );

    const records = cards.map((card, ordinal) => {
      const links = caltonElements(card.body, "a", (tag) =>
        caltonClass(tag, "aps-la-card-link-premium"),
      );

      const link = links[0];

      if (links.length !== 1 || !link)
        throw new Error("Donor does not have exactly one complete native card destination");
      const details = caltonRegion(link.body, (tag) => caltonClass(tag, "aps-la-car-details"));

      const fields = caltonElements(details, "div", (tag) =>
        caltonClass(tag, "aps-la-stat-premium"),
      ).flatMap(({ body }) => {
        const labels = caltonElements(body, "div", (tag) => caltonClass(tag, "aps-la-stat-label"));
        const values = caltonElements(body, "div", (tag) => caltonClass(tag, "aps-la-stat-value"));

        return labels.flatMap((label) =>
          values.map((value) => ({
            label: caltonText(label.body).toLowerCase(),
            value: caltonText(value.body),
          })),
        );
      });

      const years = caltonElements(details, "div", (tag) =>
        caltonClass(tag, "aps-la-right-val-premium"),
      ).flatMap(({ body }) => {
        const labels = caltonElements(body, "span", (tag) =>
          caltonClass(tag, "aps-la-field-label"),
        );

        return labels.length === 1 && caltonText(labels[0]?.body ?? "") === "Year"
          ? [caltonText(body.replace(/<span\b[^>]*>[\s\S]*?<\/span\s*>/gi, ""))]
          : [];
      });

      const titles = caltonElements(details, "h3", (tag) =>
        caltonClass(tag, "aps-la-title-premium"),
      ).map(({ body }) => caltonText(body));

      const vins = caltonElements(details, "p", (tag) =>
        caltonClass(tag, "aps-la-subtitle-premium--vin"),
      ).map(({ body }) => caltonText(body).replace(/^VIN:\s*/i, ""));

      const destinations = caltonElements(card.body, "a").flatMap(({ tag, body }) =>
        caltonClass(tag, "aps-la-card-link-premium") ||
        caltonClass(tag, "aps-la-parts-btn") ||
        /^See Parts\b/i.test(caltonText(body))
          ? [{ literal: detachedHref(tag) }]
          : [],
      );

      const images = [...card.body.matchAll(/<img\b[^>]*>/gi)].map(([tag]) =>
        optionalAttribute(tag, "src"),
      );

      return Schema.decodeUnknownSync(CaltonRecord)({
        sourceUrl: source.href,
        context,
        ordinal,
        cardId: optionalAttribute(card.tag, "id"),
        years,
        titles,
        vins,
        fields,
        destinations,
        images,
      });
    });

    return { records, continuationControls: caltonContinuations(html) };
  });
}
