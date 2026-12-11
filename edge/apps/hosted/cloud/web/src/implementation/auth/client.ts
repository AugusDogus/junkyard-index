import { createAuthClient } from "better-auth/client";
import { inferAdditionalFields } from "better-auth/client/plugins";
import { Schema } from "effect";

export const credentialClient = () =>
  createAuthClient({
    baseURL: window.location.origin,
    fetchOptions: { credentials: "same-origin", redirect: "error", referrerPolicy: "no-referrer" },
    plugins: [
      inferAdditionalFields({ user: { termsVersion: { type: "string", required: true } } }),
    ],
  });

const readiness = Schema.Struct({ ok: Schema.Boolean });

export async function accountAuthority(signal: AbortSignal) {
  const response = await fetch("/api/auth/ok", {
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    signal,
  });

  if (!response.ok) throw new Error("Account service unavailable");
  const data = Schema.decodeUnknownSync(readiness)(await response.json());

  return data.ok ? "active" : "handoff";
}
