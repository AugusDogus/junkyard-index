import { Option, Schema } from "effect";

export const YardPhoto = Schema.Struct({
  id: Schema.String,
  dataUrl: Schema.String,
  sha256: Schema.String,
  originalBytes: Schema.Int,
  compressedBytes: Schema.Int,
  width: Schema.Int,
  height: Schema.Int,
});

export type YardPhoto = typeof YardPhoto.Type;

const YardVehicleStatus = Schema.Literals(["published", "queued_offline", "crushed"]);

export const YardVehicle = Schema.Struct({
  id: Schema.String,
  vin: Schema.String,
  year: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  trim: Schema.NullOr(Schema.String),
  engine: Schema.NullOr(Schema.String),
  transmission: Schema.NullOr(Schema.String),
  driveType: Schema.NullOr(Schema.String),
  bodyClass: Schema.NullOr(Schema.String),
  color: Schema.NullOr(Schema.String),
  stockNumber: Schema.NullOr(Schema.String),
  section: Schema.String,
  row: Schema.String,
  conditionNotes: Schema.NullOr(Schema.String),
  photos: Schema.Array(YardPhoto),
  status: YardVehicleStatus,
  decodeSource: Schema.Literals(["cache_plus_vpic", "vpic_live", "cache_only", "manual"]),
  checkInDurationMs: Schema.NullOr(Schema.Int),
  createdAt: Schema.Int,
  publishedAt: Schema.NullOr(Schema.Int),
  crushedAt: Schema.NullOr(Schema.Int),
});

export type YardVehicle = typeof YardVehicle.Type;

export const YardPresetId = Schema.Literals([
  "circus-auto-parts",
  "route-14-auto-parts",
  "custom-yard",
]);

export type YardPresetId = typeof YardPresetId.Type;

export interface YardPreset {
  readonly id: YardPresetId;
  readonly name: string;
  readonly city: string;
  readonly state: string;
  readonly phone: string;
  readonly hours: string;
  readonly currentGap: string;
  readonly sections: readonly string[];
  readonly demoDemand: {
    readonly buyersWithin50Mi: number;
    readonly activeAlertsWithin50Mi: number;
    readonly topMakes: readonly string[];
  };
}

export const YARD_PRESETS: readonly [YardPreset, ...YardPreset[]] = [
  {
    id: "circus-auto-parts",
    name: "Circus Auto Parts",
    city: "Riverdale",
    state: "IL",
    phone: "(708) 555-0142",
    hours: "Mon-Sat 8:00 AM - 5:00 PM",
    currentGap: "Broken TLS, 4.5s mobile load, zero online inventory",
    sections: ["Fresh Drop", "Import", "Domestic", "Trucks & SUV", "Euro"],
    demoDemand: {
      buyersWithin50Mi: 412,
      activeAlertsWithin50Mi: 189,
      topMakes: ["Honda", "Ford", "Toyota", "Chevrolet", "Jeep"],
    },
  },
  {
    id: "route-14-auto-parts",
    name: "Route 14 Auto Parts",
    city: "Woodstock",
    state: "IL",
    phone: "(815) 555-0198",
    hours: "Mon-Sat 8:30 AM - 5:00 PM",
    currentGap: "211 MB mobile load (158 reqs), no VIN-level inventory",
    sections: ["Main Lot", "Trucks", "Import", "Domestic", "Van / SUV"],
    demoDemand: {
      buyersWithin50Mi: 268,
      activeAlertsWithin50Mi: 124,
      topMakes: ["Ford", "Chevrolet", "Honda", "Jeep", "Subaru"],
    },
  },
  {
    id: "custom-yard",
    name: "Midwest U-Pull Salvage",
    city: "Joliet",
    state: "IL",
    phone: "(815) 555-0174",
    hours: "Daily 8:00 AM - 5:00 PM",
    currentGap: "Custom sandbox yard",
    sections: ["Fresh Drop", "Domestic", "Import", "Trucks", "Euro"],
    demoDemand: {
      buyersWithin50Mi: 325,
      activeAlertsWithin50Mi: 148,
      topMakes: ["Honda", "Ford", "Chevrolet", "Toyota", "Nissan"],
    },
  },
];

export interface SampleVin {
  readonly vin: string;
  readonly label: string;
  readonly defaultColor: string;
  readonly defaultSection: string;
}

export const SAMPLE_VINS: readonly SampleVin[] = [
  {
    vin: "1HGCM82633A004352",
    label: "03 Honda Accord",
    defaultColor: "Silver",
    defaultSection: "Import",
  },
  {
    vin: "1FTFW1ET9DFC10312",
    label: "13 Ford F-150",
    defaultColor: "White",
    defaultSection: "Trucks & SUV",
  },
  {
    vin: "1C4HJWDG2GL228911",
    label: "16 Jeep Wrangler",
    defaultColor: "Black",
    defaultSection: "Trucks & SUV",
  },
  {
    vin: "4T1B11HK7JU091422",
    label: "18 Toyota Camry",
    defaultColor: "Gray",
    defaultSection: "Import",
  },
];

