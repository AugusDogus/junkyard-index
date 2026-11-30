import { exportSearchHour } from "~/server/search-hour-export";

export const maxDuration = 60;
export const dynamic = "force-dynamic";
export function POST(request: Request) {
  return exportSearchHour(
    request,
    "ssr",
    process.env.VERCEL_ENV === "production"
      ? process.env.SSR_HOUR_EXPORT_TOKEN_SHA256
      : undefined,
    async (token) =>
      (await import("~/server/search-hour-readers")).connectSearchHour(token),
  );
}
