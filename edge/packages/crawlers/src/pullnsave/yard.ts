import { PULLNSAVE_KNOWN_YARDS } from "../sources/pullnsave.ts";

// Reviewed physical locations from the unified Pull-N-Save source registry. Eligibility
// still comes from each public selector response, never from an API row alone.
export const pullNSaveYards = PULLNSAVE_KNOWN_YARDS.map(({ yard }) => ({ yard }));
