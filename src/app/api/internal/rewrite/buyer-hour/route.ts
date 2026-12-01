import { exportSearchHour, sourceHourRoles } from "~/server/search-hour-export";

export const maxDuration = 60;
export const dynamic = "force-dynamic";
export function POST(request: Request) {
  return exportSearchHour(
    request,
    "buyer",
    sourceHourRoles("buyer"),
    async (token) =>
      (await import("~/server/search-hour-readers")).connectSearchHour(token),
  );
}
