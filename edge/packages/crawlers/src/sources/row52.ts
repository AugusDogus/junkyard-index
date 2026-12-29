import * as Engine from "../engine/public.ts";

const ROW52_API_BASE = "https://api.row52.com";
const ROW52_WEB = "https://row52.com";
const ROW52_CDN = "https://cdn.row52.com";
const ROW52_LOCATION_SEARCH = "/odata/Locations/Row52.Search(postalCode='null', distance=0)";
const ROW52_VEHICLES = "/odata/Vehicles";

const LOCATION_PAGE_SIZE = 100;
const VEHICLE_PAGE_SIZE = 1_000;

// Measured against live Row52 OData on 2026-03-27:
// 19 locationId OR clauses succeed, 20 fails with node-count-limit=100.
const LOCATION_FILTER_CHUNK_SIZE = 19;

// Tight per-group live-drift allowance when active cars depart mid-scan.
// Any shortfall larger than this fails closed so short pages cannot end a group early.
const GROUP_LIVE_DRIFT_TOLERANCE = 3;

/** Static Row52 location exclusions seeded in migration 0006
 * (83: Former PICK-n-PULL Tallahassee yard acquired by GO Pull-It). */
const DEFAULT_EXCLUDED_LOCATION_IDS: ReadonlySet<number> = new Set([83]);

const SHARED_WEBSITE_HOSTS = new Set([
  "pullapart.com",
  "upullandpay.com",
  "pyp.com",
  "gopullit.com",
  "upullitne.com",
  "picknpull.com",
  "lkqpickyourpart.com",
]);

const Row52MakeSchema = Engine.Schema.Struct({
  id: Engine.Schema.Number,
  name: Engine.Schema.String,
});

const Row52ModelSchema = Engine.Schema.Struct({
  id: Engine.Schema.Number,
  name: Engine.Schema.String,
  makeId: Engine.Schema.Number,
  make: Engine.Schema.optionalKey(Engine.Schema.NullOr(Row52MakeSchema)),
});

const Row52SearchLocationSchema = Engine.Schema.Struct({
  locationId: Engine.Schema.Number,
  name: Engine.Schema.String,
  code: Engine.Schema.String,
  address1: Engine.Schema.String,
  address2: Engine.Schema.NullOr(Engine.Schema.String),
  state: Engine.Schema.String,
  stateAbbreviation: Engine.Schema.NullOr(Engine.Schema.String),
  hours: Engine.Schema.String,
  phone: Engine.Schema.NullOr(Engine.Schema.String),
  city: Engine.Schema.String,
  zipCode: Engine.Schema.String,
  latitude: Engine.Schema.Number,
  longitude: Engine.Schema.Number,
  webUrl: Engine.Schema.NullOr(Engine.Schema.String),
  logoUrl: Engine.Schema.NullOr(Engine.Schema.String),
  partsPricingUrl: Engine.Schema.NullOr(Engine.Schema.String),
  isParticipating: Engine.Schema.Boolean,
  isPublishable: Engine.Schema.Boolean,
});

const Row52ImageSchema = Engine.Schema.Struct({
  id: Engine.Schema.Number,
  fileName: Engine.Schema.String,
  resourceUrl: Engine.Schema.String,
  vehicleId: Engine.Schema.Number,
  size1: Engine.Schema.String,
  size2: Engine.Schema.String,
  size3: Engine.Schema.String,
  size4: Engine.Schema.String,
  original: Engine.Schema.String,
  extension: Engine.Schema.String,
  caption: Engine.Schema.NullOr(Engine.Schema.String),
  sortOrder: Engine.Schema.Number,
  isActive: Engine.Schema.Boolean,
  isVisible: Engine.Schema.Boolean,
});

