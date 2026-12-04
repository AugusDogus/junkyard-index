import { attribute, visibleText as centralText } from "../inventory-html.ts";
import { centralClass, centralDivs, inventory, oneText } from "./html.ts";
import { CENTRAL_IMAGE_PREFIX, CENTRAL_ORIGIN } from "./paths.ts";
import { centralHash, decodeRecord, type CentralControl, type CentralRecord } from "./records.ts";

export function parseCentralModel(raw: string, make: CentralControl, model: CentralControl) {
  const html = inventory(raw);

  if (!model.path.startsWith(make.path.replace(/\/$/, "") + "/"))
    throw new Error("Central model control is outside its published make");

  const headings = [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)].map((match) =>
    centralText(match[1] ?? ""),
  );

  const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

  const breadcrumb = [...html.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/gi)].some(
    (match) =>
      centralClass(match[1] ?? "", "breadcrumb-item") &&
      URL.parse(attribute(match[1] ?? "", "href") ?? "", CENTRAL_ORIGIN)?.href.replace(
        /\/$/,
        "",
      ) === (CENTRAL_ORIGIN + model.path).replace(/\/$/, "") &&
      normalize(centralText(match[2] ?? "")) === normalize(model.label),
  );

  if (
    !breadcrumb &&
    !headings.some(
      (heading) =>
        normalize(heading).includes(normalize(make.label)) &&
        normalize(heading).includes(normalize(model.label)),
    )
  )
    throw new Error(
      "Central native model heading and literal breadcrumb do not bind the published control",
    );
  const grids = centralDivs(html, "aps-la-grid");

  if (grids.length !== 1) throw new Error("Central expected one complete premium donor grid");
  const blocks = centralDivs(html, "aps-la-card-premium");

  if (centralDivs(grids[0]?.body ?? "", "aps-la-card-premium").length !== blocks.length)
    throw new Error("Central donor cards fall outside the complete native grid");

  if (
    !blocks.length ||
    blocks.length > 1000 ||
    blocks.length !== centralDivs(html, "aps-la-card-wrapper").length
  )
    throw new Error("Central donor wrappers and cards disagree or exceed the page bound");

  const allAnchors = [...html.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/gi)].filter((match) =>
    centralClass(match[1] ?? "", "aps-la-card-link-premium"),
  );

  if (allAnchors.length !== blocks.length)
    throw new Error("Central donor anchors fall outside the classified card universe");

  const records = blocks.map(({ body }): CentralRecord => {
    const anchors = [...body.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/gi)].filter((match) =>
      centralClass(match[1] ?? "", "aps-la-card-link-premium"),
    );

    if (anchors.length !== 1) throw new Error("Central donor card lacks one literal destination");
    const anchor = anchors[0];
    const destination = attribute(anchor?.[1] ?? "", "href") ?? "";
    const url = URL.parse(destination);

    if (
      destination &&
      (!url ||
        url.origin !== CENTRAL_ORIGIN ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        !/^\/used-parts\/[^/]+\/[^/]+\/[^/]+\/[^/]+$/.test(url.pathname) ||
        !url.pathname.startsWith(make.path.replace(/\/$/, "") + "/"))
    )
      throw new Error("Central donor destination is foreign or outside the published make");
    const identity = anchor?.[2] ?? "";
    const vin = oneText(identity, "p", "aps-la-subtitle-premium--vin").replace(/^VIN:\s*/i, "");
    const title = oneText(identity, "h3", "aps-la-title-premium");
    const years = centralDivs(identity, "aps-la-right-val-premium");

    if (years.length > 1) throw new Error("Repeated Central native year region");
    const year = centralText((years[0]?.body ?? "").replace(/<span\b[^>]*>[\s\S]*?<\/span>/gi, ""));

    const stocks = centralDivs(identity, "aps-la-stat--stock").flatMap((block) =>
      centralDivs(block.body, "aps-la-stat-value").map((value) => centralText(value.body)),
    );

    const nativeStock = new Set(stocks).size === 1 ? (stocks[0] ?? "") : "";
    const stock = nativeStock.length <= 100 ? nativeStock : "";
    const images: (string | null)[] = [];

    for (const [tag] of body.matchAll(/<img\b[^>]*>/gi)) {
      try {
        if (!centralClass(tag, "aps-la-img-premium")) continue;
        const lazy = attribute(tag, "data-src");
        const direct = attribute(tag, "src");
        images.push(lazy ?? direct);
      } catch {
        // Ambiguous optional image attributes cannot invalidate native identity.
        images.push(null);
      }
    }

    const image = new Set(images).size === 1 ? (images[0] ?? null) : null;

    const reference = image?.startsWith(CENTRAL_IMAGE_PREFIX)
      ? image.slice(CENTRAL_IMAGE_PREFIX.length)
      : null;

    return decodeRecord([
      vin,
      year,
      title,
      stock,
      url?.origin === CENTRAL_ORIGIN ? url.href.slice(CENTRAL_ORIGIN.length) : destination,
      reference !== null && reference.length <= 1500 ? reference : null,
    ]);
  });

  return { records, hash: centralHash(records) };
}
