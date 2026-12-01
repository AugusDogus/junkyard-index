import { VehicleName } from "./vehicle-name.ts";

const CANONICAL_MAKES = [
  "Acura",
  "Alfa Romeo",
  "AMC",
  "American Motors",
  "Aston Martin",
  "Audi",
  "BMW",
  "Buick",
  "Cadillac",
  "Chevrolet",
  "Chrysler",
  "Daihatsu",
  "Datsun",
  "Daewoo",
  "Dodge",
  "Eagle",
  "Fiat",
  "Ford",
  "Genesis",
  "Geo",
  "GMC",
  "Honda",
  "Hummer",
  "Hyundai",
  "Infiniti",
  "IC Corporation",
  "International",
  "Isuzu",
  "Jaguar",
  "Jeep",
  "Kia",
  "Land Rover",
  "Lexus",
  "Lincoln",
  "Mazda",
  "Mercedes-Benz",
  "Mercury",
  "MG",
  "Mini",
  "Mitsubishi",
  "Nissan",
  "Oldsmobile",
  "Opel",
  "Peugeot",
  "Peterbilt",
  "Plymouth",
  "Pontiac",
  "Porsche",
  "Qvale",
  "Ram",
  "Rolls-Royce",
  "Saab",
  "Saturn",
  "Scion",
  "Subaru",
  "Suzuki",
  "Toyota",
  "Triumph",
  "VAM",
  "Volkswagen",
  "Volvo",
  "Volvo White GMC",
  "VPG",
  "Yugo",
] as const;

const MAKE_DISPLAY_OVERRIDES = new Map(
  Object.entries({
    amc: "AMC",
    bmw: "BMW",
    gmc: "GMC",
    mg: "MG",
    vpg: "VPG",
    vam: "VAM",
  }),
);

function normalizeComparableMake(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[-\s]+/g, " ");
}

const COMPARABLE_CANONICAL_MAKES = new Map(
  CANONICAL_MAKES.map((make) => [normalizeComparableMake(make), make] as const),
);

function matchCanonicalMake(value: string): string | null {
  const comparable = normalizeComparableMake(value);

  if (!comparable) return null;

  return COMPARABLE_CANONICAL_MAKES.get(comparable) ?? null;
}

function toTitleCase(value: string): string {
  return value.toLowerCase().replace(/\b\w/g, (char) => char.toUpperCase());
}

export function normalizeCanonicalMake(value: string): string {
  const trimmed = value.trim();

  if (!trimmed || /^\d{4}$/.test(trimmed)) {
    return "Other";
  }

  const canonical = matchCanonicalMake(VehicleName.makeName(trimmed));

  if (canonical) {
    return canonical;
  }

  const normalized = trimmed.toLowerCase();

  return VehicleName.makeName(MAKE_DISPLAY_OVERRIDES.get(normalized) ?? toTitleCase(trimmed));
}
