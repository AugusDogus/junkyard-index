import { createHollanderStoresSource } from "../platforms/hollanderstores.ts";

// Verified live 2026-12-30:
// - Storefront: https://paulthin.hollanderstores.com/VehicleDealerSearch (tenant 8568, logo "Paul's Auto Yard TH")
// - Ownership & address: "Pauls Auto Yard 2701 N 25th St Terre Haute, IN 47804" / "812-232-9444" /
//   "salesterrehaute@rochesteriron.com" on VehiclePartDetail/8568/38605/1/253 (Date Acquired 12/28/2026 5:00:00 AM)
//   and https://www.paulsautosalvage.com/terre-haute-location
// - Coordinates: US Census Public_AR_Current exact street match (39.49946, -87.379219)
// - Floor: floor(998 / 3) = 332 (live unified-engine run: 1,015 raw, 998 accepted / 17 rejected = 1.67%,
//   985 CloudFront photos [98.7%], 0 duplicates, 0% PlanetScale DB overlap)
export const PAULTHIN_SOURCE = createHollanderStoresSource({
  source: "paulthin",
  baseUrl: "https://paulthin.hollanderstores.com",
  photoVariant: "card",
  detailsUrlMode: "show-parts",
  requireVinCheckDigit: true,
  decodeMissingMakes: true,
  preservePriorPhoto: true,
  yards: [
    {
      code: "terrehaute",
      tenant: "8568",
      name: "Paul's Auto Yard - Terre Haute",
      logo: "Paul's Auto Yard TH",
      operator: "Paul's Auto Yard",
      address: "2701 N 25th St",
      city: "Terre Haute",
      state: "IN",
      postalCode: "47804",
      phone: "812-232-9444",
      email: "salesterrehaute@rochesteriron.com",
      lat: 39.49946,
      lng: -87.379219,
      websiteUrl: "https://www.paulsautosalvage.com/terre-haute-location",
      storeUrl: "https://paulthin.hollanderstores.com/",
      minimum: 332,
    },
  ],
});
