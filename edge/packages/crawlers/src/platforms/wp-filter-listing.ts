import {
  Schema,
  VehicleResult,
  documentedOverride,
  inventoryVinWithCheckDigit,
  normalizeCanonicalColor,
  normalizeCanonicalMake,
  type IngestionSource,
  type PageRequest,
  type RawRowObservation,
  type RejectedRowObservation,
  type SourceDefinition,
  type UserAgentProfile,
} from "../engine/public.ts";
import { buildWpYard, parseUsSlashDate, wpText, type WpYardConfig } from "./wp-html.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "./transient-statuses.ts";

export interface WpFilterListingRow {
  readonly id: string;
  readonly url: string;
  readonly imageUrl: string | null;
  readonly dateAdded: string | null;
  readonly year: string | null;
  readonly make: string | null;
  readonly model: string | null;
  readonly vin: string | null;
  readonly color: string | null;
  readonly engine: string | null;
  readonly transmission: string | null;
}

type WpFilterListingBufferedRow = readonly [
  id: string,
  url: string,
  imageUrl: string | null,
  dateAdded: string | null,
  year: string | null,
  make: string | null,
  model: string | null,
  vin: string | null,
  color: string | null,
  engine: string | null,
  transmission: string | null,
];

export type WpFilterListingState = {
  readonly expectedTotal: number | null;
  readonly bufferedRows: readonly WpFilterListingBufferedRow[];
};

export interface WpFilterListingConfig {
  readonly source: IngestionSource;
  readonly label: string;
  readonly origin: string;
  readonly catalogPath?: string | undefined;
  readonly pageSize: number;
  readonly yard: Omit<WpYardConfig, "source">;
  readonly allowedListingHosts: readonly string[];
  readonly canonicalListingHost?: string | undefined;
  readonly allowedImageHosts: readonly string[];
  readonly requireSpecCells: boolean;
  readonly preferDataSrcImage: boolean;
  readonly normalizeColor: boolean;
  readonly includeSourceMake: boolean;
  readonly rejectDashPlaceholders: boolean;
  readonly maxYearMode: "2100" | "current-plus-1";
  readonly acceptLanguage?: string | undefined;
  readonly userAgentProfile?: UserAgentProfile | undefined;
}

const AjaxEnvelopeSchema = Schema.Struct({
  content: Schema.String,
  number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});

const decodeEnvelope = Schema.decodeUnknownSync(Schema.fromJsonString(AjaxEnvelopeSchema));

function readOptionalSpecCell(block: string, category: string): string | null {
  const pattern = new RegExp(
    `<tr\\s+class=['"]listing_category_${category}['"]\\s*>\\s*<td\\s+class=['"]option\\s+(?:primary|secondary)['"]\\s*>[\\s\\S]*?<\\/td>\\s*<td\\s+class=['"]spec['"]\\s*>([\\s\\S]*?)<\\/td>\\s*<\\/tr>`,
    "iu",
  );

  const match = pattern.exec(block);

  if (match?.[1] === undefined) return null;
  const decoded = wpText(match[1]);

  return decoded.length > 0 ? decoded : null;
}

function validateListingUrl(
  raw: string,
  origin: string,
  allowedHosts: readonly string[],
  canonicalHost?: string,
): string | null {
  const parsed = URL.parse(raw.trim(), origin);

  if (
    parsed === null ||
    parsed.protocol !== "https:" ||
    !allowedHosts.includes(parsed.hostname) ||
    !/^\/listings\/[a-z0-9-]+\/?$/iu.test(parsed.pathname) ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    return null;
  }

  if (canonicalHost !== undefined) {
    parsed.hostname = canonicalHost;
  }

  return parsed.href;
}

function validateImageUrl(raw: string, allowedHosts: readonly string[]): string | null {
  const trimmed = raw.trim();

  if (trimmed.length === 0) return null;
  const parsed = URL.parse(trimmed);

  if (parsed === null || parsed.protocol !== "https:" || !allowedHosts.includes(parsed.hostname)) {
    return null;
  }

  return parsed.href;
}

