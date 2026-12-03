export const SIX03_ORIGIN = "https://603autosalvage.com";
export const SIX03_CATALOG = SIX03_ORIGIN + "/parts-vehicles/";
export const SIX03_CONTACT = SIX03_ORIGIN + "/contact-us/";

export const SIX03_YARD = {
  source: "six03",
  code: "plaistow",
  name: "603 Auto Salvage",
  operator: "603 Auto Salvage",
  address: "233 Main St",
  city: "Plaistow",
  state: "NH",
  postalCode: "03865",
  phone: "603-392-7313",
  email: "parts@603autosalvage.com",
  lat: 42.8545693,
  lng: -71.1094333,
  websiteUrl: SIX03_ORIGIN,
} as const;

export function six03DonorPath(raw: string): string | null {
  const url = URL.parse(raw);

  return url &&
    url.origin === SIX03_ORIGIN &&
    url.href === raw &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    /^\/parts-vehicles\/[a-z0-9]+(?:-[a-z0-9]+)*\/$/.test(url.pathname)
    ? url.pathname
    : null;
}