export const COLOR_OPTIONS = [
  "White",
  "Black",
  "Silver",
  "Gray",
  "Red",
  "Blue",
  "Green",
  "Tan",
  "Burgundy",
] as const;

const StoredSandbox = Schema.Struct({
  presetId: YardPresetId,
  customYardName: Schema.String,
  customYardCity: Schema.String,
  customYardState: Schema.String,
  lastSection: Schema.String,
  lastRow: Schema.String,
  vehicles: Schema.Array(YardVehicle),
});

export type StoredSandbox = typeof StoredSandbox.Type;

const decodeStoredSandbox = Schema.decodeUnknownOption(Schema.fromJsonString(StoredSandbox));

const STORAGE_KEY = "jyi:yard-os:demo:v1";

export function findPreset(id: YardPresetId): YardPreset {
  for (const preset of YARD_PRESETS) {
    if (preset.id === id) return preset;
  }

  return YARD_PRESETS[0];
}

export function resolvePresetFromQuery(raw: string | undefined): YardPresetId {
  if (!raw) return "circus-auto-parts";

  const normalized = raw.trim().toLowerCase();

  if (normalized.includes("route-14") || normalized.includes("route14")) {
    return "route-14-auto-parts";
  }

  if (normalized.includes("custom")) return "custom-yard";

  return "circus-auto-parts";
}

function createSeedVehicles(presetId: YardPresetId, nowMs: number): YardVehicle[] {
  const hour = 3_600_000;
  const day = 24 * hour;

  if (presetId === "route-14-auto-parts") {
    return [
      {
        id: "seed-r14-1",
        vin: "1GCRCREC5FZ218490",
        year: 2015,
        make: "Chevrolet",
        model: "Silverado 1500",
        trim: "LT",
        engine: "5.3L V8",
        transmission: "6-Speed Automatic",
        driveType: "4WD",
        bodyClass: "Pickup",
        color: "Black",
        stockNumber: "R14-409",
        section: "Trucks",
        row: "12",
        conditionNotes: "Front clip hit, clean bed and rear axle",
        photos: [],
        status: "published",
        decodeSource: "vpic_live",
        checkInDurationMs: 11_400,
        createdAt: nowMs - 4 * hour,
        publishedAt: nowMs - 4 * hour,
        crushedAt: null,
      },
      {
        id: "seed-r14-2",
        vin: "JF2SJABC0FH512084",
        year: 2015,
        make: "Subaru",
        model: "Forester",
        trim: "2.5i",
        engine: "2.5L H4",
        transmission: "CVT",
        driveType: "AWD",
        bodyClass: "SUV",
        color: "Silver",
        stockNumber: "R14-402",
        section: "Import",
        row: "7",
        conditionNotes: "Engine complete, clean rear hatch",
        photos: [],
        status: "published",
        decodeSource: "cache_plus_vpic",
        checkInDurationMs: 9_800,
        createdAt: nowMs - day,
        publishedAt: nowMs - day,
        crushedAt: null,
      },
      {
        id: "seed-r14-3",
        vin: "2HGFA16568H342190",
        year: 2008,
        make: "Honda",
        model: "Civic",
        trim: "LX",
        engine: "1.8L I4",
        transmission: "5-Speed Automatic",
        driveType: "FWD",
        bodyClass: "Sedan",
        color: "Blue",
        stockNumber: "R14-398",
        section: "Import",
        row: "6",
        conditionNotes: "All 4 doors intact, good dash",
        photos: [],
        status: "published",
        decodeSource: "cache_plus_vpic",
        checkInDurationMs: 12_100,
        createdAt: nowMs - 2 * day,
        publishedAt: nowMs - 2 * day,
        crushedAt: null,
      },
    ];
  }

  return [
    {
      id: "seed-circus-1",
      vin: "2HGFG12849H512904",
      year: 2009,
      make: "Honda",
      model: "Civic",
      trim: "EX",
      engine: "1.8L I4",
      transmission: "5-Speed Automatic",
      driveType: "FWD",
      bodyClass: "Coupe",
      color: "Silver",
      stockNumber: "C-1042",
      section: "Import",
      row: "14",
      conditionNotes: "Motor intact, clean driver door and mirrors",
      photos: [],
      status: "published",
      decodeSource: "cache_plus_vpic",
      checkInDurationMs: 10_600,
      createdAt: nowMs - 3 * hour,
      publishedAt: nowMs - 3 * hour,
      crushedAt: null,
    },
    {
      id: "seed-circus-2",
      vin: "1FMCU9G96EUA84210",
      year: 2014,
      make: "Ford",
      model: "Escape",
      trim: "SE",
      engine: "2.0L I4",
      transmission: "6-Speed Automatic",
      driveType: "AWD",
      bodyClass: "SUV",
      color: "White",
      stockNumber: "C-1039",
      section: "Trucks & SUV",
      row: "22",
      conditionNotes: "Rear hit, complete front end and headlights",
      photos: [],
      status: "published",
      decodeSource: "vpic_live",
      checkInDurationMs: 13_200,
      createdAt: nowMs - day,
      publishedAt: nowMs - day,
      crushedAt: null,
    },
    {
      id: "seed-circus-3",
      vin: "1G1ZE5ST6HF194220",
      year: 2017,
      make: "Chevrolet",
      model: "Malibu",
      trim: "LT",
      engine: "1.5L I4",
      transmission: "6-Speed Automatic",
      driveType: "FWD",
      bodyClass: "Sedan",
      color: "Gray",
      stockNumber: "C-1035",
      section: "Domestic",
      row: "9",
      conditionNotes: "Interior clean, intact infotainment and cluster",
      photos: [],
      status: "published",
      decodeSource: "cache_plus_vpic",
      checkInDurationMs: 11_800,
      createdAt: nowMs - 2 * day,
      publishedAt: nowMs - 2 * day,
      crushedAt: null,
    },
  ];
}

