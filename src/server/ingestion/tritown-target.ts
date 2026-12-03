import { TRITOWN_ORIGIN } from "./tritown-yard-metadata";

export const TRITOWN_MAX_PAGES = 2_000;

export function tritownPagePath(page: number, nonce: string) {
  return (
    "/?" +
    new URLSearchParams({
      "wpcm-ajax": "get_vehicle_results",
      nonce,
      page: String(page),
      sort: "power_kw-asc",
    })
  );
}

/** The ordinary chunk reads the yard directory once before its numbered pages. */
export function tritownTarget(target: string): "directory" | number | null {
  if (target === TRITOWN_ORIGIN + "/cars/") return "directory";
  const url = URL.parse(target);
  if (!url || url.origin !== TRITOWN_ORIGIN) return null;
  const nonce = url.searchParams.get("nonce");
  const page = Number(url.searchParams.get("page"));
  if (
    !nonce ||
    !/^[a-f0-9]{10}$/.test(nonce) ||
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > TRITOWN_MAX_PAGES ||
    target !== TRITOWN_ORIGIN + tritownPagePath(page, nonce)
  )
    return null;
  return page;
}
