import {
  PontiacNameSchema,
  PontiacQuerySchema,
  PontiacYearSchema,
  pontiacSearchPath,
} from "./pontiac-catalog";
import { PONTIAC_ORIGIN, PONTIAC_YARD } from "./pontiac-yard-metadata";

export function pontiacDetailId(target: string) {
  const prefix = PONTIAC_ORIGIN + "/api/vehicles/";
  const id = Number(target.slice(prefix.length));
  return Number.isSafeInteger(id) && id > 0 && target === prefix + id
    ? id
    : null;
}

export function pontiacReceiptTarget(url: URL) {
  if (url.origin !== PONTIAC_ORIGIN) return false;
  if (url.pathname === "/api/vehicles/search/") {
    const query = PontiacQuerySchema.safeParse({
      make: url.searchParams.get("make"),
      model: url.searchParams.get("model"),
      year: Number(url.searchParams.get("year")),
    });
    return (
      query.success &&
      url.href === PONTIAC_ORIGIN + pontiacSearchPath(query.data)
    );
  }
  if (url.href !== PONTIAC_ORIGIN + url.pathname) return false;
  if (
    url.href === PONTIAC_YARD.websiteUrl ||
    url.pathname === "/api/vehicles/recent/105" ||
    url.pathname === "/api/vehicles/years" ||
    pontiacDetailId(url.href) !== null
  )
    return true;
  const match = /^\/api\/vehicles\/(make|model)\/(\d{4})(?:\/([^/]+))?$/.exec(
    url.pathname,
  );
  if (!match || !PontiacYearSchema.safeParse(Number(match[2])).success)
    return false;
  const make = match[3];
  if (match[1] === "make") return make === undefined;
  if (!make) return false;
  try {
    const decoded = decodeURIComponent(make);
    return (
      PontiacNameSchema.safeParse(decoded).success &&
      encodeURIComponent(decoded) === make
    );
  } catch {
    return false;
  }
}
