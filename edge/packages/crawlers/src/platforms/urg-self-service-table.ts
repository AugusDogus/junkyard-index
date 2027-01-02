import {
  PageBody,
  VehicleResult,
  inventoryVin,
  normalizeCanonicalMake,
  type CensusVehicle,
  type IngestionSource,
  type PageRequest,
  type RawRowObservation,
  type RealVinConflictPolicy,
  type RejectedRowObservation,
  type SourceDefinition,
  type UserAgentProfile,
  pageContacts,
  type ContactField,
} from "../engine/public.ts";
import {
  assertCompleteUrgHtml,
  buildUrgPageRequest,
  buildUrgSiteConfig,
  buildUrgYardDefinition,
  hasUrgClass,
  parseUrgDate,
  parseUrgPaginationNavs,
  parseUrgSelectByClass,
  parseUrgTable,
  urgFingerprint,
  urgOptionalText,
  urgValidVin,
  verifyUrgFacilityScope,
  verifyUrgFacilityScopeRequiredIds,
  verifyUrgInventoryStatement,
  verifyUrgSearchForm,
  type UrgDateFormat,
  type UrgEmittedTableRow,
  type UrgFacilityScopeMode,
  type UrgLimitsPreset,
  type UrgTableRow,
  type UrgVinValidation,
  type UrgYardSpec,
} from "./urg-self-service-html.ts";

// ---------------------------------------------------------------------------
// 1. Single-Yard Paginated Table Platform (alln1, grandpajohns, ewepullet)
// ---------------------------------------------------------------------------

type PendingTableTie = {
  readonly date: string;
  readonly repeats: number;
  readonly shownKeys: readonly string[];
};

export type UrgPaginatedTableState = {
  readonly lastPage: number | null;
  readonly openingPage1Anchor: string | null;
  readonly pageFingerprints: readonly string[];
  readonly seenRowKeys: readonly string[];
  readonly seenVins: readonly string[];
  readonly seenStocks: readonly string[];
  readonly boundaryDate: string | null;
  readonly boundaryOrdered: boolean;
  readonly boundaryRepeats: number;
  readonly boundaryKeys: readonly string[];
  readonly pendingTies: readonly PendingTableTie[];
};

const INITIAL_PAGINATED_TABLE_STATE: UrgPaginatedTableState = {
  lastPage: null,
  openingPage1Anchor: null,
  pageFingerprints: [],
  seenRowKeys: [],
  seenVins: [],
  seenStocks: [],
  boundaryDate: null,
  boundaryOrdered: true,
  boundaryRepeats: 0,
  boundaryKeys: [],
  pendingTies: [],
};

export interface UrgPaginatedTableConfig {
  readonly source: IngestionSource;
  readonly origin: string;
  readonly yard: UrgYardSpec;
  readonly urgId: string;
  readonly facilityScopeMode: UrgFacilityScopeMode;
  readonly limitsPreset: UrgLimitsPreset;
  readonly userAgentProfile?: UserAgentProfile | undefined;
  readonly realVinConflictPolicy?: RealVinConflictPolicy | undefined;
  readonly noCacheHeader?: boolean | undefined;
  readonly closingAnchorReRead?: boolean | undefined;
  readonly pageSize: number;
  readonly maxPages: number;
  readonly pageUrl: (page: number) => string;
  readonly parsePageNumberFromUrl: (
    rawUrl: string,
    nonce: string | null,
  ) => { readonly page: number; readonly canonicalUrl: string } | null;
  readonly ownerGuard?:
    | {
        readonly url: string;
        readonly verify: (rawHtml: string, cleanHtml: string) => boolean;
        readonly failureDetail: string;
        readonly contactFields?: readonly ContactField[] | undefined;
      }
    | undefined;
  readonly cacheBust?: boolean | undefined;
  readonly deferOn403?: boolean | undefined;
  readonly requireInventoryStatement?: boolean | undefined;
  readonly verifySearchForm?: boolean | undefined;
  readonly checkBootstrapTableAttrs?: boolean | undefined;
  readonly requireFirstCellTh?: boolean | undefined;
  readonly requireTwoPaginationNavs?: boolean | undefined;
  readonly requirePreviousLink?: boolean | undefined;
  readonly strictEntities?: boolean | undefined;
  readonly strictRowUniqueness?: boolean | undefined;
  readonly setDateTieRecovery?:
    | {
        readonly searchUrl: (date: string) => string;
        readonly maxTieSearches: number;
      }
    | undefined;
  readonly vinValidation: UrgVinValidation;
  readonly dateFormat: UrgDateFormat;
  readonly quarantinePositions?: readonly string[] | undefined;
  readonly detectIntraPageVinConflicts?: boolean | undefined;
  readonly sortWithinPage?: boolean | undefined;
  readonly includeSourceMake?: boolean | undefined;
  readonly includeSourceModel?: boolean | undefined;
  readonly maxYearRule?: "2100" | "current-plus-one" | undefined;
  readonly parsePhoto: (cellHtml: string, stock: string) => string | null;
  readonly parseStock: (raw: string) => string | null;
  readonly parseRow: (raw: string) => string | null;
  readonly detailsUrl: (vin: string) => string;
}