const Row52VehicleSchema = Engine.Schema.Struct({
  id: Engine.Schema.Number,
  // Row52 lists some active placeholder vehicles with no VIN or model; toVehicle rejects them.
  vin: Engine.Schema.NullOr(Engine.Schema.String),
  modelId: Engine.Schema.NullOr(Engine.Schema.Number),
  year: Engine.Schema.Number,
  locationId: Engine.Schema.Number,
  row: Engine.Schema.String,
  slot: Engine.Schema.NullOr(Engine.Schema.String),
  barCodeNumber: Engine.Schema.String,
  dateAdded: Engine.Schema.String,
  creationDate: Engine.Schema.String,
  lastModificationDate: Engine.Schema.String,
  isActive: Engine.Schema.Boolean,
  isVisible: Engine.Schema.Boolean,
  defaultImage: Engine.Schema.Number,
  color: Engine.Schema.NullOr(Engine.Schema.String),
  engine: Engine.Schema.NullOr(Engine.Schema.String),
  trim: Engine.Schema.NullOr(Engine.Schema.String),
  transmission: Engine.Schema.NullOr(Engine.Schema.String),
  model: Engine.Schema.optionalKey(Engine.Schema.NullOr(Row52ModelSchema)),
  images: Engine.Schema.optionalKey(Engine.Schema.Array(Row52ImageSchema)),
});

function row52ODataResponseSchema<S extends Engine.Schema.Top>(itemSchema: S) {
  return Engine.Schema.Struct({
    "@odata.context": Engine.Schema.String,
    "@odata.count": Engine.Schema.optionalKey(Engine.Schema.Number),
    value: Engine.Schema.Array(itemSchema),
  });
}

const decodeLocationsResponse = Engine.Schema.decodeUnknownSync(
  Engine.Schema.fromJsonString(row52ODataResponseSchema(Row52SearchLocationSchema)),
);

const decodeVehiclesResponse = Engine.Schema.decodeUnknownSync(
  Engine.Schema.fromJsonString(row52ODataResponseSchema(Row52VehicleSchema)),
);

type Row52Image = typeof Row52ImageSchema.Type;

interface NormalizedRegion {
  readonly stateName: string;
  readonly stateAbbr: string;
}

interface VehiclePageKey {
  readonly groupIndex: number;
  readonly skip: number;
}

type Row52StoredLocation = {
  readonly id: number;
  readonly name: string;
  readonly address1: string;
  readonly address2: string | null;
  readonly city: string;
  readonly zipCode: string;
  readonly phone: string | null;
  readonly latitude: number;
  readonly longitude: number;
  readonly webUrl: string | null;
  readonly partsPricingUrl: string;
  readonly stateName: string;
  readonly stateAbbr: string;
};

type Row52GroupState = {
  readonly index: number;
  readonly locationIds: readonly number[];
  readonly totalCount: number | null;
  readonly rowsRead: number;
  readonly completed: boolean;
};

type Row52State = {
  readonly directoryTotalCount: number | null;
  readonly directoryRowsRead: number;
  readonly locations: Readonly<Record<string, Row52StoredLocation>>;
  readonly groups: readonly Row52GroupState[];
};

export interface Row52VehicleRow {
  readonly id: number;
  readonly vin: string | null;
  readonly year: number;
  readonly rawMake: string;
  readonly model: string;
  readonly color: string | null;
  readonly barCodeNumber: string;
  readonly imageUrl: string | null;
  readonly dateAdded: string;
  readonly row: string;
  readonly slot: string | null;
  readonly engine: string | null;
  readonly trim: string | null;
  readonly transmission: string | null;
  readonly partsPricingUrl: string;
  readonly locationLat: number;
  readonly locationLng: number;
}

const INITIAL_STATE: Row52State = {
  directoryTotalCount: null,
  directoryRowsRead: 0,
  locations: {},
  groups: [],
};

function resolveRow52Vin(rawVin: string, year: number): string | null {
  const direct = Engine.inventoryVin(rawVin, String(year));

  if (direct !== null) return direct;

  const trimmed = rawVin.trim().toUpperCase();

  if (trimmed.length !== 17 || !/[IOQ]/u.test(trimmed)) return null;

  const repaired = trimmed.replaceAll("O", "0").replaceAll("Q", "0").replaceAll("I", "1");

  return Engine.inventoryVinWithCheckDigit(repaired, String(year));
}

function normalizeRow52Region(rawState: string, rawStateAbbr: string | null): NormalizedRegion {
  const stateInput = rawState.trim();
  const abbrInput = (rawStateAbbr ?? rawState).trim();

  if (stateInput.length === 0 && abbrInput.length === 0) {
    return { stateName: "Unknown", stateAbbr: "" };
  }

  const byAbbr = Engine.Region.fromAbbr(abbrInput) ?? Engine.Region.fromAbbr(stateInput);

  if (byAbbr !== null) return { stateName: byAbbr.name, stateAbbr: byAbbr.abbr };

  const slug = stateInput
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");

  const bySlug = slug.length > 0 ? Engine.Region.fromSlug(slug) : null;

  if (bySlug !== null) return { stateName: bySlug.name, stateAbbr: bySlug.abbr };

  return { stateName: stateInput || abbrInput, stateAbbr: "" };
}

