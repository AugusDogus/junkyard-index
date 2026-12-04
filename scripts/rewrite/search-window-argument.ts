import { z } from "zod/v4";
import {
  DEC05_SEARCH_WINDOW,
  NEXT_SEARCH_WINDOW,
} from "../../src/lib/search-observation-period";

const archiveStarts = {
  "2026-12-03T00:00:00Z": NEXT_SEARCH_WINDOW,
  "2026-12-05T00:00:00Z": DEC05_SEARCH_WINDOW,
} as const;

export const archiveWindowArgument = z
  .literal(["2026-12-03T00:00:00Z", "2026-12-05T00:00:00Z"])
  .transform((value) => archiveStarts[value])
  .optional();