function buildTableRowFingerprint(row: UrgTableRow, imageUrl: string | null): string {
  return urgFingerprint(
    JSON.stringify([
      row.year,
      row.make,
      row.model,
      row.row,
      row.date,
      row.vin,
      row.stock,
      row.freshSet,
      imageUrl,
    ]),
  );
}

function verifyCacheBustResponse(body: PageBody, label: string): string {
  const nonce = URL.parse(body.finalUrl)?.searchParams.get("cb") ?? null;

  if (nonce === null || nonce.length === 0) {
    throw new Error(`${label} cache-busted request missing cb nonce on finalUrl.`);
  }

  const xCacheHit = body.cache.xCache !== null && /hit/iu.test(body.cache.xCache ?? "");

  if (
    xCacheHit ||
    PageBody.isServedFromCache(body.cache) ||
    (body.cache.ageSeconds !== null && body.cache.ageSeconds > 0)
  ) {
    throw new Error(
      `${label} returned cached response (x-cache=${String(body.cache.xCache)}, cf=${String(body.cache.cfCacheStatus)}, age=${String(body.cache.ageSeconds)}) despite cb nonce.`,
    );
  }

  return nonce;
}

function sortEwepulletStyleRows(
  rows: readonly UrgEmittedTableRow[],
): readonly UrgEmittedTableRow[] {
  return [...rows].sort((a, b) => {
    const da = parseUrgDate(a.date, "ymd") ?? "";
    const db = parseUrgDate(b.date, "ymd") ?? "";

    if (da !== db) return db.localeCompare(da);

    if (a.freshSet !== b.freshSet) return a.freshSet ? -1 : 1;
    const ia = a.imageUrl !== null ? 1 : 0;
    const ib = b.imageUrl !== null ? 1 : 0;

    if (ia !== ib) return ib - ia;

    if (a.stock !== b.stock) return a.stock.localeCompare(b.stock);

    return a.row.localeCompare(b.row);
  });
}

