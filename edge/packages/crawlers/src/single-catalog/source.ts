import { Schema } from "effect";
import { ARMY_INVENTORY_URL, ARMY_MINIMUM, ARMY_YARD } from "../army/yard.ts";
import {
  PARTSGALORE_INVENTORY_URL,
  PARTSGALORE_MINIMUM,
  PARTSGALORE_YARD,
} from "../partsgalore/yard.ts";

export const SingleCatalogSource = Schema.Literals(["partsgalore", "army"]);

export const singleCatalogSources = {
  partsgalore: {
    url: PARTSGALORE_INVENTORY_URL,
    maximumBytes: 5_000_000,
    minimum: PARTSGALORE_MINIMUM,
    yard: PARTSGALORE_YARD,
  },
  army: {
    url: ARMY_INVENTORY_URL,
    maximumBytes: 4 * 1024 * 1024,
    minimum: ARMY_MINIMUM,
    yard: ARMY_YARD,
  },
} as const;