function normalizeRow52Website(raw: string | null): string | null {
  const url = raw ? URL.parse(raw) : null;

  if (
    !url ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password
  ) {
    return null;
  }

  const host = url.hostname.replace(/^www\./u, "");

  if (
    host === "row52.com" ||
    host.endsWith(".row52.com") ||
    host === "autorecycler.io" ||
    host.endsWith(".autorecycler.io")
  ) {
    return null;
  }

  if (
    SHARED_WEBSITE_HOSTS.has(host) &&
    (url.pathname === "/" ||
      /^\/(locations|inventory|yard-inventory|search-inventory)\/?$/u.test(url.pathname))
  ) {
    return null;
  }

  url.hash = "";

  return url.href;
}

function normalizeCoordinates(lat: number, lng: number) {
  const valid =
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180 &&
    (lat !== 0 || lng !== 0);

  return valid ? { lat, lng } : { lat: null, lng: null };
}

function buildDiscoveredYards(
  locations: readonly Row52StoredLocation[],
): readonly Engine.YardDefinition[] {
  const draft = locations.map((loc) => {
    const code = String(loc.id);
    const address = [loc.address1, loc.address2].filter(Boolean).join(", ");
    const coords = normalizeCoordinates(loc.latitude, loc.longitude);

    return {
      code,
      name: loc.name,
      operator: null,
      address: address.length > 0 ? address : null,
      city: loc.city,
      state: loc.stateAbbr,
      stateName: loc.stateName,
      postalCode: loc.zipCode.length > 0 ? loc.zipCode : null,
      lat: coords.lat,
      lng: coords.lng,
      websiteUrl: normalizeRow52Website(loc.webUrl),
      phone: loc.phone,
      email: null,
      service: Engine.YardService.resolve("row52", code),
      initialMinimumCount: 0,
    } satisfies Engine.YardDefinition;
  });

  const websiteCounts = new Map<string, number>();

  for (const yard of draft) {
    if (yard.websiteUrl !== null) {
      websiteCounts.set(yard.websiteUrl, (websiteCounts.get(yard.websiteUrl) ?? 0) + 1);
    }
  }

  return draft.map((yard) => ({
    ...yard,
    websiteUrl:
      yard.websiteUrl !== null && websiteCounts.get(yard.websiteUrl) === 1 ? yard.websiteUrl : null,
  }));
}

function buildLocationUrl(skip: number): string {
  const count = skip === 0 ? "&$count=true" : "";

  return `${ROW52_API_BASE}${ROW52_LOCATION_SEARCH}?$filter=isPublishable eq true&$orderby=name asc${count}&$top=${LOCATION_PAGE_SIZE}&$skip=${skip}`;
}

function locationPageRequest(skip: number): Engine.PageRequest {
  return {
    key: `row52:locations:skip:${skip}`,
    kind: "directory",
    url: buildLocationUrl(skip),
    expectedMime: "application/json",
  };
}

function buildLocationIdFilter(locationIds: readonly number[]): string {
  if (locationIds.length === 0) {
    throw new Error("Row52 vehicle query requires at least one locationId.");
  }

  return `isActive eq true and (${locationIds.map((id) => `locationId eq ${id}`).join(" or ")})`;
}

function buildVehicleUrl(skip: number, locationIds: readonly number[]): string {
  const params = new URLSearchParams({
    $filter: buildLocationIdFilter(locationIds),
    $expand: "model($expand=make),location($expand=state),images",
    $orderby: "dateAdded desc",
    $top: String(VEHICLE_PAGE_SIZE),
    $skip: String(skip),
    $count: "true",
  });

  return `${ROW52_API_BASE}${ROW52_VEHICLES}?${params.toString()}`;
}

