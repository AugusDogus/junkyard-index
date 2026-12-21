import { Schema } from "effect";

export const Drivetrain = Schema.Literals(["AWD", "4WD", "RWD", "FWD"]);

export type Drivetrain = typeof Drivetrain.Type;

export const TransmissionKind = Schema.Literals(["Manual", "Automatic", "CVT"]);

export type TransmissionKind = typeof TransmissionKind.Type;

export const EngineSpec = Schema.Literals([
  "Turbo",
  "Diesel",
  "Hybrid / EV",
  "V8+",
  "V6",
  "4-Cylinder",
]);

export type EngineSpec = typeof EngineSpec.Type;

function normalizeDrivetrain(raw: string | null | undefined): Drivetrain | null {
  const value = raw?.trim();

  if (!value) return null;

  if (/\bawd\b|all[- ]wheel/iu.test(value)) return "AWD";

  if (/\b4wd\b|\b4x4\b|\b6x6\b|4[- ]wheel/iu.test(value)) return "4WD";

  if (/\brwd\b|rear[- ]wheel/iu.test(value)) return "RWD";

  if (/\bfwd\b|front[- ]wheel/iu.test(value)) return "FWD";

  return null;
}

function normalizeTransmissionKind(raw: string | null | undefined): TransmissionKind | null {
  const value = raw?.trim();

  if (!value) return null;

  const hasManual = /\b(?:manual|stick|m\/t|standard)\b/iu.test(value);
  const hasCvt = /\bcvt\b|continuously\s+variable/iu.test(value);
  const hasAuto = /\b(?:auto|automatic|a\/t|dct|dual[- ]clutch|automated)\b/iu.test(value);

  // Never guess when a yard lists multiple possible transmissions (e.g. "4-Speed Automatic | 5-Speed Manual").
  if (hasManual && (hasAuto || hasCvt)) return null;

  if (hasManual) return "Manual";

  if (hasCvt) return "CVT";

  if (hasAuto) return "Automatic";

  return null;
}

function normalizeEngineSpecs(input: {
  readonly engine?: string | null | undefined;
  readonly fuelType?: string | null | undefined;
  readonly electrificationLevel?: string | null | undefined;
  readonly cylinders?: number | null | undefined;
  readonly turbo?: boolean | null | undefined;
}): readonly EngineSpec[] {
  const engine = input.engine?.trim() ?? "";
  const fuel = input.fuelType?.trim() ?? "";
  const elec = input.electrificationLevel?.trim() ?? "";
  const combined = [engine, fuel, elec].filter(Boolean).join(" ");
  const specs: EngineSpec[] = [];

  if (
    input.turbo === true ||
    /\b(?:turbo|turbocharged|biturbo|twin[- ]turbo|ecoboost|tsi|tfsi|supercharg\w*|kompressor)\b/iu.test(
      engine,
    ) ||
    /\b[ilvh][34568]\s*t\b/iu.test(engine)
  )
    specs.push("Turbo");

  if (/\b(?:diesel|cummins|duramax|powerstroke|tdi|cdi|bluetec)\b/iu.test(combined))
    specs.push("Diesel");

  if (/\b(?:hev|phev|bev|hybrid|electric|plug[- ]in)\b/iu.test(combined)) specs.push("Hybrid / EV");

  if (
    (input.cylinders !== undefined && input.cylinders !== null && input.cylinders >= 8) ||
    /\b(?:v8|v10|v12|w12|hemi|5\.0l|5\.3l|5\.4l|5\.7l|6\.0l|6\.2l|6\.4l|6\.6l|6\.7l|7\.3l)\b/iu.test(
      engine,
    )
  )
    specs.push("V8+");
  else if (
    input.cylinders === 6 ||
    /\b(?:v6|i6|l6|h6|flat[- ]6|vr6|straight[- ]6|6[- ]cyl)\b/iu.test(engine)
  )
    specs.push("V6");
  else if (input.cylinders === 4 || /\b(?:i4|l4|h4|flat[- ]4|4[- ]cyl)\b/iu.test(engine))
    specs.push("4-Cylinder");

  return specs;
}