export function createUrgPaginatedTableSource(
  config: UrgPaginatedTableConfig,
): SourceDefinition<UrgEmittedTableRow, UrgPaginatedTableState> {
  const yard = buildUrgYardDefinition(config.source, config.yard);
  const label = `${config.source} (${yard.code})`;
  const quarantineSet = new Set(config.quarantinePositions ?? []);
  const cacheBustParam = config.cacheBust === true ? "cb" : undefined;

  /**
   * The VIN a row must not share with another row. Quarantined rows are never published, and a yard
   * can list one held car under two stock numbers, so only their stock and record must be unique.
   */
  const yardFloorVin = (r: UrgTableRow): string | null =>
    quarantineSet.has(r.row.trim()) ? null : urgValidVin(r.vin, r.year, config.vinValidation);

  const makePageReq = (pageNum: number): PageRequest =>
    buildUrgPageRequest({
      key: `${config.source}:page:${pageNum}`,
      kind: "listing",
      url: config.pageUrl(pageNum),
      yardCode: yard.code,
      deferOn403: config.deferOn403,
      cacheBustParam,
      noCacheHeader: config.noCacheHeader,
    });

  const makeSearchReq = (date: string): PageRequest =>
    buildUrgPageRequest({
      key: `${config.source}:search:${date}`,
      kind: "directory",
      url: config.setDateTieRecovery?.searchUrl(date) ?? "",
      yardCode: yard.code,
      deferOn403: config.deferOn403,
      cacheBustParam,
      noCacheHeader: config.noCacheHeader,
    });

  const makeClosingReReadReqs = (): readonly PageRequest[] => {
    if (config.closingAnchorReRead !== true) return [];
    const reqs: PageRequest[] = [];

    if (config.ownerGuard !== undefined) {
      reqs.push(
        buildUrgPageRequest({
          key: `${config.source}:closing:owner`,
          kind: "owner-guard",
          url: config.ownerGuard.url,
          yardCode: yard.code,
          deferOn403: config.deferOn403,
          noCacheHeader: config.noCacheHeader,
        }),
      );
    }

    reqs.push(
      buildUrgPageRequest({
        key: `${config.source}:closing:page:1`,
        kind: "config-guard",
        url: config.pageUrl(1),
        yardCode: yard.code,
        deferOn403: config.deferOn403,
        cacheBustParam,
        noCacheHeader: config.noCacheHeader,
      }),
    );

    return reqs;
  };

  const emitTableRows = (rows: readonly UrgTableRow[], fetchedAt: number) => {
    const maxYear =
      config.maxYearRule === "current-plus-one" ? new Date(fetchedAt).getUTCFullYear() + 1 : 2100;

    let mapped: readonly UrgEmittedTableRow[] = rows.map((r) => ({
      yardCode: yard.code,
      year: r.year,
      make: r.make,
      model: r.model,
      row: r.row,
      date: r.date,
      vin: r.vin,
      stock: r.stock,
      freshSet: /fresh\s*set/iu.test(r.freshSet),
      imageUrl: config.parsePhoto(r.imageCellHtml, r.stock),
      maxYear,
      detailsUrl: null,
    }));

    if (config.sortWithinPage === true) {
      mapped = sortEwepulletStyleRows(mapped);
    }

    const conflictVins = new Set<string>();

    if (config.detectIntraPageVinConflicts === true) {
      const claims = new Map<string, Set<string>>();

      for (const r of mapped) {
        const vin = urgValidVin(r.vin, r.year, config.vinValidation);

        if (vin === null) continue;
        const set = claims.get(vin) ?? new Set<string>();

        set.add(
          JSON.stringify([
            r.year.trim(),
            normalizeCanonicalMake(r.make).toUpperCase(),
            r.model.trim().toUpperCase(),
          ]),
        );
        claims.set(vin, set);
      }

      for (const [vin, set] of claims) {
        if (set.size > 1) conflictVins.add(vin);
      }
    }

    const cars: RawRowObservation<UrgEmittedTableRow>[] = [];
    const rejected: RejectedRowObservation[] = [];

    for (let idx = 0; idx < mapped.length; idx += 1) {
      const r = mapped[idx];

      if (r === undefined) continue;
      const vin = urgValidVin(r.vin, r.year, config.vinValidation);

      if (vin !== null && conflictVins.has(vin)) {
        rejected.push({
          yardCode: yard.code,
          vin,
          reason: "Conflicting duplicate VIN on page.",
          context: {
            stockNumber: config.parseStock(r.stock),
            partialVin: r.vin || null,
            year: /^\d{4}$/u.test(r.year.trim()) ? Number(r.year.trim()) : null,
            make: r.make.trim() || null,
            model: r.model.trim() || null,
          },
        });
        continue;
      }

      cars.push({
        yardCode: yard.code,
        identityKey: vin ?? `${r.stock || "row"}-${idx}`,
        row: r,
      });
    }

    return { cars, rejected };
  };

  return {
    source: config.source,
    realVinConflictPolicy: config.realVinConflictPolicy,
    yards: { kind: "static", yards: [yard] },
    site: buildUrgSiteConfig(config.origin, config.limitsPreset, {
      userAgentProfile: config.userAgentProfile,
      enforceTenPercentNotReadCap: true,
    }),
    start: () => ({
      pages:
        config.ownerGuard !== undefined
          ? [
              buildUrgPageRequest({
                key: `${config.source}:owner`,
                kind: "owner-guard",
                url: config.ownerGuard.url,
                yardCode: yard.code,
                deferOn403: config.deferOn403,
                noCacheHeader: config.noCacheHeader,
              }),
            ]
          : [makePageReq(1)],
      initialState: INITIAL_PAGINATED_TABLE_STATE,
    }),
    read(page, body, { state }) {
      const raw = PageBody.readText(body);
      const clean = assertCompleteUrgHtml(raw, label);

      if (page.kind === "owner-guard") {
        if (config.ownerGuard === undefined || !config.ownerGuard.verify(raw, clean)) {
          return {
            yardGuardFailure: {
              yardCode: yard.code,
              reason: "owner-or-config-changed",
              detail:
                config.ownerGuard?.failureDetail ?? `${label} physical yard ownership changed.`,
            },
          };
        }

        if (page.key === `${config.source}:closing:owner`) {
          return { state };
        }

        return {
          contacts: pageContacts(yard.code, raw, config.ownerGuard.contactFields),
          next: [makePageReq(1)],
          state,
        };
      }

      const nonce = config.cacheBust === true ? verifyCacheBustResponse(body, label) : null;

      verifyUrgFacilityScope(raw, config.urgId, config.facilityScopeMode, label);

      if (config.requireInventoryStatement === true) {
        verifyUrgInventoryStatement(clean, label);
      }

      if (page.key === `${config.source}:closing:page:1`) {
        if (config.verifySearchForm === true) {
          const fields: [string, string][] = [
            ["k", "1"],
            ["view", "table"],
            ["search", ""],
          ];

          if (nonce !== null) fields.push(["cb", nonce]);
          verifyUrgSearchForm(
            clean,
            { action: "/inventory/ANY/ANY/", fields, strictEntities: config.strictEntities },
            label,
          );
        }

        const closingRows = parseUrgTable(clean, {
          label: `${label} closing page 1`,
          minRows: 1,
          maxRows: config.pageSize,
          checkBootstrapTableAttrs: config.checkBootstrapTableAttrs,
          requireFirstCellTh: config.requireFirstCellTh,
          strictEntities: config.strictEntities,
        });

        const closingPaging = parseUrgPaginationNavs(clean, {
          label: `${label} closing page 1`,
          origin: config.origin,
          expectedPage: 1,
          maxPages: config.maxPages,
          requireTwoNavs: config.requireTwoPaginationNavs,
          requirePreviousLink: config.requirePreviousLink,
          strictEntities: config.strictEntities,
          parsePageFromUrl: (href) => config.parsePageNumberFromUrl(href, nonce),
        });

        const closingRowFps = closingRows.map((r) =>
          buildTableRowFingerprint(r, config.parsePhoto(r.imageCellHtml, r.stock)),
        );

        const closingAnchor = urgFingerprint(
          JSON.stringify([closingPaging.lastPage, ...closingRowFps]),
        );

        if (
          state.lastPage === null ||
          closingPaging.lastPage !== state.lastPage ||
          state.openingPage1Anchor === null ||
          closingAnchor !== state.openingPage1Anchor
        ) {
          throw new Error(
            `${label} closing page 1 anchor or pagination drifted during the crawl; completeness unproven.`,
          );
        }

        return { state };
      }

      const searchPrefix = `${config.source}:search:`;

      if (page.key.startsWith(searchPrefix)) {
        const tieDate = page.key.slice(searchPrefix.length);

        if (parseUrgDate(tieDate, "ymd") !== tieDate) {
          throw new Error(`${label} invalid Set Date search key "${tieDate}".`);
        }

        if (config.verifySearchForm === true) {
          const fields: [string, string][] = [
            ["k", "1"],
            ["view", "table"],
            ["search", tieDate],
          ];

          if (nonce !== null) fields.push(["cb", nonce]);
          verifyUrgSearchForm(
            clean,
            { action: "/inventory/ANY/ANY/", fields, strictEntities: config.strictEntities },
            label,
          );
        }

        const hasPaginationNav = [...clean.matchAll(/<nav\b([^>]*)>/giu)].some((m) =>
          hasUrgClass(m[1] ?? "", "iis-upull-pagination-wrapper"),
        );

        if (hasPaginationNav || /[?&](?:amp;|#0*38;)?pagenum=/iu.test(clean)) {
          throw new Error(
            `${label} Set Date search for ${tieDate} published pagination; completeness unproven.`,
          );
        }

        const rows = parseUrgTable(clean, {
          label: `${label} search ${tieDate}`,
          minRows: 1,
          maxRows: config.pageSize - 1,
          checkBootstrapTableAttrs: config.checkBootstrapTableAttrs,
          requireFirstCellTh: config.requireFirstCellTh,
          strictEntities: config.strictEntities,
        });

        if (rows.some((r) => r.date !== tieDate)) {
          throw new Error(
            `${label} Set Date search for ${tieDate} returned rows from another date.`,
          );
        }

        const tie = state.pendingTies.find((t) => t.date === tieDate);

        if (tie === undefined) {
          throw new Error(`${label} unexpected Set Date search for "${tieDate}".`);
        }

        const rowFps = rows.map((r) =>
          buildTableRowFingerprint(r, config.parsePhoto(r.imageCellHtml, r.stock)),
        );

        const listed = new Set(rowFps);
        const shown = new Set(tie.shownKeys);
        const missing = tie.shownKeys.filter((fp) => !listed.has(fp)).length;
        const hiddenRows = rows.filter((_, i) => !shown.has(rowFps[i] ?? ""));

        if (listed.size !== rowFps.length || missing > 0 || hiddenRows.length !== tie.repeats) {
          throw new Error(
            `${label} Set Date search for ${tieDate} found ${hiddenRows.length} hidden donors (expected ${tie.repeats}, missing ${missing}); inventory drifted.`,
          );
        }

        const seenVins = new Set(state.seenVins);
        const seenStocks = new Set(state.seenStocks);
        const seenRowKeys = new Set(state.seenRowKeys);

        for (const r of hiddenRows) {
          const fp = buildTableRowFingerprint(r, config.parsePhoto(r.imageCellHtml, r.stock));
          const vin = yardFloorVin(r);
          const stock = config.parseStock(r.stock);

          if (
            seenRowKeys.has(fp) ||
            (vin !== null && seenVins.has(vin)) ||
            (stock !== null && seenStocks.has(stock))
          ) {
            throw new Error(
              `${label} Set Date search for ${tieDate} repeated an already admitted VIN, stock, or record.`,
            );
          }

          seenRowKeys.add(fp);

          if (vin !== null) seenVins.add(vin);

          if (stock !== null) seenStocks.add(stock);
        }

        const remainingTies = state.pendingTies.filter((t) => t.date !== tieDate);
        const emitted = emitTableRows(hiddenRows, body.fetchedAt);
        const closingNext = remainingTies.length === 0 ? makeClosingReReadReqs() : [];

        return {
          cars: emitted.cars,
          rejected: emitted.rejected,
          next: closingNext.length > 0 ? closingNext : undefined,
          state: {
            ...state,
            seenRowKeys: [...seenRowKeys],
            seenVins: [...seenVins],
            seenStocks: [...seenStocks],
            pendingTies: remainingTies,
          },
        };
      }

      const pagePrefix = `${config.source}:page:`;
      const pageNum = Number(page.key.slice(pagePrefix.length));

      if (!Number.isSafeInteger(pageNum) || pageNum < 1 || pageNum > config.maxPages) {
        throw new Error(`${label} invalid page key "${page.key}".`);
      }

      if (config.verifySearchForm === true) {
        const fields: [string, string][] = [
          ["k", "1"],
          ["view", "table"],
          ["search", ""],
        ];

        if (nonce !== null) fields.push(["cb", nonce]);
        verifyUrgSearchForm(
          clean,
          { action: "/inventory/ANY/ANY/", fields, strictEntities: config.strictEntities },
          label,
        );
      }

      const rows = parseUrgTable(clean, {
        label: `${label} page ${pageNum}`,
        minRows: 1,
        maxRows: config.pageSize,
        checkBootstrapTableAttrs: config.checkBootstrapTableAttrs,
        requireFirstCellTh: config.requireFirstCellTh,
        strictEntities: config.strictEntities,
      });

      const paging = parseUrgPaginationNavs(clean, {
        label: `${label} page ${pageNum}`,
        origin: config.origin,
        expectedPage: pageNum,
        maxPages: config.maxPages,
        requireTwoNavs: config.requireTwoPaginationNavs,
        requirePreviousLink: config.requirePreviousLink,
        strictEntities: config.strictEntities,
        parsePageFromUrl: (href) => config.parsePageNumberFromUrl(href, nonce),
      });

      if (state.lastPage !== null && state.lastPage !== paging.lastPage) {
        throw new Error(
          `${label} lastPage drifted from ${state.lastPage} to ${paging.lastPage} on page ${pageNum}.`,
        );
      }

      if (pageNum < paging.lastPage && rows.length < config.pageSize) {
        throw new Error(
          `${label} page ${pageNum} of ${paging.lastPage} returned short row count ${rows.length} (< ${config.pageSize}).`,
        );
      }

      const rowFps = rows.map((r) =>
        buildTableRowFingerprint(r, config.parsePhoto(r.imageCellHtml, r.stock)),
      );

      const pageFp = urgFingerprint(JSON.stringify([...rowFps].sort()));

      const openingPage1Anchor =
        pageNum === 1
          ? urgFingerprint(JSON.stringify([paging.lastPage, ...rowFps]))
          : state.openingPage1Anchor;

      if (state.pageFingerprints.includes(pageFp)) {
        throw new Error(`${label} page ${pageNum} repeated an earlier page.`);
      }

      const seenRowKeys = new Set(state.seenRowKeys);
      const seenVins = new Set(state.seenVins);
      const seenStocks = new Set(state.seenStocks);
      const strictUniq = config.strictRowUniqueness === true;
      let rowsToEmit: readonly UrgTableRow[] = rows;
      let nextState: UrgPaginatedTableState;

      if (config.setDateTieRecovery !== undefined) {
        const prevBoundaryDate = state.boundaryDate;
        const prevBoundarySet = new Set(state.boundaryKeys);
        let curDate = state.boundaryDate;
        let curOrdered = state.boundaryOrdered;
        let curRepeats = state.boundaryRepeats;
        let curKeys = [...state.boundaryKeys];
        const ties = [...state.pendingTies];
        const firstDateOnPage = rows[0]?.date ?? null;
        const repeatedHere = new Set<string>();
        const pageUnique: UrgTableRow[] = [];

        for (let i = 0; i < rows.length; i += 1) {
          const r = rows[i];
          const fp = rowFps[i] ?? "";

          if (r === undefined) continue;
          const validDate = parseUrgDate(r.date, "ymd");

          if (curDate === null) {
            if (validDate === null) {
              curOrdered = false;
            } else {
              curDate = validDate;
              curRepeats = 0;
              curKeys = [];
            }
          } else if (curOrdered && validDate !== curDate) {
            if (validDate === null || validDate > curDate) {
              if (curRepeats > 0 || ties.length > 0) {
                throw new Error(
                  `${label} repeated donors at a Set Date tie but is no longer ordered by Set Date.`,
                );
              }

              curOrdered = false;
              curKeys = [];
              curRepeats = 0;
            } else {
              if (curRepeats > 0) {
                ties.push({ date: curDate, repeats: curRepeats, shownKeys: curKeys });
              }

              curDate = validDate;
              curRepeats = 0;
              curKeys = [];
            }
          }

          const vin = yardFloorVin(r);
          const stock = config.parseStock(r.stock);

          const isRepeat =
            seenRowKeys.has(fp) ||
            (strictUniq &&
              ((vin !== null && seenVins.has(vin)) || (stock !== null && seenStocks.has(stock))));

          if (isRepeat) {
            if (
              pageNum < 2 ||
              !curOrdered ||
              prevBoundaryDate === null ||
              validDate !== prevBoundaryDate ||
              r.date !== firstDateOnPage ||
              !prevBoundarySet.has(fp) ||
              repeatedHere.has(fp)
            ) {
              throw new Error(
                `${label} page ${pageNum} repeated a donor VIN, stock, or record outside a valid Set Date tie boundary.`,
              );
            }

            repeatedHere.add(fp);
            curRepeats += 1;
            continue;
          }

          seenRowKeys.add(fp);

          if (strictUniq) {
            if (vin !== null) seenVins.add(vin);

            if (stock !== null) seenStocks.add(stock);
          }

          if (curOrdered) curKeys.push(fp);
          pageUnique.push(r);
        }

        const finalTies =
          paging.nextUrl === null && curOrdered && curDate !== null && curRepeats > 0
            ? [...ties, { date: curDate, repeats: curRepeats, shownKeys: curKeys }]
            : ties;

        if (finalTies.length > config.setDateTieRecovery.maxTieSearches) {
          throw new Error(
            `${label} split ${finalTies.length} Set Date ties (max ${config.setDateTieRecovery.maxTieSearches}).`,
          );
        }

        rowsToEmit = pageUnique;
        nextState = {
          lastPage: paging.lastPage,
          openingPage1Anchor,
          pageFingerprints: [...state.pageFingerprints, pageFp],
          seenRowKeys: [...seenRowKeys],
          seenVins: [...seenVins],
          seenStocks: [...seenStocks],
          boundaryDate: paging.nextUrl === null ? null : curDate,
          boundaryOrdered: curOrdered,
          boundaryRepeats: paging.nextUrl === null ? 0 : curRepeats,
          boundaryKeys: paging.nextUrl === null ? [] : curKeys,
          pendingTies: finalTies,
        };
      } else {
        let novelRows = 0;

        for (let i = 0; i < rows.length; i += 1) {
          const r = rows[i];
          const fp = rowFps[i] ?? "";

          if (r === undefined) continue;

          if (!seenRowKeys.has(fp)) {
            novelRows += 1;
            seenRowKeys.add(fp);
          } else if (strictUniq) {
            throw new Error(`${label} page ${pageNum} repeated an earlier donor record.`);
          }
        }

        if (pageNum >= 2 && novelRows === 0) {
          throw new Error(`${label} page ${pageNum} contained only previously seen rows.`);
        }

        nextState = {
          ...state,
          lastPage: paging.lastPage,
          openingPage1Anchor,
          pageFingerprints: [...state.pageFingerprints, pageFp],
          seenRowKeys: [...seenRowKeys],
        };
      }

      const emitted = emitTableRows(rowsToEmit, body.fetchedAt);
      const next: PageRequest[] = [];

      if (paging.nextUrl !== null) {
        next.push(makePageReq(pageNum + 1));
      } else if (config.setDateTieRecovery !== undefined && nextState.pendingTies.length > 0) {
        for (const tie of nextState.pendingTies) {
          next.push(makeSearchReq(tie.date));
        }
      } else {
        next.push(...makeClosingReReadReqs());
      }

      return {
        cars: emitted.cars,
        rejected: emitted.rejected,
        next: next.length > 0 ? next : undefined,
        state: nextState,
      };
    },
    toVehicle(r, yardDef) {
      const vin = urgValidVin(r.vin, r.year, config.vinValidation);
      const posTrimmed = r.row.trim();
      const stockNumber = config.parseStock(r.stock);
      const yearNum = /^\d{4}$/u.test(r.year.trim()) ? Number(r.year.trim()) : null;
      const make = normalizeCanonicalMake(r.make);
      const model = urgOptionalText(r.model, 200);

      const ctx = {
        stockNumber,
        partialVin: r.vin || null,
        year: yearNum,
        make: make || null,
        model,
      };

      if (quarantineSet.has(posTrimmed)) {
        return VehicleResult.rejected(
          `Quarantined position "${posTrimmed}".`,
          vin ?? undefined,
          ctx,
        );
      }

      if (
        vin === null ||
        yearNum === null ||
        !Number.isSafeInteger(yearNum) ||
        yearNum < 1886 ||
        yearNum > r.maxYear ||
        urgOptionalText(make, 200) === null ||
        !/[A-Z]/iu.test(make) ||
        model === null
      ) {
        return VehicleResult.rejected(
          vin === null ? "Invalid VIN." : "Incomplete required YMM.",
          vin ?? undefined,
          ctx,
        );
      }

      const vehicle: CensusVehicle = {
        source: config.source,
        vin,
        year: yearNum,
        make,
        model,
        sourceMake: config.includeSourceMake === true ? r.make.trim() || null : undefined,
        sourceModel: config.includeSourceModel === true ? model : undefined,
        color: null,
        stockNumber,
        imageUrl: r.imageUrl,
        availableDate: parseUrgDate(r.date, config.dateFormat),
        locationCode: yardDef.code,
        locationName: yardDef.name,
        locationCity: yardDef.city,
        state: yardDef.stateName,
        stateAbbr: yardDef.state,
        lat: yardDef.lat ?? config.yard.lat,
        lng: yardDef.lng ?? config.yard.lng,
        section: null,
        row: config.parseRow(r.row),
        space: null,
        detailsUrl: r.detailsUrl ?? config.detailsUrl(vin),
        partsUrl: null,
        pricesUrl: null,
        engine: null,
        trim: null,
        transmission: null,
      };

      return VehicleResult.accepted(vehicle);
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Multi-Yard Paginated Table Platform (upullitwa)
// ---------------------------------------------------------------------------

export type UrgMultiYardTableState = {
  readonly lastPageByYard: Readonly<Record<string, number>>;
  readonly fingerprintsByYard: Readonly<Record<string, readonly string[]>>;
  readonly warnedUnknownUrgIds: readonly string[];
};

const INITIAL_MULTI_YARD_TABLE_STATE: UrgMultiYardTableState = {
  lastPageByYard: {},
  fingerprintsByYard: {},
  warnedUnknownUrgIds: [],
};

export interface UrgMultiYardTableConfig {
  readonly source: IngestionSource;
  readonly origin: string;
  readonly yards: readonly UrgYardSpec[];
  readonly requiredFacilityUrgIds?: readonly string[] | undefined;
  readonly limitsPreset: UrgLimitsPreset;
  readonly maxRowsPerPage: number;
  readonly maxPagesPerYard: number;
  readonly directoryUrl: string;
  readonly yardPageUrl: (yardCode: string, page: number) => string;
  readonly yardIdPattern: RegExp;
  readonly parsePageFromUrl: (
    rawUrl: string,
    yardCode: string,
  ) => { readonly page: number; readonly canonicalUrl: string } | null;
  readonly parsePhoto: (cellHtml: string, baseUrl: string) => string | null;
  readonly detailsUrl: (yardCode: string, vin: string) => string;
  readonly minYear: number;
}

export function createUrgMultiYardTableSource(
  config: UrgMultiYardTableConfig,
): SourceDefinition<UrgEmittedTableRow, UrgMultiYardTableState> {
  const yards = config.yards.map((spec) => buildUrgYardDefinition(config.source, spec));
  const yardByCode = new Map(yards.map((y) => [y.code, y] as const));

  const verifyLocationSelector = (cleanHtml: string, expectedYardId: string, label: string) => {
    const options = parseUrgSelectByClass(cleanHtml, "upullsimpleLocation", label, true);
    const ids: string[] = [];
    const selected: string[] = [];

    for (const opt of options) {
      if (opt.value === null || opt.value.length === 0) continue;

      if (opt.selected) selected.push(opt.value);

      if (opt.value === "ANY") continue;

      if (!config.yardIdPattern.test(opt.value) || ids.includes(opt.value)) {
        throw new Error(`${label} invalid or duplicate yard ID "${opt.value}".`);
      }

      ids.push(opt.value);
    }

    if (
      ids.length === 0 ||
      ids.length > 32 ||
      (expectedYardId !== "ANY" && (selected.length !== 1 || selected[0] !== expectedYardId))
    ) {
      throw new Error(
        `${label} yard selector did not confirm "${expectedYardId}"; filter may have been ignored.`,
      );
    }

    for (const known of yards) {
      if (!ids.includes(known.code)) {
        throw new Error(`${label} yard selector lost known yard "${known.code}".`);
      }
    }

    const sorted = ids.sort();
    const unknownIds = sorted.filter((id) => !yardByCode.has(id));

    return { ids: sorted, unknownIds };
  };

  return {
    source: config.source,
    yards: { kind: "static", yards },
    site: buildUrgSiteConfig(config.origin, config.limitsPreset),
    start: () => ({
      pages: [
        buildUrgPageRequest({
          key: `${config.source}:directory`,
          kind: "directory",
          url: config.directoryUrl,
        }),
      ],
      initialState: INITIAL_MULTI_YARD_TABLE_STATE,
    }),
    read(page, body, { state }) {
      const raw = PageBody.readText(body);
      const clean = assertCompleteUrgHtml(raw, `${config.source}:${page.key}`);

      let extraScopeIds: readonly string[] = [];

      if (config.requiredFacilityUrgIds !== undefined) {
        extraScopeIds = verifyUrgFacilityScopeRequiredIds(
          raw,
          config.requiredFacilityUrgIds,
          config.yardIdPattern,
          `${config.source}:${page.key}`,
        );
      }

      if (page.kind === "directory") {
        const { ids: discoveredIds, unknownIds } = verifyLocationSelector(
          clean,
          "ANY",
          `${config.source} directory`,
        );

        parseUrgTable(clean, {
          label: `${config.source} directory`,
          minRows: 1,
          maxRows: config.maxRowsPerPage,
          strictEntities: true,
        });

        parseUrgPaginationNavs(clean, {
          label: `${config.source} directory`,
          origin: config.origin,
          expectedPage: 1,
          maxPages: config.maxPagesPerYard - 1,
          allowEllipsis: true,
          strictEntities: true,
          parsePageFromUrl: (href) => config.parsePageFromUrl(href, "ANY"),
        });

        const selectorWarnings = unknownIds.map(
          (id) =>
            `${config.source}: selector listed unknown yard "${id}" without verified metadata/coordinates; skipping unknown yard while known yards continue.`,
        );

        const scopeWarnings = extraScopeIds
          .filter((id) => !unknownIds.includes(id))
          .map(
            (id) =>
              `${config.source}: iisupullurgid listed unknown yard "${id}" without verified metadata/coordinates; skipping unknown yard while known yards continue.`,
          );

        const warnings = [...selectorWarnings, ...scopeWarnings];

        const warnedUnknownUrgIds = [
          ...new Set([...state.warnedUnknownUrgIds, ...unknownIds, ...extraScopeIds]),
        ].sort();

        const next = discoveredIds
          .filter((id) => yardByCode.has(id))
          .map((id) =>
            buildUrgPageRequest({
              key: `${config.source}:yard:${id}:page:1`,
              kind: "listing",
              url: config.yardPageUrl(id, 1),
              yardCode: id,
            }),
          );

        return {
          next,
          warnings: warnings.length > 0 ? warnings : undefined,
          state: { ...state, warnedUnknownUrgIds },
        };
      }

      const match = /^[^:]+:yard:([^:]+):page:(\d+)$/u.exec(page.key);
      const yardCode = match?.[1] ?? "";
      const pageNum = Number(match?.[2] ?? "0");

      if (!yardByCode.has(yardCode) || !Number.isSafeInteger(pageNum) || pageNum < 1) {
        throw new Error(`${config.source} invalid yard page key "${page.key}".`);
      }

      const label = `${config.source} yard ${yardCode} page ${pageNum}`;
      verifyLocationSelector(clean, yardCode, label);

      const rows = parseUrgTable(clean, {
        label,
        minRows: 1,
        maxRows: config.maxRowsPerPage,
        strictEntities: true,
      });

      const paging = parseUrgPaginationNavs(clean, {
        label,
        origin: config.origin,
        expectedPage: pageNum,
        maxPages: config.maxPagesPerYard - 1,
        allowEllipsis: true,
        strictEntities: true,
        parsePageFromUrl: (href) => config.parsePageFromUrl(href, yardCode),
      });

      const prevLastPage = state.lastPageByYard[yardCode];

      if (prevLastPage !== undefined && prevLastPage !== paging.lastPage) {
        throw new Error(`${label} lastPage drifted from ${prevLastPage} to ${paging.lastPage}.`);
      }

      const fp = urgFingerprint(JSON.stringify(rows.map((r) => [r.vin, r.stock]).sort()));
      const prevFps = state.fingerprintsByYard[yardCode] ?? [];

      if (prevFps.includes(fp)) {
        throw new Error(`${label} repeated an earlier page fingerprint.`);
      }

      const maxYear = new Date(body.fetchedAt).getUTCFullYear() + 1;

      const cars: RawRowObservation<UrgEmittedTableRow>[] = rows.map((r, idx) => ({
        yardCode,
        identityKey: inventoryVin(r.vin, r.year) ?? `${yardCode}-${pageNum}-${idx}`,
        row: {
          yardCode,
          year: r.year,
          make: r.make,
          model: r.model,
          row: r.row,
          date: r.date,
          vin: r.vin,
          stock: r.stock,
          freshSet: false,
          imageUrl: config.parsePhoto(r.imageCellHtml, config.yardPageUrl(yardCode, 1)),
          maxYear,
          detailsUrl: null,
        },
      }));

      const newExtraScopeIds = extraScopeIds.filter(
        (id) => !state.warnedUnknownUrgIds.includes(id),
      );

      const extraScopeWarnings = newExtraScopeIds.map(
        (id) =>
          `${config.source}: iisupullurgid listed unknown yard "${id}" without verified metadata/coordinates; skipping unknown yard while known yards continue.`,
      );

      const nextState: UrgMultiYardTableState = {
        lastPageByYard: { ...state.lastPageByYard, [yardCode]: paging.lastPage },
        fingerprintsByYard: { ...state.fingerprintsByYard, [yardCode]: [...prevFps, fp] },
        warnedUnknownUrgIds:
          newExtraScopeIds.length > 0
            ? [...new Set([...state.warnedUnknownUrgIds, ...newExtraScopeIds])].sort()
            : state.warnedUnknownUrgIds,
      };

      const next: PageRequest[] =
        paging.nextUrl !== null
          ? [
              buildUrgPageRequest({
                key: `${config.source}:yard:${yardCode}:page:${pageNum + 1}`,
                kind: "listing",
                url: paging.nextUrl,
                yardCode,
              }),
            ]
          : [];

      return {
        cars,
        next: next.length > 0 ? next : undefined,
        warnings: extraScopeWarnings.length > 0 ? extraScopeWarnings : undefined,
        state: nextState,
      };
    },
    toVehicle(r, yardDef) {
      const vin = inventoryVin(r.vin, r.year);
      const yearNum = /^\d{4}$/u.test(r.year) ? Number(r.year) : null;
      const makeRaw = r.make.trim();
      const model = r.model.trim();

      if (
        vin === null ||
        yearNum === null ||
        yearNum < config.minYear ||
        yearNum > r.maxYear ||
        makeRaw.length === 0 ||
        model.length === 0
      ) {
        return VehicleResult.rejected("Incomplete or invalid vehicle metadata.", vin ?? undefined, {
          stockNumber: r.stock || null,
          partialVin: r.vin || null,
          year: yearNum,
          make: makeRaw || null,
          model: model || null,
        });
      }

      const fallbackYard = config.yards.find((y) => y.code === yardDef.code);

      return VehicleResult.accepted({
        source: config.source,
        vin,
        year: yearNum,
        make: normalizeCanonicalMake(makeRaw),
        model,
        color: null,
        stockNumber: r.stock || null,
        imageUrl: r.imageUrl,
        availableDate: parseUrgDate(r.date, "iso"),
        locationCode: yardDef.code,
        locationName: yardDef.name,
        locationCity: yardDef.city,
        state: yardDef.stateName,
        stateAbbr: yardDef.state,
        lat: yardDef.lat ?? fallbackYard?.lat ?? 0,
        lng: yardDef.lng ?? fallbackYard?.lng ?? 0,
        section: null,
        row: r.row || null,
        space: null,
        detailsUrl: config.detailsUrl(yardDef.code, vin),
        partsUrl: null,
        pricesUrl: null,
        engine: null,
        trim: null,
        transmission: null,
      });
    },
  };
}
