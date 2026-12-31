import { createEnv } from "@t3-oss/env-nextjs";
import { z } from "zod";

/** The variables the crawler reads through `env`, including those runtime.ts
 * hands to the Boat reader. Other settings come from `process.env` where they
 * are used. The container and the HTTP Worker set
 * SKIP_ENV_VALIDATION. */
export const env = createEnv({
  server: {
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    TURSO_DATABASE_URL: z.string().url(),
    TURSO_AUTH_TOKEN: z.string(),
    BETTERSTACK_HEARTBEAT_URL: z.string().url().optional(),
    // Hyperbrowser (remote browser for protected provider ingestion)
    HYPERBROWSER_API_KEY: z.string(),
    // Kernel (remote browser for sources that browser-providers.ts assigns to
    // it). Optional: a source assigned to Kernel fails its browser opens with a
    // clear error while it is unset.
    KERNEL_API_KEY: z.string().optional(),
    // Browser Use, the backup for a URG yard whose check does not clear in
    // Kernel. Optional: without it such a yard gets a new Kernel browser.
    BROWSER_USE_API_KEY: z.string().optional(),
    // Strictly opt-in per-request residential HTTP proxy URL used only by
    // connectors that explicitly pass it to fetch(url, { proxy }). Never set
    // as a global HTTPS_PROXY/HTTP_PROXY environment variable.
    INGESTION_PROXY_URL: z.string().url().optional(),
    // The Boat machine that reads Cloudflare-challenged URG yards
    // (src/server/ingestion/boat-reader.ts). Optional: those yards fail their
    // reads, keeping prior inventory, while any of the three is unset.
    BOAT_API_KEY: z.string().optional(),
    BOAT_READER_SANDBOX_ID: z.string().startsWith("bx_").optional(),
    BOAT_READER_TOKEN: z.string().min(32).optional(),
    // Vercel Blob (private store for staged ingestion snapshot chunks)
    BLOB_READ_WRITE_TOKEN: z.string(),
  },
  client: {
    NEXT_PUBLIC_APP_URL: z.string().url(),
  },
  runtimeEnv: {
    NODE_ENV: process.env.NODE_ENV,
    TURSO_DATABASE_URL: process.env.TURSO_DATABASE_URL,
    TURSO_AUTH_TOKEN: process.env.TURSO_AUTH_TOKEN,
    BETTERSTACK_HEARTBEAT_URL: process.env.BETTERSTACK_HEARTBEAT_URL,
    HYPERBROWSER_API_KEY: process.env.HYPERBROWSER_API_KEY,
    KERNEL_API_KEY: process.env.KERNEL_API_KEY,
    BROWSER_USE_API_KEY: process.env.BROWSER_USE_API_KEY,
    INGESTION_PROXY_URL: process.env.INGESTION_PROXY_URL,
    BOAT_API_KEY: process.env.BOAT_API_KEY,
    BOAT_READER_SANDBOX_ID: process.env.BOAT_READER_SANDBOX_ID,
    BOAT_READER_TOKEN: process.env.BOAT_READER_TOKEN,
    BLOB_READ_WRITE_TOKEN: process.env.BLOB_READ_WRITE_TOKEN,
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
  },
  skipValidation: !!process.env.SKIP_ENV_VALIDATION,
  // An empty string counts as unset.
  emptyStringAsUndefined: true,
});
