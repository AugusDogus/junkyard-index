export const GOPULLIT_ORIGIN = "https://gopullit.com";

export interface GopullitLocation {
  code: string;
  locationName: string;
  city: string;
  state: string;
  stateAbbr: string;
  lat: number;
  lng: number;
}

export const GOPULLIT_LOCATIONS: readonly GopullitLocation[] = [
  {
    code: "GPI-JAX",
    locationName: "GO Pull-It - Jacksonville",
    city: "Jacksonville",
    state: "Florida",
    stateAbbr: "FL",
    lat: 30.33728017477757,
    lng: -81.7722659236203,
  },
  {
    code: "GPI-ATL-EAST",
    locationName: "GO Pull-It - Atlanta East",
    city: "Norcross",
    state: "Georgia",
    stateAbbr: "GA",
    lat: 33.96350977319068,
    lng: -84.18264502350434,
  },
  {
    code: "GPI-GAINESVILLE",
    locationName: "GO Pull-It - Gainesville",
    city: "Gainesville",
    state: "Georgia",
    stateAbbr: "GA",
    lat: 34.2778019,
    lng: -83.78331,
  },
  {
    code: "GPI-TALLAHASSEE",
    locationName: "GO Pull-It - Tallahassee",
    city: "Tallahassee",
    state: "Florida",
    stateAbbr: "FL",
    lat: 30.3883447,
    lng: -84.2765836,
  },
];
