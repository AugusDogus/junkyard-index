import { URGIIS_TENANTS, urgiisModelRoute } from "../../src/urgiis/tenant.ts";

export type Yard = keyof typeof URGIIS_TENANTS;

export type Scenario = "complete" | "closing-drift" | "oversized";

// Counts come from docs/runbooks/urgiis-rewrite-replay.md and the pinned
// fresh-census-cap-photo and incremental-estimates qualification summaries.
export const profiles = {
  lambert: {
    bytes: 104_708_347,
    documents: 611,
    makes: 47,
    models: 512,
    modelRows: 9_311,
    arrivals: 12,
    maximum: 480,
    published: 8_985,
    excluded: 0,
    duplicates: 9,
    rejected: 329,
    photos: 8_965,
    advertised: 9_440,
    unreachable: [13, 1, 9, 1],
  },
  norbs: {
    bytes: 119_743_102,
    documents: 774,
    makes: 51,
    models: 667,
    modelRows: 10_250,
    arrivals: 46,
    maximum: 299,
    published: 8_950,
    excluded: 400,
    duplicates: 43,
    rejected: 903,
    photos: 7_236,
    advertised: 10_258,
    unreachable: [3, 2, 5, 1, 4, 1],
  },
} as const;

const noResults = "No Results Found. Try Browsing Our Parts Or Search Again";

function share(total: number, divisions: number, index: number) {
  return Math.floor(((index + 1) * total) / divisions) - Math.floor((index * total) / divisions);
}

function layout(yard: Yard) {
  const p = profiles[yard];

  const groups = Array.from({ length: p.makes }, (_, i) => ({
    label: "MAKE" + i,
    path: "/parts/MAKE" + i + "/",
  }));

  let offset = 0;
  const start = p.unreachable.length + 1;
  const totalEmpty = p.unreachable.reduce((sum, n) => sum + n, 0);
  const extra = p.advertised - p.modelRows - totalEmpty;

  return Array.from({ length: p.models }, (_, i) => {
    const makeIndex = Math.floor((i * p.makes) / p.models);
    const make = groups[makeIndex];

    if (!make) throw new Error("Synthetic IIS model lacks its make");
    const unreachable = p.unreachable[i - 1];

    const rows =
      i === 0
        ? p.maximum
        : unreachable !== undefined
          ? 0
          : share(p.modelRows - p.maximum, p.models - start, i - start);

    const advertised =
      unreachable ?? rows + (i >= start ? share(extra, p.models - start, i - start) : 0);

    const ampersand = yard === "norbs" && (i === start || i === start + 1);

    const slug = ampersand
      ? "SERIES_-and_" + i
      : unreachable !== undefined
        ? "SERIES.(" + i + ")"
        : "SERIES" + i;

    const label = ampersand ? "SERIES & " + i : slug;
    const path = make.path + slug + "/";

    const model = {
      make,
      makeIndex,
      label,
      path,
      ...urgiisModelRoute(path, URGIIS_TENANTS[yard]),
      count: advertised,
      rows,
      offset,
    };

    offset += rows;

    return model;
  });
}

type Model = ReturnType<typeof layout>[number];

const layouts: Partial<Record<Yard, Model[]>> = {};

const nativeWeights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];

function vin(id: number) {
  const digits = "212345670123" + String(id).padStart(5, "0");
  const sum = nativeWeights.reduce((n, weight, i) => n + Number(digits.charAt(i)) * weight, 0);
  const check = sum % 11;

  return digits.slice(0, 8) + (check === 10 ? "X" : String(check)) + digits.slice(9);
}

function card(yard: Yard, model: Model, id: number) {
  const p = profiles[yard];
  const excluded = id >= p.modelRows - p.excluded && id < p.modelRows;
  // Each of the 22 VINs has one contradictory donor near either end of
  // the rejected model cohort. The corresponding pages span multiple batches.
  const early = id - p.published;
  const late = id - (p.modelRows - p.excluded - 22);
  const conflict = late >= 0 && late < 22 ? late : early;

  const identity =
    id < p.published ? vin(id) : conflict >= 0 && conflict < 22 ? vin(p.published + conflict) : "";

  const stock = excluded ? "NOR6" : "S" + id;
  const text = model.make.label + " " + model.label.replaceAll("&", "&amp;");
  const href = model.donorPath + stock + "/2009";

  const photo =
    id < p.photos - p.duplicates
      ? '<img src="https://da8h1v3w8q6n5.cloudfront.net/' +
        URGIIS_TENANTS[yard].photoCodes[0] +
        "/images/" +
        id +
        '.jpg">'
      : "";

  const fields =
    "<b>Year:</b>2009<br><b>Make/Model:</b>" +
    text +
    "<br><b>VIN:</b>" +
    identity +
    "<br><b>Stock:</b>" +
    stock +
    "<br><b>Enter Date:</b>2026-11-16<br>";

  const native =
    '<div class="card-price"><div class="card-img">' +
    photo +
    '</div><div class="car-details">' +
    fields +
    '</div><button data-vehicle="2009 ' +
    text +
    " - VIN " +
    identity +
    '">Ask about vehicle</button><a href="' +
    href +
    '">See Parts</a>';

  const panel =
    '<div class="vehicle-inquiry"><label>Contact the parts counter</label><input name="message" placeholder="Part description"></div>';

  return native + panel.repeat(8) + "</div>";
}