function vehiclePageRequest(
  groupIndex: number,
  skip: number,
  locationIds: readonly number[],
  totalYards: number,
): Engine.PageRequest {
  const base: Engine.PageRequest = {
    key: `row52:group:${groupIndex}:skip:${skip}`,
    kind: "listing",
    url: buildVehicleUrl(skip, locationIds),
    expectedMime: "application/json",
  };

  // Scope page.yardCode only when the entire Row52 roster has 1 yard;
  // in multi-yard runs a 1-yard trailing group (20, 39, 58 yards) must still
  // update sourceClaimedTotal and source-wide empty confirmation.
  const onlyYardId = totalYards === 1 && locationIds.length === 1 ? locationIds[0] : undefined;

  return onlyYardId !== undefined ? { ...base, yardCode: String(onlyYardId) } : base;
}

function parseDirectorySkip(key: string): number {
  const match = /^row52:locations:skip:(\d+)$/u.exec(key);

  if (match === null) throw new Error(`Unexpected Row52 directory page key "${key}".`);

  return Number(match[1]);
}

function parseVehiclePageKey(key: string): VehiclePageKey {
  const match = /^row52:group:(\d+):skip:(\d+)$/u.exec(key);

  if (match === null) throw new Error(`Unexpected Row52 vehicle page key "${key}".`);

  return { groupIndex: Number(match[1]), skip: Number(match[2]) };
}

function buildImageUrl(img: Row52Image): string | null {
  if (!img.isActive || !img.isVisible) return null;

  if (!img.size1) return null;

  const baseUrl = img.resourceUrl || `${ROW52_CDN}/images/`;
  const ext = img.extension || ".JPG";

  return `${baseUrl}${img.size1}${ext}`;
}

function firstValidImageUrl(images: readonly Row52Image[] | undefined): string | null {
  if (images === undefined) return null;

  for (const img of images) {
    const url = buildImageUrl(img);

    if (url !== null) return url;
  }

  return null;
}

function chunkLocationIds(ids: readonly number[]): readonly (readonly number[])[] {
  const chunks: (readonly number[])[] = [];

  for (let i = 0; i < ids.length; i += LOCATION_FILTER_CHUNK_SIZE) {
    chunks.push(ids.slice(i, i + LOCATION_FILTER_CHUNK_SIZE));
  }

  return chunks;
}

function isGroupCountSatisfied(group: Row52GroupState): boolean {
  if (group.totalCount === null) return false;

  if (group.totalCount === 0) return group.rowsRead === 0;

  return group.rowsRead > 0 && group.totalCount - group.rowsRead <= GROUP_LIVE_DRIFT_TOLERANCE;
}

