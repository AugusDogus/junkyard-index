import type { SourceDefinition, YardDefinition } from "../engine/public.ts";
import {
  createYardConnectProSource,
  type YardConnectProConfig,
  type YardConnectProRow,
  type YardConnectProState,
  type YardConnectProYardConfig,
} from "../platforms/yardconnect-pro.ts";

const ORIGIN = "https://upullitne.com";
const SEARCH_PATH = "/search-inventory/";
const PRICES_URL = `${ORIGIN}/parts-pricelist/`;

export const UPULLITNE_INVENTORY_URL = `${ORIGIN}${SEARCH_PATH}`;

const UPULLITNE_YARD_CONFIGS: readonly YardConnectProYardConfig[] = [
  {
    code: "LINCOLN",
    name: "U Pull-It Nebraska - Lincoln",
    operator: "U Pull-It Nebraska",
    address: "6300 N. 70th Street",
    city: "Lincoln",
    state: "NE",
    stateName: "Nebraska",
    postalCode: "68507",
    lat: 40.8715,
    lng: -96.6256,
    websiteUrl: `${ORIGIN}/`,
    phone: "402-467-4101",
    email: null,
    initialMinimumCount: 270,
    locationParamValue: "Lincoln",
    tableLocationLabel: "Lincoln",
  },
  {
    code: "OMAHA NORTH",
    name: "U Pull-It Nebraska - Omaha North",
    operator: "U Pull-It Nebraska",
    address: "1405 Grace Street",
    city: "Omaha",
    state: "NE",
    stateName: "Nebraska",
    postalCode: "68110",
    lat: 41.2801,
    lng: -95.9658,
    websiteUrl: `${ORIGIN}/`,
    phone: "402-342-0831",
    email: null,
    initialMinimumCount: 220,
    locationParamValue: "North",
    tableLocationLabel: "Omaha North",
  },
  {
    code: "OMAHA SOUTH",
    name: "U Pull-It Nebraska - Omaha South",
    operator: "U Pull-It Nebraska",
    address: "5600 S. 60th Street",
    city: "Omaha",
    state: "NE",
    stateName: "Nebraska",
    postalCode: "68117",
    lat: 41.2042,
    lng: -96.0011,
    websiteUrl: `${ORIGIN}/`,
    phone: "402-734-6029",
    email: null,
    initialMinimumCount: 270,
    locationParamValue: "South",
    tableLocationLabel: "Omaha South",
  },
  {
    code: "DES MOINES",
    name: "U Pull-It Nebraska - Des Moines",
    operator: "U Pull-It Nebraska",
    address: "1600 NE 44th Ave",
    city: "Des Moines",
    state: "IA",
    stateName: "Iowa",
    postalCode: "50313",
    lat: 41.6387,
    lng: -93.5566,
    websiteUrl: `${ORIGIN}/`,
    phone: "515-528-3600",
    email: null,
    initialMinimumCount: 200,
    locationParamValue: "Des Moines",
    tableLocationLabel: "Des Moines",
  },
];

export const UPULLITNE_CONFIG: YardConnectProConfig = {
  source: "upullitne",
  label: "U Pull-It Nebraska",
  origin: ORIGIN,
  searchPath: SEARCH_PATH,
  locationParam: "location",
  locationSelectName: "location",
  photoPolicy: { kind: "yardsmart-active-storage" },
  partsUrl: PRICES_URL,
  pricesUrl: PRICES_URL,
  yards: UPULLITNE_YARD_CONFIGS,
  minMakeOptions: 15,
};

export const UPULLITNE_SOURCE: SourceDefinition<YardConnectProRow, YardConnectProState> =
  createYardConnectProSource(UPULLITNE_CONFIG);

export const UPULLITNE_YARDS: readonly YardDefinition[] =
  UPULLITNE_SOURCE.yards.kind === "static" ? UPULLITNE_SOURCE.yards.yards : [];
