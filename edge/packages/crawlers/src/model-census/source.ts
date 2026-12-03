import { Schema } from "effect";
import { DENTON_ORIGIN } from "./denton-html.ts";
import { DENTON_YARD } from "./denton-yard-metadata.ts";
import { OEM_ORIGIN } from "./oem-html.ts";
import { OEM_YARD } from "./oem-yard-metadata.ts";
import { AVIATION_ORIGIN, AVIATION_YARD } from "./aviation-yard-metadata.ts";
import { SCOTTS_ORIGIN, SCOTTS_YARD } from "./scotts-yard-metadata.ts";
import { JIMSIMPORT_ORIGIN, JIMSIMPORT_YARD } from "./jimsimport-yard-metadata.ts";

const standardSources = ["aviation", "scotts", "jimsimport"] as const;

export const StandardDirectModelSource = Schema.Literals(standardSources);
export const DirectModelSource = Schema.Literals([...standardSources, "oem", "denton"]);

export const modelCensusSources = {
  denton: {
    origin: DENTON_ORIGIN,
    yard: DENTON_YARD,
    minimum: 765,
    requests: 2048,
    bytes: 2 * 1024 * 1024,
    gap: 1600,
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
