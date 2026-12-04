import { CaptureFailed } from "./private-capture.ts";

const day = 24 * 3_600_000;

const first = {
  start: 1796083200000,
  label: "dec01",
  readerRole: "jyi_buyer_witness_dec01",
  expires: 1796083200000 + 5 * day,
} as const;

const following = {
  start: 1796256000000,
  label: "dec03",
  readerRole: "jyi_buyer_witness_dec03",
  expires: 1796256000000 + 5 * day,
} as const;

const december5 = {
  start: 1796428800000,
  label: "dec05",
  readerRole: "jyi_buyer_witness_dec05",
  expires: 1796428800000 + 5 * day,
} as const;

// An operator selects a single registered interval for an entire collector
// process. Receipt bodies and HTTP parameters cannot select its authority.
function registeredObservationPeriod(configured: string | undefined) {
  switch (configured) {
    case undefined:
    case "2026-12-01T00:00:00Z":
      return first;
    case "2026-12-03T00:00:00Z":
      return following;
    case "2026-12-05T00:00:00Z":
      return december5;
    default:
      throw new CaptureFailed({
        message:
          "Unknown search observation window. Use a registered UTC start from the project deployment record.",
      });
  }
}

export const observationPeriod = registeredObservationPeriod(process.env.JYI_SEARCH_WINDOW_START);
