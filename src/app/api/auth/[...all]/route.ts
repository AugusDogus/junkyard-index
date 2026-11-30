import { auth } from "~/lib/auth";
import { env } from "~/env";
import { toNextJsHandler } from "better-auth/next-js";

const handlers = toNextJsHandler(auth);
export const GET = handlers.GET;

export async function POST(request: Request) {
  const generation = env.POLAR_INGRESS_GENERATION;
  if (
    generation &&
    new URL(request.url).pathname === "/api/auth/polar/webhooks"
  ) {
    const { receiveLegacyWebhook } =
      await import("~/server/billing/polar-ingress-runtime");
    return receiveLegacyWebhook(request, generation);
  }
  return handlers.POST(request);
}