export function createInitialSandbox(presetId: YardPresetId, nowMs = Date.now()): StoredSandbox {
  const preset = findPreset(presetId);

  return {
    presetId,
    customYardName: "Midwest U-Pull Salvage",
    customYardCity: "Joliet",
    customYardState: "IL",
    lastSection: preset.sections[0] ?? "Fresh Drop",
    lastRow: "14",
    vehicles: createSeedVehicles(presetId, nowMs),
  };
}

export function loadSandbox(fallbackPreset: YardPresetId): StoredSandbox {
  if (!("localStorage" in globalThis)) return createInitialSandbox(fallbackPreset);

  try {
    const raw = globalThis.localStorage.getItem(STORAGE_KEY);

    if (!raw) return createInitialSandbox(fallbackPreset);

    const parsed = decodeStoredSandbox(raw);

    if (Option.isSome(parsed)) return parsed.value;
  } catch {
    return createInitialSandbox(fallbackPreset);
  }

  return createInitialSandbox(fallbackPreset);
}

export function saveSandbox(state: StoredSandbox): void {
  if (!("localStorage" in globalThis)) return;

  try {
    globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors in sandbox mode; in-memory state stays intact.
  }
}

export interface SimulatedAlertMatch {
  readonly id: string;
  readonly channel: "Email" | "Discord";
  readonly buyerQuery: string;
  readonly radiusLabel: string;
  readonly matchedBuyers: number;
}

export function matchSimulatedBuyerAlerts(
  vehicle: YardVehicle,
  yardName: string,
): readonly SimulatedAlertMatch[] {
  const matches: SimulatedAlertMatch[] = [
    {
      id: "yard-watchers",
      channel: "Email",
      buyerQuery: `All fresh drops at ${yardName}`,
      radiusLabel: "Saved yard alert",
      matchedBuyers: 14,
    },
  ];

  const makeLower = vehicle.make.toLowerCase();

  if (makeLower === "honda" || makeLower === "acura") {
    matches.unshift({
      id: "honda-local",
      channel: "Discord",
      buyerQuery: `${vehicle.make} ${vehicle.model} (${vehicle.year - 3}-${vehicle.year + 2})`,
      radiusLabel: "Within 50 mi",
      matchedBuyers: 11,
    });
  } else if (makeLower === "ford" || makeLower === "chevrolet" || makeLower === "gmc") {
    matches.unshift({
      id: "domestic-truck",
      channel: "Email",
      buyerQuery: `${vehicle.make} ${vehicle.model}${vehicle.driveType ? ` ${vehicle.driveType}` : ""}`,
      radiusLabel: "Within 75 mi",
      matchedBuyers: 9,
    });
  } else if (makeLower === "toyota" || makeLower === "lexus" || makeLower === "subaru") {
    matches.unshift({
      id: "import-local",
      channel: "Discord",
      buyerQuery: `${vehicle.make} ${vehicle.model} donor parts`,
      radiusLabel: "Within 50 mi",
      matchedBuyers: 8,
    });
  } else {
    matches.unshift({
      id: "make-local",
      channel: "Email",
      buyerQuery: `${vehicle.make} ${vehicle.model} (${vehicle.year})`,
      radiusLabel: "Within 50 mi",
      matchedBuyers: 6,
    });
  }

  return matches;
}

export function stepRowNumber(current: string, delta: 1 | -1): string {
  const trimmed = current.trim();
  const match = /^(.*?)(\d+)$/u.exec(trimmed);

  if (!match) {
    return delta > 0 ? "1" : trimmed || "1";
  }

  const prefix = match[1] ?? "";
  const numeric = Number(match[2]);
  const next = Math.max(1, numeric + delta);

  return `${prefix}${next}`;
}

export function formatRelativeAge(timestampMs: number, nowMs: number): string {
  const diffSeconds = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));

  if (diffSeconds < 60) return "Just now";

  const diffMinutes = Math.floor(diffSeconds / 60);

  if (diffMinutes < 60) return `${diffMinutes}m ago`;

  const diffHours = Math.floor(diffMinutes / 60);

  if (diffHours < 24) return `${diffHours}h ago`;

  const diffDays = Math.floor(diffHours / 24);

  return `${diffDays}d ago`;
}
