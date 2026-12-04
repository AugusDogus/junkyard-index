import { Schema } from "effect";
import { OEM_ORIGIN } from "./oem-html.ts";
import { OEM_YARD } from "./oem-yard-metadata.ts";
import { AVIATION_ORIGIN, AVIATION_YARD } from "./aviation-yard-metadata.ts";
import { SCOTTS_ORIGIN, SCOTTS_YARD } from "./scotts-yard-metadata.ts";
import { JIMSIMPORT_ORIGIN, JIMSIMPORT_YARD } from "./jimsimport-yard-metadata.ts";
import { CENTRAL_ORIGIN } from "../central/paths.ts";
import { CENTRAL_YARD } from "../central/yard.ts";

export const DirectModelSource = Schema.Literals([
  "central",
  "aviation",
  "scotts",
  "jimsimport",
  "oem",
]);

export const modelCensusSources = {
  central: {
    origin: CENTRAL_ORIGIN,
    yard: CENTRAL_YARD,
    minimum: 1985,
    requests: 1600,
    bytes: 2 * 1024 * 1024,
    // The producer releases its 3500 ms host turn before its own 1600 ms wait.
    gap: 5100,
    totalBytes: 256 * 1024 * 1024,
  },
  oem: {
    origin: OEM_ORIGIN,
    yard: OEM_YARD,
    minimum: 719,
    requests: 1800,
    bytes: 4 * 1024 * 1024,
    gap: 1600,
    totalBytes: 512 * 1024 * 1024,
  },
  aviation: {
    origin: AVIATION_ORIGIN,
    yard: AVIATION_YARD,
    minimum: 775,
    requests: 650,
    bytes: 4 * 1024 * 1024,
    gap: 1600,
    totalBytes: 512 * 1024 * 1024,
  },
  scotts: {
    origin: SCOTTS_ORIGIN,
    yard: SCOTTS_YARD,
    minimum: 325,
    requests: 600,
    bytes: 2 * 1024 * 1024,
    gap: 5000,
    totalBytes: 512 * 1024 * 1024,
  },
  jimsimport: {
    origin: JIMSIMPORT_ORIGIN,
    yard: JIMSIMPORT_YARD,
    minimum: 1216,
    requests: 1024,
    bytes: 2 * 1024 * 1024,
    gap: 2500,
    totalBytes: 128 * 1024 * 1024,
  },
} as const;
