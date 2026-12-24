import { brotliDecompressSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { urgiisModelRoute } from "./urgiis-model-route";
import type { UrgiisTenant } from "./urgiis-tenant";

const coverageProbes = z
  .object({
    responses: z.array(
      z.object({ url: z.string(), status: z.number(), html: z.string() }),
    ),
  })
  .parse(
    JSON.parse(
      brotliDecompressSync(
        readFileSync(
          new URL(
            "./urgiis-test-fixtures/coverage-route-probes.json.br",
            import.meta.url,
          ),
        ),
      ).toString(),
    ),
  );

const probedOrigins = new Set(
  coverageProbes.responses.map((p) => new URL(p.url).origin),
);

/** Verified substitutes for historical archives captured before literal-ampersand
 * requests existed, plus Eagle's retry. Newer archives retain their own
 * literal-ampersand responses directly. Offline only; the provider never imports this. */
export function urgiisCoverageProbe(tenant: UrgiisTenant, url: string) {
  if (!probedOrigins.has(tenant.origin)) return undefined;
  const path = new URL(url).pathname;
  const requestPath = urgiisModelRoute(path, tenant).requestPath;
  if (
    requestPath === path &&
    !(tenant.code === "eagle" && path === "/parts/VOLKSWAGEN/ATLAS/")
  )
    return undefined;
  const requestUrl = tenant.origin + requestPath;
  const response = coverageProbes.responses.find(
    (p) => p.url === requestUrl && p.status === 200,
  );
  if (!response)
    throw new Error("Missing qualified model route capture: " + requestUrl);
  return response;
}
