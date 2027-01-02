import {
  PageBody,
  VehicleResult,
  inventoryVin,
  normalizeCanonicalMake,
  type IngestionSource,
  type RawRowObservation,
  type SourceDefinition,
  pageContacts,
  type ContactField,
} from "../engine/public.ts";
import {
  URG_NO_RESULTS_NOTICE,
  assertCompleteUrgHtml,
  buildUrgPageRequest,
  buildUrgSiteConfig,
  buildUrgYardDefinition,
  parseUrgDate,
  parseUrgSelectByClass,
  parseUrgTable,
  readUrgHtmlAttribute,
  readUrgText,
  urgFingerprint,
  verifyUrgInventoryStatement,
  verifyUrgSearchForm,
  type UrgEmittedTableRow,
  type UrgLimitsPreset,
  type UrgTableRow,
  type UrgYardSpec,
} from "./urg-self-service-html.ts";

const URG_MAX_MAKES = 100;

export type UrgMultiYardMakeState = {
  readonly openingRowsByYard: Readonly<Record<string, number>>;
  readonly witnessByYardMake: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;
};

const INITIAL_MULTI_YARD_MAKE_STATE: UrgMultiYardMakeState = {
  openingRowsByYard: {},
  witnessByYardMake: {},
};

export interface UrgMultiYardMakeYardSpec extends UrgYardSpec {
  readonly selectorLabel: string;
}

export interface UrgMultiYardMakeConfig {
  readonly source: IngestionSource;
  readonly origin: string;
  readonly yards: readonly UrgMultiYardMakeYardSpec[];
  readonly limitsPreset: UrgLimitsPreset;
  readonly hardRowCap: number;
  readonly makeControlPattern: RegExp;
  readonly encodeMakePath: (make: string) => string;
  readonly yardBroadUrl: (yardCode: string) => string;
  readonly yardMakeUrl: (yardCode: string, make: string) => string;
  readonly ownerGuard: {
    readonly url: string;
    readonly verify: (rawHtml: string, cleanHtml: string) => boolean;
    readonly failureDetail: string;
    readonly contactFields?: readonly ContactField[] | undefined;
  };
  readonly parsePhoto: (cellHtml: string) => string | null;
  readonly parseStock: (raw: string) => string | null;
  readonly parseRow: (raw: string) => string | null;
  readonly isMissingDescription: (raw: string) => boolean;
}

function witnessRowKey(row: UrgTableRow): string {
  return urgFingerprint(
    JSON.stringify([row.year, row.make, row.model, row.vin.trim().toUpperCase(), row.stock.trim()]),
  );
}

