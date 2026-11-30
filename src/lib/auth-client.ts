"use client";

import {
  InferServerPlugin,
  inferAdditionalFields,
} from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import { type auth } from "~/lib/auth";

export const authClient = createAuthClient({
  // Not `~/env`: validating it here would ship zod (about 68 KB) to every
  // page that shows the header. The server validates the same variable.
  baseURL:
    typeof window !== "undefined"
      ? window.location.origin
      : process.env.NEXT_PUBLIC_APP_URL,
  plugins: [
    // Polar's server endpoints, such as `customer.portal()`, typed from the
    // server plugin. Not `polarClient()`: it bundles Polar's embedded
    // checkout (36 KB) into every page that signs in, and checkout here is a
    // same-tab redirect to Polar.
    InferServerPlugin<typeof auth, "polar">(),
    inferAdditionalFields<typeof auth>(),
  ],
});

export const { useSession, signIn, signUp, signOut } = authClient;