function extractPreviewImage(
  block: string,
  allowedHosts: readonly string[],
  preferDataSrc: boolean,
): string | null {
  if (preferDataSrc) {
    const imgPattern = /<img\b[^>]*\bclass=["'][^"']*\bpreview\b[^"']*["'][^>]*>/giu;

    for (const match of block.matchAll(imgPattern)) {
      const tag = match[0];
      const dataSrc = /\bdata-src=["']([^"']+)["']/iu.exec(tag)?.[1];

      if (dataSrc !== undefined) {
        const url = validateImageUrl(dataSrc, allowedHosts);

        if (url !== null) return url;
      }

      const src = /\bsrc=["']([^"']+)["']/iu.exec(tag)?.[1];

      if (src !== undefined) {
        const url = validateImageUrl(src, allowedHosts);

        if (url !== null) return url;
      }
    }

    return null;
  }

  const imgMatch =
    /<img\b[^>]*\bsrc=["']([^"']*)["'][^>]*\bclass=["'][^"']*\bpreview\b[^"']*["']|<img\b[^>]*\bclass=["'][^"']*\bpreview\b[^"']*["'][^>]*\bsrc=["']([^"']*)["']/iu.exec(
      block,
    );

  return validateImageUrl(imgMatch?.[1] ?? imgMatch?.[2] ?? "", allowedHosts);
}

export interface WpFilterListingPage {
  readonly total: number;
  readonly lastPage: number;
  readonly rows: readonly WpFilterListingRow[];
}

export function parseWpFilterListingPage(
  rawJson: string,
  pageNumber: number,
  config: WpFilterListingConfig,
): WpFilterListingPage {
  if (!Number.isSafeInteger(pageNumber) || pageNumber < 1) {
    throw new Error(`Invalid ${config.label} page number ${String(pageNumber)}.`);
  }

  let envelope: typeof AjaxEnvelopeSchema.Type;

  try {
    envelope = decodeEnvelope(rawJson);
  } catch (cause) {
    throw new Error(
      `${config.label} admin-ajax page ${pageNumber} failed { content, number } validation: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  const total = envelope.number;
  const lastPage = Math.ceil(total / config.pageSize);

  if (pageNumber > lastPage) {
    throw new Error(
      `${config.label} requested page ${pageNumber} exceeds total pages ${lastPage} (number=${total}).`,
    );
  }

  const blocks = envelope.content.split(/<div\s+class="inventory\b/iu).slice(1);

  const expectedCount =
    pageNumber < lastPage ? config.pageSize : total - (lastPage - 1) * config.pageSize;

  if (blocks.length !== expectedCount) {
    throw new Error(
      `${config.label} page ${pageNumber} returned ${blocks.length} cards; expected ${expectedCount} (number=${total}).`,
    );
  }

  const readSpec = (block: string, category: string): string | null => {
    const val = readOptionalSpecCell(block, category);

    if (val === null && config.requireSpecCells) {
      throw new Error(`Missing ${config.label} listing spec cell ${category}.`);
    }

    return val;
  };

  const rows = blocks.map((block): WpFilterListingRow => {
    const id = /\bdata-listing=["'](\d+)["']/iu.exec(block)?.[1];

    if (id === undefined) {
      throw new Error(`Missing ${config.label} data-listing identifier.`);
    }

    const href = /<a\s+class=["']inventory["']\s+href=["']([^"']+)["']/iu.exec(block)?.[1];

    const url =
      href !== undefined
        ? validateListingUrl(
            href,
            config.origin,
            config.allowedListingHosts,
            config.canonicalListingHost,
          )
        : null;

    if (url === null) {
      throw new Error(`Invalid or missing ${config.label} listing URL for listing ${id}.`);
    }

    const rawVin = readSpec(block, "vin-number");

    return {
      id,
      url,
      imageUrl: extractPreviewImage(block, config.allowedImageHosts, config.preferDataSrcImage),
      dateAdded: readSpec(block, "date-added"),
      year: readSpec(block, "year"),
      make: readSpec(block, "make"),
      model: readSpec(block, "model"),
      vin: rawVin !== null ? rawVin.toUpperCase() : null,
      color: readOptionalSpecCell(block, "exterior-color"),
      engine: readOptionalSpecCell(block, "engine"),
      transmission: readOptionalSpecCell(block, "transmission"),
    };
  });

  return { total, lastPage, rows };
}

function cleanUsable(value: string | null | undefined, rejectDashes: boolean): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();

  if (
    trimmed.length === 0 ||
    trimmed.length > 200 ||
    !/[A-Z0-9]/iu.test(trimmed) ||
    /^(?:unknown|other|n\/?a|null|none|undefined)$/iu.test(trimmed) ||
    (rejectDashes && /^[-?]+$/u.test(trimmed))
  ) {
    return null;
  }

  return trimmed;
}

export function createWpFilterListingSource(
  config: WpFilterListingConfig,
): SourceDefinition<WpFilterListingRow, WpFilterListingState> {
  const yard = buildWpYard({ source: config.source, ...config.yard });
  const catalogUrl = `${config.origin}${config.catalogPath ?? "/inventory/"}`;
  const ajaxUrl = `${config.origin}/wp-admin/admin-ajax.php`;

  const extraHeaders =
    config.acceptLanguage !== undefined
      ? {
          Accept: "application/json, text/html, */*;q=0.8",
          Referer: catalogUrl,
          "X-Requested-With": "XMLHttpRequest",
          "Cache-Control": "no-cache",
          "Accept-Language": config.acceptLanguage,
        }
      : {
          Accept: "application/json, text/html, */*;q=0.8",
          Referer: catalogUrl,
          "X-Requested-With": "XMLHttpRequest",
          "Cache-Control": "no-cache",
        };

  const pageRequest = (pageNumber: number): PageRequest => ({
    key: `${config.source}:page:${pageNumber}`,
    kind: "listing",
    url: ajaxUrl,
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: `action=filter_listing&paged=${pageNumber}`,
    extraHeaders,
    expectedMime: "application/json",
    allowedContentTypes: ["text/html"],
    followRedirects: false,
    deferrableStatuses: [403, ...TRANSIENT_ORIGIN_STATUSES],
    yardCode: yard.code,
  });

  return {
    source: config.source,
    yards: { kind: "static", yards: [yard] },
    site: {
      baseUrl: config.origin,
      platform: "wp-filter-listing",
      transport: "http",
      userAgentProfile: config.userAgentProfile,
      limits: {
        spacingMs: documentedOverride(
          10_000,
          "Honor robots.txt Crawl-delay: 10 on WordPress filter_listing origin.",
        ),
        notReadMaxRatio: documentedOverride(0.1, "Preserve legacy 10% maximum rejection ratio."),
      },
    },
    start: () => ({
      pages: [pageRequest(1)],
      initialState: { expectedTotal: null, bufferedRows: [] },
    }),
    read(page, body, ctx) {
      const pageNumText = page.key.split(":").at(-1) ?? "";
      const pageNumber = Number(pageNumText);
      const parsed = parseWpFilterListingPage(body.body, pageNumber, config);

      if (ctx.state.expectedTotal !== null && parsed.total !== ctx.state.expectedTotal) {
        throw new Error(
          `${config.label} catalog total changed mid-crawl from ${ctx.state.expectedTotal} to ${parsed.total} on page ${pageNumber}.`,
        );
      }

      const expectedTotal = ctx.state.expectedTotal ?? parsed.total;

      const bufferedRows: WpFilterListingBufferedRow[] = [
        ...ctx.state.bufferedRows,
        ...parsed.rows.map((row): WpFilterListingBufferedRow => [
          row.id,
          row.url,
          row.imageUrl,
          row.dateAdded,
          row.year,
          row.make,
          row.model,
          row.vin,
          row.color,
          row.engine,
          row.transmission,
        ]),
      ];

      if (pageNumber < parsed.lastPage) {
        return {
          bufferedCount: parsed.rows.length,
          next: [pageRequest(pageNumber + 1)],
          state: { expectedTotal, bufferedRows },
        };
      }

      if (bufferedRows.length !== expectedTotal) {
        throw new Error(
          `${config.label} collected ${bufferedRows.length} rows across ${parsed.lastPage} pages; expected ${expectedTotal}.`,
        );
      }

      const allRows: WpFilterListingRow[] = bufferedRows.map(
        ([id, url, imageUrl, dateAdded, year, make, model, vin, color, engine, transmission]) => ({
          id,
          url,
          imageUrl,
          dateAdded,
          year,
          make,
          model,
          vin,
          color,
          engine,
          transmission,
        }),
      );

      const claims = new Map<string, Set<string>>();

      for (const row of allRows) {
        const rawYear = row.year?.trim() ?? "";

        const vin =
          row.vin !== null && rawYear.length > 0
            ? inventoryVinWithCheckDigit(row.vin, rawYear)
            : null;

        if (vin !== null) {
          const claimSet = claims.get(vin) ?? new Set<string>();
          claimSet.add(
            JSON.stringify([
              rawYear,
              normalizeCanonicalMake(row.make ?? ""),
              (row.model ?? "").trim().toUpperCase(),
            ]),
          );
          claims.set(vin, claimSet);
        }
      }

      // Deterministic ordering across identical VINs: newest date added first, then highest listing id.
      const ordered = [...allRows].sort((a, b) => {
        const dateA = parseUsSlashDate(a.dateAdded, "iso-date") ?? "";
        const dateB = parseUsSlashDate(b.dateAdded, "iso-date") ?? "";

        return dateB.localeCompare(dateA) || Number(b.id) - Number(a.id);
      });

      const cars: RawRowObservation<WpFilterListingRow>[] = [];
      const rejected: RejectedRowObservation[] = [];

      for (const row of ordered) {
        const rawYear = row.year?.trim() ?? "";

        const vin =
          row.vin !== null && rawYear.length > 0
            ? inventoryVinWithCheckDigit(row.vin, rawYear)
            : null;

        if (vin !== null && (claims.get(vin)?.size ?? 0) > 1) {
          const rawMake = cleanUsable(row.make, config.rejectDashPlaceholders);

          rejected.push({
            yardCode: yard.code,
            vin,
            reason: "Conflicting year/make/model claims for identical VIN.",
            context: {
              partialVin: row.vin,
              year: /^\d{4}$/u.test(rawYear) ? Number(rawYear) : null,
              make: rawMake !== null ? normalizeCanonicalMake(rawMake) : null,
              model: cleanUsable(row.model, config.rejectDashPlaceholders),
              detailsUrl: row.url,
            },
          });
          continue;
        }

        cars.push({
          yardCode: yard.code,
          identityKey: row.vin ?? `listing-${row.id}`,
          row,
        });
      }

      return {
        cars,
        rejected,
        empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
        state: { expectedTotal, bufferedRows: [] },
      };
    },
    toVehicle(row, yardDef) {
      const rawYear = row.year?.trim() ?? "";

      const vin =
        row.vin !== null && rawYear.length > 0
          ? inventoryVinWithCheckDigit(row.vin, rawYear)
          : null;

      const year = /^\d{4}$/u.test(rawYear) ? Number(rawYear) : null;

      const maxYear =
        config.maxYearMode === "current-plus-1" ? new Date().getUTCFullYear() + 1 : 2100;

      const rawMake = cleanUsable(row.make, config.rejectDashPlaceholders);
      const make = rawMake !== null ? normalizeCanonicalMake(rawMake) : "";
      const model = cleanUsable(row.model, config.rejectDashPlaceholders);

      if (
        vin === null ||
        /^([A-Z0-9])\1+$/u.test(vin) ||
        year === null ||
        year < 1886 ||
        year > maxYear ||
        make.length === 0 ||
        model === null
      ) {
        return VehicleResult.rejected(
          vin === null ? "Invalid or missing check-digit VIN." : "Invalid required YMM.",
          vin ?? undefined,
          {
            partialVin: row.vin,
            year,
            make: make.length > 0 ? make : null,
            model,
            detailsUrl: row.url,
          },
        );
      }

      const rawColor = cleanUsable(row.color, config.rejectDashPlaceholders);
      const color = config.normalizeColor ? normalizeCanonicalColor(rawColor) : rawColor;

      return VehicleResult.accepted({
        source: config.source,
        vin,
        year,
        make,
        model,
        sourceMake: config.includeSourceMake ? rawMake : undefined,
        sourceModel: config.includeSourceMake ? model : undefined,
        color,
        stockNumber: null,
        imageUrl: row.imageUrl,
        availableDate: parseUsSlashDate(row.dateAdded, "iso-date"),
        locationCode: yardDef.code,
        locationName: yardDef.name,
        locationCity: yardDef.city,
        state: yardDef.stateName,
        stateAbbr: yardDef.state,
        lat: yardDef.lat ?? config.yard.lat,
        lng: yardDef.lng ?? config.yard.lng,
        section: null,
        row: null,
        space: null,
        detailsUrl: row.url,
        partsUrl: null,
        pricesUrl: null,
        engine: cleanUsable(row.engine, config.rejectDashPlaceholders),
        trim: null,
        transmission: cleanUsable(row.transmission, config.rejectDashPlaceholders),
      });
    },
  };
}
