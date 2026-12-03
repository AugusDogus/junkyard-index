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
