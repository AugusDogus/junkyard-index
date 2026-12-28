import * as Engine from "../engine/public.ts";

const ORIGIN = "https://bigdsalvage.com";
const CODE = "idaho-falls";
const HEADERS = ["year", "make", "model", "vin", "color", "vehicle row", "arrival date"] as const;
const UNKNOWN_RE = /^(?:unknown|other|n\/?a|none|null|undefined|[-?]+)$/iu;
const COLOR_RE = /^[a-z]+(?:[ /-][a-z]+)*$/iu;
const okText = (v: string) => v.length > 0 && !UNKNOWN_RE.test(v);

const EXPECTED_DATATABLES =
  '$(document).ready(function(){$("#vehicles").dataTable({bLengthChange:true,"iDisplayLength":10,bInfo:false,responsive:true,"bAutoWidth":false,"pagingType":"full_numbers","order":[[6,"desc"]]});});';

const DATATABLES_SCRIPT_RE =
  /#vehicles|\b(?:dataTable|DataTable|serverSide|bServerSide|sAjaxSource)\b/u;

const AJAX_KEY_RE = /(?:^|[^-\w])["']?ajax["']?\s*:/gu;

const WP_ADMIN_AJAX_VALUE_RE =
  /^\s*(?:"(?:[^"?]*?\\?\/)?admin-ajax\.php(?:\?[^"]*)?"|'(?:[^'?]*?\\?\/)?admin-ajax\.php(?:\?[^']*)?')/iu;

const FORM_OR_PAGINATION_RE = /<form\b|\bclass\s*=\s*["'][^"']*\b(?:pagination|page-numbers)\b/iu;

function isDataTablesScript(body: string): boolean {
  if (DATATABLES_SCRIPT_RE.test(body)) return true;

  for (const match of body.matchAll(AJAX_KEY_RE)) {
    if (match.index === undefined) continue;
    const afterColon = body.slice(match.index + match[0].length);

    if (!WP_ADMIN_AJAX_VALUE_RE.test(afterColon)) return true;
  }

  return false;
}

function paginationChanged(html: string): boolean {
  const noComments = html.replace(/<!--[\s\S]*?-->/gu, "");
  const scripts: string[] = [];

  for (const m of noComments.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/giu)) {
    const body = m[1] ?? "";

    if (isDataTablesScript(body)) scripts.push(body);
  }

  if (scripts.length !== 1 || scripts[0]?.replace(/\s+/gu, "") !== EXPECTED_DATATABLES) return true;

  const markup = noComments.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");

  if (/<!--|<(?:script|style)\b/iu.test(markup) || FORM_OR_PAGINATION_RE.test(markup)) return true;

  for (const [tag] of markup.matchAll(/<a\b[^>]*>/giu)) {
    for (const m of tag
      .slice(2)
      .matchAll(/([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu)) {
      const k = m[1]?.toLowerCase();
      const v = m[2] ?? m[3] ?? m[4] ?? "";

      if (k === "rel" && v.toLowerCase().split(/\s+/u).includes("next")) return true;

      if (k === "href") {
        const url = URL.parse(v.trim(), YARD.websiteUrl);

        if (
          url?.origin === ORIGIN &&
          /^\/inventory(?:\/|$)/u.test(url.pathname) &&
          (url.searchParams.size > 0 || /\/page\//u.test(url.pathname))
        )
          return true;
      }
    }
  }

  return false;
}

const YARD = {
  code: CODE,
  name: "Big D Pick & Pull",
  operator: null,
  address: "1296 E Iona Rd",
  city: "Idaho Falls",
  state: "ID",
  stateName: "Idaho",
  postalCode: "83401",
  lat: 43.525879698073,
  lng: -112.007922057112,
  websiteUrl: `${ORIGIN}/inventory/`,
  phone: "208-522-1100",
  email: null,
  service: Engine.YardService.resolve("bigd", CODE),
  initialMinimumCount: 96,
} as const;

const pageReq = (kind: "owner-guard" | "listing", path: string): Engine.PageRequest => ({
  key: `bigd:${kind}`,
  kind,
  url: ORIGIN + path,
  expectedMime: "text/html",
  yardCode: CODE,
});

const guard = (detail: string) => ({
  yardGuardFailure: { yardCode: CODE, reason: "owner-or-config-changed" as const, detail },
});

export const BIGD_SOURCE: Engine.SourceDefinition<readonly string[]> = {
  source: "bigd",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "bigd",
    transport: "browser",
    sessionBootstrap: { url: `${ORIGIN}/`, acceptStatuses: [200, 403] },
    limits: { spacingMs: { value: 4_000, reason: "Big D 4s browser navigation gap." } },
  },
  start: () => ({ pages: [pageReq("owner-guard", "/contact/")], initialState: undefined }),
  read(page, { body: html }) {
    if (!/<\/html\s*>\s*$/iu.test(html)) throw new Error(`Big D ${page.kind} HTML is truncated.`);

    const text = Engine.readHtmlText(html);

    const owned =
      html.includes("tel:2085221100") &&
      text.includes("1296 E. Iona Rd. Idaho Falls, ID 83401") &&
      text.includes("Big D Pick & Pull");

    if (page.kind === "owner-guard")
      return owned && html.includes(YARD.websiteUrl)
        ? { next: [pageReq("listing", "/inventory/")] }
        : guard("Big D contact ownership or inventory link changed.");

    if (!owned || paginationChanged(html)) return guard("Big D inventory guard failed.");

    const table = Engine.readHtmlTable(html, {
      requiredHeaders: HEADERS,
      id: "vehicles",
      requireUnique: true,
    });

    if (!table?.complete) throw new Error("Big D inventory table missing or incomplete.");

    const rows = table.rows.map((r) => HEADERS.map((h) => r[h]?.text ?? ""));
    const sigs = new Map<string, string | null>();

    for (const r of rows) {
      const v = Engine.inventoryVin(r[3] ?? "", r[0] ?? "");

      if (v !== null)
        sigs.set(v, sigs.has(v) && sigs.get(v) !== r.join("\x1f") ? null : r.join("\x1f"));
    }

    const cars: Engine.RawRowObservation<readonly string[]>[] = [];
    const rejected: Engine.RejectedRowObservation[] = [];

    for (const m of table.malformedRows) {
      const reason = `Malformed row (${m.cells.length}/${m.expectedColumns}).`;
      rejected.push({ yardCode: CODE, vin: null, reason });
    }

    for (const [i, row] of rows.entries()) {
      const obs = Engine.inventoryVin(row[3] ?? "", row[0] ?? "");

      if (obs !== null && sigs.get(obs) === null)
        rejected.push({ yardCode: CODE, vin: obs, reason: "Conflicting duplicate VIN." });
      else cars.push({ yardCode: CODE, identityKey: obs ?? `row-${i}`, row });
    }

    return { cars, rejected };
  },
  toVehicle(r, yard) {
    const [yr = "", mk = "", md = "", rawVin = "", col = "", row = ""] = r;
    const obs = Engine.inventoryVin(rawVin, yr);
    const vin = Engine.inventoryVinWithCheckDigit(rawVin, yr);
    const year = /^\d{4}$/u.test(yr) ? Number(yr) : null;
    const make = Engine.normalizeCanonicalMake(mk);
    const model = md.trim();
    const okYear = year !== null && year >= 1886 && year <= 2100;

    const ctx = { partialVin: rawVin || null, year, make: make || null, model: model || null };

    if (vin === null || !okYear || !okText(make) || !okText(model))
      return Engine.VehicleResult.rejected(
        vin ? "Invalid YMM." : "Invalid VIN.",
        obs ?? undefined,
        ctx,
      );

    return Engine.VehicleResult.accepted({
      source: "bigd",
      vin,
      year,
      make,
      model,
      color: COLOR_RE.test(col) && okText(col) ? Engine.normalizeCanonicalColor(col) : null,
      stockNumber: null,
      imageUrl: null,
      availableDate: null,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? YARD.lat,
      lng: yard.lng ?? YARD.lng,
      section: null,
      row: /^\d{1,4}$/u.test(row) ? row : null,
      space: null,
      detailsUrl: null,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
