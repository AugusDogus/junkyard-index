import { Config } from "effect";

/**
 * When the deploy began, in epoch milliseconds. `scripts/ci-deploy.ts` sets it once, so every
 * step and retry of one deploy agrees, and deploying the same commit again is a new release.
 */
export const siteRelease = Config.Int("SITE_RELEASE").pipe(Config.withDefault(0));
