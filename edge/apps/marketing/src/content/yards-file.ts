import type { MapYard } from "@junkyard-index/inventory/landing-page";
import { createHash } from "node:crypto";

/**
 * The yard list the home page's map downloads when it hydrates. It is named by
 * its content, like the other files in `_astro`, so the asset publisher keeps
 * each deploy's copy for the pages that are still open. The body is JSON, but
 * the name ends in .js because Workers and publishers that are already deployed
 * serve and keep only scripts, styles and fonts there.
 */
export function yardsFile(yards: readonly MapYard[]) {
  const body = JSON.stringify(yards);
  const hash = createHash("sha256").update(body).digest("base64url").slice(0, 8);

  return { hash, path: `/_astro/yards.${hash}.js`, body };
}
