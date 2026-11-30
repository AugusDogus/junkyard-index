import { CHESTERFIELD_INVENTORY_URL, CHESTERFIELD_YARDS } from "./yard.ts";
import type { ChesterfieldDonor } from "./donor.ts";

export function chesterfieldPhotoOrigin(raw: string): string {
  const url = URL.parse(raw);

  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error(
      "Chesterfield photo delivery requires an HTTPS application origin without credentials, path or query",
    );

  return url.origin;
}

export function transformChesterfieldDonor(
  donor: ChesterfieldDonor,
  photoHash: string | null,
  appOrigin: string,
) {
  if (
    (donor.photoUrl === null) !== (photoHash === null) ||
    (photoHash !== null && !/^[a-f0-9]{64}$/.test(photoHash))
  )
    throw new Error("Chesterfield donor photo has no preserved content hash");
  const yard = CHESTERFIELD_YARDS[donor.yard];

  return {
    source: "chesterfield",
    vin: donor.vin,
    year: donor.year,
    make: donor.make,
    model: donor.model,
    color: donor.color,
    stockNumber: donor.stockNumber,
    imageUrl:
      photoHash === null
        ? null
        : chesterfieldPhotoOrigin(appOrigin) + "/api/inventory-photos/" + photoHash,
    availableDate: donor.availableDate,
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: "Virginia",
    stateAbbr: "VA",
    lat: yard.lat,
    lng: yard.lng,
    section: null,
    row: donor.position,
    space: null,
    detailsUrl: CHESTERFIELD_INVENTORY_URL,
    partsUrl: null,
    pricesUrl: null,
    engine: donor.engine,
    trim: null,
    transmission: null,
  };
}