export function createRow52Source(options?: {
  readonly excludedLocationIds?: ReadonlySet<number> | undefined;
}): Engine.SourceDefinition<Row52VehicleRow, Row52State> {
  const excludedLocationIds = options?.excludedLocationIds ?? DEFAULT_EXCLUDED_LOCATION_IDS;

  return {
    source: "row52",
    yards: { kind: "discovered" },
    site: {
      baseUrl: ROW52_API_BASE,
      platform: "row52-odata",
      transport: "http",
      limits: {
        spacingMs: {
          value: 200,
          reason: "Row52 OData API safely handles 200ms spacing between paginated requests.",
        },
        maxBodyBytes: {
          value: 8 * 1024 * 1024,
          reason: "Row52 1000-vehicle OData pages with expanded images can exceed 4 MiB.",
        },
      },
    },
    start: () => ({
      pages: [locationPageRequest(0)],
      initialState: INITIAL_STATE,
    }),
    read(page, body, ctx) {
      if (page.kind === "directory") {
        const skip = parseDirectorySkip(page.key);
        const decoded = decodeLocationsResponse(body.body);

        const directoryTotalCount =
          ctx.state.directoryTotalCount ?? decoded["@odata.count"] ?? null;

        const directoryRowsRead = ctx.state.directoryRowsRead + decoded.value.length;

        const locationMap = new Map<string, Row52StoredLocation>(
          Object.entries(ctx.state.locations),
        );

        for (const loc of decoded.value) {
          if (
            !loc.isParticipating ||
            !loc.isPublishable ||
            excludedLocationIds.has(loc.locationId)
          ) {
            continue;
          }

          const region = normalizeRow52Region(loc.state, loc.stateAbbreviation);

          locationMap.set(String(loc.locationId), {
            id: loc.locationId,
            name: loc.name,
            address1: loc.address1,
            address2: loc.address2,
            city: loc.city,
            zipCode: loc.zipCode,
            phone: loc.phone || null,
            latitude: loc.latitude,
            longitude: loc.longitude,
            webUrl: loc.webUrl,
            partsPricingUrl: loc.partsPricingUrl || "",
            stateName: region.stateName,
            stateAbbr: region.stateAbbr,
          });
        }

        const nextLocations = Object.fromEntries(locationMap);
        const nextSkip = skip + LOCATION_PAGE_SIZE;

        const hasMoreDirectory =
          decoded.value.length >= LOCATION_PAGE_SIZE &&
          (directoryTotalCount === null || nextSkip < directoryTotalCount);

        if (hasMoreDirectory) {
          return {
            next: [locationPageRequest(nextSkip)],
            state: {
              directoryTotalCount,
              directoryRowsRead,
              locations: nextLocations,
              groups: [],
            },
          };
        }

        if (directoryTotalCount !== null && directoryRowsRead < directoryTotalCount) {
          throw new Error(
            `Row52 location directory ended early: read ${directoryRowsRead} rows against @odata.count ${directoryTotalCount}.`,
          );
        }

        const sortedLocations = [...locationMap.values()].sort((a, b) => a.id - b.id);
        const discoveredYards = buildDiscoveredYards(sortedLocations);
        const idGroups = chunkLocationIds(sortedLocations.map((loc) => loc.id));

        const groups: Row52GroupState[] = idGroups.map((locationIds, index) => ({
          index,
          locationIds,
          totalCount: null,
          rowsRead: 0,
          completed: false,
        }));

        const totalYards = sortedLocations.length;

        const nextPages = groups.map((group) =>
          vehiclePageRequest(group.index, 0, group.locationIds, totalYards),
        );

        return {
          discoveredYards,
          next: nextPages,
          state: {
            directoryTotalCount,
            directoryRowsRead,
            locations: nextLocations,
            groups,
          },
        };
      }

      const { groupIndex, skip } = parseVehiclePageKey(page.key);
      const group = ctx.state.groups[groupIndex];

      if (group === undefined) {
        throw new Error(`Missing Row52 group state for index ${groupIndex}.`);
      }

      const decoded = decodeVehiclesResponse(body.body);
      const pageCount = decoded["@odata.count"];

      if (skip === 0 && pageCount === undefined) {
        throw new Error(`Row52 vehicle group ${groupIndex} page skip=0 omitted @odata.count.`);
      }

      const totalCount =
        pageCount === undefined ? group.totalCount : Math.max(group.totalCount ?? 0, pageCount);

      const rowsRead = group.rowsRead + decoded.value.length;
      const followingSkip = skip + VEHICLE_PAGE_SIZE;

      const groupComplete =
        decoded.value.length < VEHICLE_PAGE_SIZE ||
        (totalCount !== null && followingSkip >= totalCount);

      const updatedGroup: Row52GroupState = {
        ...group,
        totalCount,
        rowsRead,
        completed: groupComplete,
      };

      if (groupComplete) {
        if (totalCount === null) {
          throw new Error(`Row52 vehicle group ${groupIndex} completed without @odata.count.`);
        }

        if (totalCount > 0 && rowsRead === 0) {
          throw new Error(
            `Row52 vehicle group ${groupIndex} returned 0 rows against @odata.count ${totalCount}.`,
          );
        }

        if (totalCount - rowsRead > GROUP_LIVE_DRIFT_TOLERANCE) {
          throw new Error(
            `Row52 vehicle group ${groupIndex} ended early: read ${rowsRead} rows against @odata.count ${totalCount}.`,
          );
        }
      }

      const cars: Engine.RawRowObservation<Row52VehicleRow>[] = [];

      for (const vehicle of decoded.value) {
        const location = ctx.state.locations[String(vehicle.locationId)];

        if (location === undefined) continue;

        const canonicalVin =
          vehicle.vin !== null ? resolveRow52Vin(vehicle.vin, vehicle.year) : null;

        cars.push({
          yardCode: String(location.id),
          identityKey: canonicalVin ?? `id-${vehicle.id}`,
          row: {
            id: vehicle.id,
            vin: vehicle.vin,
            year: vehicle.year,
            rawMake: vehicle.model?.make?.name ?? "",
            model: vehicle.model?.name ?? "",
            color: vehicle.color,
            barCodeNumber: vehicle.barCodeNumber,
            imageUrl: firstValidImageUrl(vehicle.images),
            dateAdded: vehicle.dateAdded,
            row: vehicle.row,
            slot: vehicle.slot,
            engine: vehicle.engine,
            trim: vehicle.trim,
            transmission: vehicle.transmission,
            partsPricingUrl: location.partsPricingUrl,
            locationLat: location.latitude,
            locationLng: location.longitude,
          },
        });
      }

      const nextGroups = ctx.state.groups.map((existing) =>
        existing.index === groupIndex ? updatedGroup : existing,
      );

      const allGroupsCompleted = nextGroups.every((g) => g.completed);
      const allGroupsAccounted = nextGroups.every(isGroupCountSatisfied);
      const knownSourceTotal = nextGroups.reduce((sum, g) => sum + (g.totalCount ?? 0), 0);
      const hasAnyKnownTotal = nextGroups.some((g) => g.totalCount !== null);

      const claimedTotal: Engine.ClaimedTotal | undefined =
        page.yardCode !== undefined
          ? totalCount !== null
            ? { scope: "yard", count: totalCount }
            : undefined
          : hasAnyKnownTotal
            ? { scope: "yard", count: knownSourceTotal }
            : undefined;

      const singleTrailingYardId =
        page.yardCode === undefined && group.locationIds.length === 1
          ? group.locationIds[0]
          : undefined;

      const yardClaimedTotals =
        singleTrailingYardId !== undefined && totalCount !== null
          ? { [String(singleTrailingYardId)]: totalCount }
          : undefined;

      const emptyLastPage = groupComplete && decoded.value.length === 0;

      const multiYardConfirmedEmpty =
        page.yardCode === undefined && allGroupsCompleted && allGroupsAccounted;

      const empty: Engine.EmptyPageSignal | undefined =
        emptyLastPage || multiYardConfirmedEmpty ? { kind: "confirmed-empty" } : undefined;

      const totalYards = Object.keys(ctx.state.locations).length;

      const next = groupComplete
        ? undefined
        : [vehiclePageRequest(groupIndex, followingSkip, group.locationIds, totalYards)];

      return {
        cars,
        next,
        nextPlacement: next !== undefined ? "front" : undefined,
        claimedTotal,
        yardClaimedTotals,
        empty,
        state: {
          ...ctx.state,
          groups: nextGroups,
        },
      };
    },
    toVehicle(row, yard) {
      const rawMake = row.rawMake;
      const model = row.model;

      if (row.vin === null || row.vin.trim().length === 0 || !rawMake || !model) {
        return Engine.VehicleResult.rejected(
          row.vin === null || row.vin.trim().length === 0
            ? "Missing VIN."
            : "Missing make or model.",
          undefined,
          {
            stockNumber: row.barCodeNumber || null,
            partialVin: row.vin,
            year: row.year,
            make: rawMake || null,
            model: model || null,
          },
        );
      }

      const rawVin = row.vin.trim();
      const make = Engine.normalizeCanonicalMake(rawMake);
      const vin = resolveRow52Vin(rawVin, row.year);

      if (vin === null) {
        return Engine.VehicleResult.rejected("Invalid VIN.", undefined, {
          stockNumber: row.barCodeNumber || null,
          partialVin: rawVin,
          year: row.year,
          make,
          model,
        });
      }

      return Engine.VehicleResult.accepted({
        source: "row52",
        vin,
        year: row.year,
        make,
        model,
        color: Engine.normalizeCanonicalColor(row.color),
        stockNumber: row.barCodeNumber || null,
        imageUrl: row.imageUrl,
        availableDate: row.dateAdded || null,
        locationCode: yard.code,
        locationName: yard.name,
        locationCity: yard.city,
        state: yard.stateName,
        stateAbbr: yard.state,
        lat: row.locationLat,
        lng: row.locationLng,
        section: null,
        row: row.row || null,
        space: row.slot || null,
        detailsUrl: `${ROW52_WEB}/Vehicle/Index/${rawVin}`,
        partsUrl: row.partsPricingUrl,
        pricesUrl: row.partsPricingUrl,
        engine: row.engine ?? null,
        trim: row.trim ?? null,
        transmission: row.transmission ?? null,
      });
    },
  };
}

export const ROW52_SOURCE = createRow52Source();
