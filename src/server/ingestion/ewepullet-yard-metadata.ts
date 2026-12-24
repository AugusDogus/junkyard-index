import type { Yard } from "~/lib/yard";

export const EWEPULLET_ORIGIN = "https://ewepullet.com";
export const EWEPULLET_CATALOG = `${EWEPULLET_ORIGIN}/inventory/ANY/ANY/?k=1`;
export const EWEPULLET_URG_ID = "PP93";
export const EWEPULLET_PAGE_SIZE = 500;

export function ewepulletInventoryPageUrl(page: number): string {
  if (!Number.isSafeInteger(page) || page < 1) {
    throw new Error(
      `Invalid Nordstrom's Ewe Pullet page number: ${String(page)}`,
    );
  }
  return `${EWEPULLET_CATALOG}&view=table&pagenum=${page}`;
}

export function ewepulletVehicleUrl(vin: string): string {
  return `${EWEPULLET_CATALOG}&search=${encodeURIComponent(vin)}`;
}

export type EwepulletYard = Omit<Yard, "source"> & { source: "ewepullet" };

// Coordinates from US Census Public_AR_Current exact address match for
// 47989 255th St, Garretson, SD 57030 (43.688586331734, -96.622391855738)
// verified on 2026-12-24 UTC. Phone and email verified on https://ewepullet.com/contact/.
export const EWEPULLET_YARD = {
  source: "ewepullet",
  code: "garretson",
  name: "Nordstrom's Ewe Pullet",
  operator: "Nordstrom's Automotive, Inc.",
  address: "47989 255th St",
  city: "Garretson",
  state: "SD",
  postalCode: "57030",
  phone: "605-594-4192",
  email: "ewepullet@nordstromsauto.com",
  lat: 43.688586,
  lng: -96.622392,
  websiteUrl: `${EWEPULLET_ORIGIN}/`,
} as const satisfies EwepulletYard;

// Floor = floor(verified live census accepted / 3); updated from 2026-12-24 live census (1,077 accepted).
export const EWEPULLET_MINIMUM = 359;