function anchor(path: string, label: string, advertised: number) {
  return (
    '<a href="' +
    path.replaceAll("&", "&amp;") +
    '">' +
    label.replaceAll("&", "&amp;") +
    ' <span class="badge">' +
    advertised +
    "</span></a>"
  );
}

function body(yard: Yard, scenario: Scenario, index: number, models: readonly Model[]) {
  const p = profiles[yard];
  const tenant = URGIIS_TENANTS[yard];
  const closing = 3 + p.makes + p.models;

  if (index === 0 || index === closing)
    return { path: tenant.ownerPath, html: tenant.ownerClaims.join(" "), rows: 0 };

  if (index === 1 || index === closing + 1) {
    const names = models.filter((m, i) => i === 0 || models[i - 1]?.makeIndex !== m.makeIndex);

    return {
      path: tenant.makesPath,
      html:
        '<div id="iiscont"><div class="iisMakesMenu">' +
        names
          .map(({ make, makeIndex }) =>
            anchor(
              make.path,
              make.label,
              models.filter((m) => m.makeIndex === makeIndex).reduce((a, m) => a + m.count, 0),
            ),
          )
          .join("") +
        "</div></div>",
      rows: 0,
    };
  }

  if (index === 2) {
    const first = models[0];

    if (!first) throw new Error("Synthetic IIS arrivals lack their parent model");

    const html = Array.from({ length: p.arrivals }, (_, i) =>
      card(yard, first, i < p.duplicates ? i : p.modelRows + i),
    ).join("");

    return { path: tenant.arrivalsPath, html, rows: p.arrivals };
  }

  if (index < 3 + p.makes || index >= closing + 2) {
    const group = index < 3 + p.makes ? index - 3 : index - closing - 2;
    const menu = models.filter((m) => m.makeIndex === group);
    const first = menu[0];

    if (!first) throw new Error("Synthetic IIS make has no published model");
    const change = scenario === "closing-drift" && index === p.documents - 1;

    const links = menu.map((m, i) =>
      anchor(m.path, m.label, m.count + (i === 0 && change ? 200 : 0)),
    );

    return {
      path: first.make.path,
      html: '<div id="iiscont"><div id="menumodellist">' + links.join("") + "</div></div>",
      rows: 0,
    };
  }

  const model = models[index - 3 - p.makes];

  if (!model) throw new Error("Missing synthetic IIS model");

  const html = model.rows
    ? Array.from({ length: model.rows }, (_, i) => card(yard, model, model.offset + i)).join("")
    : noResults;

  return {
    path: model.requestPath,
    html: '<div id="iiscont">' + html + "</div>",
    rows: model.rows,
  };
}

// Model pages get a larger body in proportion to their card counts. The
// remaining bytes represent the shared WordPress theme and inline assets.
export function urgiisRuntimeDocument(yard: Yard, scenario: Scenario, ordinal: number) {
  const p = profiles[yard];

  if (!Number.isSafeInteger(ordinal) || ordinal < 0)
    throw new Error("Invalid synthetic IIS ordinal");

  if (ordinal >= p.documents) return undefined;
  const models = (layouts[yard] ??= layout(yard));
  const native = body(yard, scenario, ordinal, models);
  const tenant = URGIIS_TENANTS[yard];

  const prefix =
    '<html><head><title>Latest Vehicle Arrivals</title><script>var urgid = "' +
    tenant.urgid +
    '";</script><style>';

  const suffix = "</style></head><body>" + native.html + "</body></html>";
  const rowBytes = 2600;

  const bytes =
    scenario === "oversized" && ordinal === 0
      ? 4 * 1024 * 1024 + 1
      : share(p.bytes - rowBytes * (p.modelRows + p.arrivals), p.documents, ordinal) +
        rowBytes * native.rows;

  const pad = bytes - Buffer.byteLength(prefix + suffix);

  if (pad < 0) throw new Error("Synthetic IIS HTML exceeds its planned native size");
  const css = ".inventory-card .vehicle-details { display: block; margin: 1rem; }\n";

  return {
    url: new URL(native.path, tenant.origin).href,
    html: prefix + css.repeat(Math.floor(pad / css.length)) + " ".repeat(pad % css.length) + suffix,
  };
}
