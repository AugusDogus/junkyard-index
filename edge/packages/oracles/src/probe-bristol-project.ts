import { Effect } from "effect";
import { probeBristolVercelAccess } from "./bristol-vercel-observation.ts";

await Effect.runPromise(
  Effect.flatMap(probeBristolVercelAccess, (result) =>
    Effect.logInfo("Verified the fixed Junkyard Index Vercel log probe", result),
  ),
);