export function createUrgMultiYardMakeSource(
  config: UrgMultiYardMakeConfig,
): SourceDefinition<UrgEmittedTableRow, UrgMultiYardMakeState> {
  const yards = config.yards.map((spec) => buildUrgYardDefinition(config.source, spec));
  const specByCode = new Map(config.yards.map((s) => [s.code, s] as const));

  const verifyScope = (
    cleanHtml: string,
    yardCode: string,
    make: string | undefined,
    empty: boolean,
  ): void => {
    const spec = specByCode.get(yardCode);

    if (spec === undefined) {
      throw new Error(`${config.source} unknown yard "${yardCode}".`);
    }

    const label = `${config.source} yard ${yardCode}`;
    const options = parseUrgSelectByClass(cleanHtml, "upullsimpleLocation", label, true);
    const selected = options.filter((o) => o.selected);

    if (
      selected.length !== 1 ||
      selected[0]?.value !== yardCode ||
      selected[0]?.label !== spec.selectorLabel
    ) {
      throw new Error(`${label} ignored or changed selected physical yard.`);
    }

    if (empty) return;

    const expectedAction =
      make !== undefined
        ? new URL(config.yardMakeUrl(yardCode, make)).pathname
        : "/inventory/ANY/ANY/";

    verifyUrgSearchForm(
      cleanHtml,
      {
        action: expectedAction,
        fields: [
          ["k", "1"],
          ["id", yardCode],
          ["view", "table"],
          ["search", ""],
        ],
        strictEntities: true,
      },
      label,
    );
  };

  const verifyClientSideTableContract = (rawHtml: string, cleanHtml: string, label: string) => {
    for (const [tag] of cleanHtml.matchAll(/<a\b[^>]*>/giu)) {
      const href = readUrgHtmlAttribute(tag, "href");

      const url =
        href === null ? null : URL.parse(readUrgText(href, { strict: true }), config.origin);

      if (
        url?.origin === config.origin &&
        url.pathname.startsWith("/inventory/") &&
        ["page", "paged", "offset", "cursor", "limit"].some((k) => url.searchParams.has(k))
      ) {
        throw new Error(`${label} introduced an unverified pagination continuation.`);
      }
    }

    const scripts = [
      ...rawHtml
        .replace(/<!--[\s\S]*?-->/gu, "")
        .matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/giu),
    ];

    if (
      scripts.some((m) =>
        /IISUpullTable|bootstrapTable|sidePagination|serverSide/iu.test(m[1] ?? ""),
      ) ||
      !/bootstrap-table@[\w.-]+\/dist\/bootstrap-table\.min\.js/u.test(rawHtml)
    ) {
      throw new Error(`${label} inline bootstrap-table contract changed.`);
    }
  };

  return {
    source: config.source,
    yards: { kind: "static", yards },
    site: buildUrgSiteConfig(config.origin, config.limitsPreset, {
      enforceTenPercentNotReadCap: true,
    }),
    start: () => ({
      pages: [
        buildUrgPageRequest({
          key: `${config.source}:owner`,
          kind: "owner-guard",
          url: config.ownerGuard.url,
        }),
      ],
      initialState: INITIAL_MULTI_YARD_MAKE_STATE,
    }),
    read(page, body, { state }) {
      const raw = PageBody.readText(body);
      const clean = assertCompleteUrgHtml(raw, `${config.source}:${page.key}`);

      if (page.kind === "owner-guard") {
        if (!config.ownerGuard.verify(raw, clean)) {
          return {
            yardGuardFailure: {
              yardCode: "",
              reason: "owner-or-config-changed",
              detail: config.ownerGuard.failureDetail,
            },
          };
        }

        return {
          contacts: config.yards.flatMap((y) =>
            pageContacts(y.code, raw, config.ownerGuard.contactFields),
          ),
          next: config.yards.map((y) =>
            buildUrgPageRequest({
              key: `${config.source}:yard:${y.code}:directory`,
              kind: "directory",
              url: config.yardBroadUrl(y.code),
              yardCode: y.code,
            }),
          ),
          state,
        };
      }

      if (page.kind === "directory") {
        const yardCode = page.yardCode ?? "";
        const label = `${config.source} yard ${yardCode} directory`;

        verifyUrgInventoryStatement(clean, label);
        verifyScope(clean, yardCode, undefined, false);
        verifyClientSideTableContract(raw, clean, label);

        const witnessRows = parseUrgTable(clean, {
          label,
          minRows: 1,
          maxRows: 10_000,
          checkBootstrapTableAttrs: true,
          requireFirstCellTh: true,
          strictEntities: true,
          tolerateOptionalEntityErrors: true,
        });

        const makeOptions = parseUrgSelectByClass(clean, "upullsimpleMake", label, true);

        const values = makeOptions.map((o) => o.value).filter((v): v is string => v !== null);

        if (!values.includes("ANY")) {
          throw new Error(`${label} make directory lost its unfiltered ANY choice.`);
        }

        const makes = [...new Set(values.filter((v) => v !== "ANY"))];

        if (
          makes.length === 0 ||
          makes.length > URG_MAX_MAKES ||
          makes.some((mk) => !config.makeControlPattern.test(mk))
        ) {
          throw new Error(`${label} make directory contains unsupported controls.`);
        }

        const makeSet = new Set(makes);
        const byMake = new Map<string, Set<string>>();

        for (const row of witnessRows) {
          if (!makeSet.has(row.make)) {
            throw new Error(
              `${label} opening witness listed make "${row.make}" missing from make selector.`,
            );
          }

          const keys = byMake.get(row.make) ?? new Set<string>();
          keys.add(witnessRowKey(row));
          byMake.set(row.make, keys);
        }

        const witnessRecord: Record<string, readonly string[]> = {};

        for (const [mk, keys] of byMake) {
          witnessRecord[mk] = [...keys];
        }

        return {
          next: makes.map((make) =>
            buildUrgPageRequest({
              key: `${config.source}:yard:${yardCode}:make:${make}`,
              kind: "listing",
              url: config.yardMakeUrl(yardCode, make),
              yardCode,
              slice: { key: `make:${make}`, make },
            }),
          ),
          nextPlacement: "front",
          state: {
            openingRowsByYard: { ...state.openingRowsByYard, [yardCode]: witnessRows.length },
            witnessByYardMake: { ...state.witnessByYardMake, [yardCode]: witnessRecord },
          },
        };
      }

      const yardCode = page.yardCode ?? "";
      const make = page.slice?.make;

      if (!specByCode.has(yardCode) || make === undefined) {
        throw new Error(`${config.source} invalid make slice page "${page.key}".`);
      }

      const label = `${config.source} yard ${yardCode} make ${make}`;
      const expectedWitness = state.witnessByYardMake[yardCode]?.[make] ?? [];

      const clearMakeWitness = (): UrgMultiYardMakeState => {
        const yardWitness = state.witnessByYardMake[yardCode];

        if (yardWitness === undefined || !(make in yardWitness)) return state;
        const { [make]: _done, ...restMakes } = yardWitness;

        return {
          ...state,
          witnessByYardMake: { ...state.witnessByYardMake, [yardCode]: restMakes },
        };
      };

      if (clean.includes(URG_NO_RESULTS_NOTICE)) {
        verifyScope(clean, yardCode, make, true);

        const scripts = [...raw.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/giu)]
          .map((m) => m[1] ?? "")
          .join("\n");

        const setMakes = [...scripts.matchAll(/\bvar\s+setMake\s*=\s*"([^"]+)"/gu)].map(
          (m) => m[1],
        );

        const setModels = [...scripts.matchAll(/\bvar\s+setModel\s*=\s*"([^"]+)"/gu)].map(
          (m) => m[1],
        );

        const urgIds = [...scripts.matchAll(/\bvar\s+urgID\s*=\s*"([^"]+)"/gu)].map((m) => m[1]);

        if (
          setMakes.length !== 1 ||
          setMakes[0] !== config.encodeMakePath(make) ||
          setModels.length !== 1 ||
          setModels[0] !== "ANY" ||
          urgIds.length === 0 ||
          urgIds.some((id) => id !== yardCode) ||
          /IISUpullTable/u.test(clean)
        ) {
          throw new Error(`${label} empty response does not prove its selected make and yard.`);
        }

        if (expectedWitness.length > 0) {
          throw new Error(
            `${label} returned No Results Found but opening broad view listed ${expectedWitness.length} vehicle(s) for ${make}.`,
          );
        }

        return { empty: { kind: "confirmed-empty" }, state: clearMakeWitness() };
      }

      verifyUrgInventoryStatement(clean, label);
      verifyScope(clean, yardCode, make, false);
      verifyClientSideTableContract(raw, clean, label);

      const openingRows = state.openingRowsByYard[yardCode];

      if (openingRows === undefined || openingRows < 1) {
        throw new Error(`${label} missing opening row bound for yard ${yardCode}.`);
      }

      const rows = parseUrgTable(clean, {
        label,
        minRows: 0,
        maxRows: Math.min(config.hardRowCap, openingRows) - 1,
        checkBootstrapTableAttrs: true,
        requireFirstCellTh: true,
        strictEntities: true,
        tolerateOptionalEntityErrors: true,
      });

      if (rows.length === 0) {
        if (expectedWitness.length > 0) {
          throw new Error(
            `${label} returned empty table but opening broad view listed ${expectedWitness.length} vehicle(s) for ${make}.`,
          );
        }

        return { empty: { kind: "confirmed-empty" }, state: clearMakeWitness() };
      }

      if (rows.some((r) => r.make !== make)) {
        throw new Error(`${label} returned rows for a different make.`);
      }

      if (expectedWitness.length > 0) {
        const present = new Set(rows.map(witnessRowKey));
        const missingCount = expectedWitness.filter((k) => !present.has(k)).length;

        if (missingCount > 0) {
          throw new Error(
            `${label} missed ${missingCount}/${expectedWitness.length} vehicle(s) already observed on the opening broad page.`,
          );
        }
      }

      const cars: RawRowObservation<UrgEmittedTableRow>[] = rows.map((r, idx) => ({
        yardCode,
        identityKey: inventoryVin(r.vin, r.year) ?? `${yardCode}-${make}-${idx}`,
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
          imageUrl: config.parsePhoto(r.imageCellHtml),
          maxYear: 2100,
          detailsUrl: config.yardBroadUrl(yardCode),
        },
      }));

      return { cars, state: clearMakeWitness() };
    },
    toVehicle(r, yardDef) {
      const vin = inventoryVin(r.vin, r.year);
      const yearNum = /^\d{4}$/u.test(r.year) ? Number(r.year) : null;
      const make = normalizeCanonicalMake(r.make);
      const model = r.model.trim();
      const stockNumber = config.parseStock(r.stock);

      if (
        vin === null ||
        yearNum === null ||
        yearNum < 1886 ||
        yearNum > 2100 ||
        !/[A-Z]/iu.test(make) ||
        config.isMissingDescription(make) ||
        config.isMissingDescription(model)
      ) {
        return VehicleResult.rejected(
          "Incomplete required Midway donor fields.",
          vin ?? undefined,
          {
            stockNumber,
            partialVin: r.vin || null,
            year: yearNum,
            make: make || null,
            model: model || null,
          },
        );
      }

      const fallbackYard = specByCode.get(yardDef.code);

      return VehicleResult.accepted({
        source: config.source,
        vin,
        year: yearNum,
        make,
        model,
        color: null,
        stockNumber,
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
        row: config.parseRow(r.row),
        space: null,
        detailsUrl: r.detailsUrl ?? config.yardBroadUrl(yardDef.code),
        partsUrl: null,
        pricesUrl: null,
        engine: null,
        trim: null,
        transmission: null,
      });
    },
  };
}