function normalizeTrim(raw: string | null | undefined): string | null {
  const cleaned = raw?.trim().replace(/\s+/gu, " ");

  if (!cleaned) return null;

  return cleaned.toLocaleLowerCase("en-US");
}

function formatDecodedEngine(input: {
  readonly displacementL?: string | null | undefined;
  readonly engineCylinders?: number | null | undefined;
  readonly engineConfiguration?: string | null | undefined;
  readonly turbo?: boolean | null | undefined;
  readonly fuelType?: string | null | undefined;
}): string | null {
  const parts: string[] = [];
  const rawDisplacement = input.displacementL?.trim();

  if (rawDisplacement) {
    const liters = Number(rawDisplacement);

    if (Number.isFinite(liters) && liters > 0 && liters < 20) parts.push(`${liters.toFixed(1)}L`);
  }

  const cylinders = input.engineCylinders;

  if (
    cylinders !== undefined &&
    cylinders !== null &&
    Number.isInteger(cylinders) &&
    cylinders > 0
  ) {
    const config = input.engineConfiguration?.trim() ?? "";

    const prefix = /^v\b|v[- ]shaped/iu.test(config)
      ? "V"
      : /in[- ]?line/iu.test(config)
        ? "I"
        : /flat|opposed|boxer/iu.test(config)
          ? "H"
          : cylinders >= 6
            ? "V"
            : "I";

    parts.push(`${prefix}${cylinders}`);
  }

  if (input.turbo === true) parts.push("Turbo");

  if (input.fuelType && /\bdiesel\b/iu.test(input.fuelType)) parts.push("Diesel");
  else if (input.fuelType && /\belectric\b/iu.test(input.fuelType) && parts.length === 0)
    parts.push("Electric");

  return parts.length ? parts.join(" ") : null;
}

function formatDecodedTransmission(input: {
  readonly transmissionStyle?: string | null | undefined;
  readonly transmissionSpeeds?: number | null | undefined;
}): string | null {
  const kind = normalizeTransmissionKind(input.transmissionStyle);

  if (!kind) return null;
  const speeds = input.transmissionSpeeds;

  if (
    kind !== "CVT" &&
    speeds !== undefined &&
    speeds !== null &&
    Number.isInteger(speeds) &&
    speeds >= 2 &&
    speeds <= 12
  )
    return `${speeds}-Speed ${kind}`;

  return kind;
}

const popularTrims = [
  "AMG",
  "Base",
  "Denali",
  "EX",
  "EX-L",
  "GT",
  "GTI",
  "King Ranch",
  "Laredo",
  "Lariat",
  "LE",
  "Limited",
  "LS",
  "LT",
  "LTZ",
  "LX",
  "M Sport",
  "Overland",
  "Platinum",
  "Premium",
  "Prestige",
  "R/T",
  "Rubicon",
  "S",
  "Sahara",
  "SE",
  "SEL",
  "Si",
  "SL",
  "SLE",
  "SLT",
  "Sport",
  "SR",
  "SR5",
  "SRT",
  "SS",
  "STI",
  "SV",
  "SXT",
  "Titanium",
  "Touring",
  "TRD",
  "Type R",
  "WRX",
  "XL",
  "XLE",
  "XLT",
  "XSE",
  "Z71",
] as const;

export const VehicleSpecs = {
  drivetrains: Drivetrain.literals,
  transmissions: TransmissionKind.literals,
  engineSpecs: EngineSpec.literals,
  popularTrims,
  normalizeDrivetrain,
  normalizeTransmissionKind,
  normalizeEngineSpecs,
  normalizeTrim,
  formatDecodedEngine,
  formatDecodedTransmission,
} as const;
