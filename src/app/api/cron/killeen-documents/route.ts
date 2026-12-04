import { env } from "~/env";
import { refreshKilleenSlice } from "~/server/killeen-slice";
import { hasValidCronAuthorization } from "~/server/workflows/cron-authorization";

export async function GET(request: Request) {
  if (
    !hasValidCronAuthorization(
      request.headers.get("authorization"),
      env.CRON_SECRET,
    )
  )
    return new Response(null, { status: 401 });

  try {
    const outcome = await refreshKilleenSlice();
    return new Response(null, {
      status: outcome === "unavailable" ? 503 : 204,
    });
  } catch {
    return new Response(null, { status: 503 });
  }
}
