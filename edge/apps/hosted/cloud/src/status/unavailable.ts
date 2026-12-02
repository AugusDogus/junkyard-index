import { HttpServerResponse } from "effect/http";

export const statusUnavailable = HttpServerResponse.jsonUnsafe(
  {
    status: "unavailable",
    problems: ["The status data could not be read. Check the candidate database and Worker logs."],
  },
  { status: 503, headers: { "cache-control": "no-store" } },
);
