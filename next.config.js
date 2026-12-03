/**
 * Run `build` or `dev` with `SKIP_ENV_VALIDATION` to skip env validation. This is especially useful
 * for Docker builds.
 */
import "./src/env.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { withSentryConfig } from "@sentry/nextjs";
import { withWorkflow } from "workflow/next";

// The privacy document and its dependencies are byte-for-byte Astro Site outputs
// from 5a1e2a0cd. Keep the Next page if its policy source or the bundle changes.
const astroPrivacy = "/_rewrite/privacy/2026-08-24.html";
const astroTerms = "/_rewrite/terms/2026-08-24.html";
/** @type {ReadonlyArray<readonly [string, string]>} */
const astroLegalAssets = [
  [
    "public/_astro/IoskeleyMono-Medium.BIFrFakf.woff2",
    "97fe22bace43d95ba6725bb9d4080447423cd4ab79e7ac77d1c9495bf5b5fae9",
  ],
  [
    "public/_astro/IoskeleyMono-Regular.BQBQpo9E.woff2",
    "1931a0a4afb04f7b6e299f002be2238afd653fa6fbf2ca3203d1f868ada5adda",
  ],
  [
    "public/_astro/public.DGx0QqMK.css",
    "7de3142ca1f2f57070502cc724d69ee2629dedee73b3b48ba03da64a3bacbae9",
  ],
];
const astroPrivacyFiles = new Map([
  [
    "src/app/privacy/page.tsx",
    "0cce2b20d9ae8b04af19e57b2a999a98764b3fb2e5bc1845d81518beb42edc96",
  ],
  [
    `public${astroPrivacy}`,
    "b59064765f287360fd16431f9993033471b4b7e2b8c131852707c64ce3cd7360",
  ],
  ...astroLegalAssets,
]);
// The sealed terms document came from the selected Marketing deployment.
// A policy edit or asset change leaves the incumbent page in place.
const astroTermsFiles = new Map([
  [
    "src/app/terms/page.tsx",
    "7544c42368da34bbe877e4bc39fd3f4b675a8e361a1adc12336a7f9acf0ccb1b",
  ],
  [
    "src/lib/legal.ts",
    "3dabbe399bb93a1e3ba3f1402ead1f3853c439d6da36542d6813c312cfd34898",
  ],
  [
    `public${astroTerms}`,
    "15fd618f8a24bbd5d4e0af8d0e69cc03d9febe24976488917f4c9653dfa2094d",
  ],
  ...astroLegalAssets,
]);

/** @param {ReadonlyMap<string, string>} files */
function hasAstroFiles(files) {
  try {
    for (const [path, sha256] of files) {
      const file = readFileSync(new URL(path, import.meta.url));
      if (createHash("sha256").update(file).digest("hex") !== sha256)
        return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** @type {import("next").NextConfig} */
const config = {
  // The browser names Algolia indices by deployment (src/lib/constants.ts).
  env: {
    NEXT_PUBLIC_VERCEL_ENV: process.env.VERCEL_ENV ?? "",
    JUNKYARD_ASTRO_TERMS_PATH: hasAstroFiles(astroTermsFiles) ? astroTerms : "",
  },
  // The required CI check runs the same type check (`bun run typecheck`
  // generates the route types first), so previews skip a second minute of
  // tsc. Production keeps it: main does not require branches to be up to
  // date, so two PRs that each pass CI can still merge into a type error.
  typescript: { ignoreBuildErrors: process.env.VERCEL_ENV !== "production" },
  async redirects() {
    // Old directory URL that still gets visits.
    return [{ source: "/yards", destination: "/junkyards", permanent: true }];
  },
  async rewrites() {
    if (!hasAstroFiles(astroPrivacyFiles)) return [];

    // Next Router navigation and requests with an existing session use Next.
    return {
      beforeFiles: [
        {
          source: "/privacy",
          destination: astroPrivacy,
          missing: [
            { type: "header", key: "rsc" },
            { type: "query", key: "_rsc" },
            { type: "cookie", key: "better-auth.session_token" },
            { type: "cookie", key: "__Secure-better-auth.session_token" },
            { type: "cookie", key: "better-auth-session_token" },
            { type: "cookie", key: "__Secure-better-auth-session_token" },
          ],
        },
      ],
    };
  },
  async headers() {
    return [
      {
        // Yard model pages render on request (no ISR page), so Vercel's CDN
        // keeps the finished HTML for a day instead, and a repeat visit runs
        // no function. Each response carries its yard's cache tags
        // (tagYardPageResponse), so the refresh that expires a changed
        // yard's data purges its pages too. Next still sends browsers
        // `private, no-store`. The page reads nothing from the request, and
        // its header renders the signed-in state in the browser. The CDN
        // honors Next's `Vary: rsc`, so HTML and flight responses are stored
        // apart (checked on a preview).
        source: "/junkyards/:state/:yard/make/:make/model/:model",
        headers: [
          {
            key: "Vercel-CDN-Cache-Control",
            value: "s-maxage=86400, stale-while-revalidate=86400",
          },
        ],
      },
    ];
  },
  images: {
    loader: "custom",
    loaderFile: "./src/lib/wsrvLoader.ts",
    remotePatterns: [
      {
        protocol: "https",
        hostname: "cdn.lkqcorp.com",
      },
      {
        protocol: "https",
        hostname: "pypimages.azureedge.net",
      },
    ],
  },
};

const configWithSentry = withSentryConfig(config, {
  // For all available options, see:
  // https://www.npmjs.com/package/@sentry/webpack-plugin#options

  org: "whispchat",
  project: "junkyard-index",

  // Only print logs for uploading source maps in CI
  silent: !process.env.CI,

  // For all available options, see:
  // https://docs.sentry.io/platforms/javascript/guides/nextjs/manual-setup/

  // Upload a larger set of source maps for prettier stack traces (increases build time)
  widenClientFileUpload: true,

  // Server Sentry is off in previews (sentry.server.config.ts), so preview
  // maps serve only the rare browser error, which then arrives minified.
  // Skipping the upload saves about 25 s of every preview build.
  sourcemaps: { disable: process.env.VERCEL_ENV === "preview" },

  // Route browser requests to Sentry through a Next.js rewrite to circumvent ad-blockers.
  // This can increase your server load as well as your hosting bill.
  // Note: Check that the configured route will not match with your Next.js middleware, otherwise reporting of client-
  // side errors will fail.
  tunnelRoute: "/monitoring",

  webpack: {
    // Enables automatic instrumentation of Vercel Cron Monitors. (Does not yet work with App Router route handlers.)
    // See the following for more information:
    // https://docs.sentry.io/product/crons/
    // https://vercel.com/docs/cron-jobs
    automaticVercelMonitors: true,

    // Tree-shaking options for reducing bundle size
    treeshake: {
      // Automatically tree-shake Sentry logger statements to reduce bundle size
      removeDebugLogging: true,
    },
  },
});

export default withWorkflow(configWithSentry);
