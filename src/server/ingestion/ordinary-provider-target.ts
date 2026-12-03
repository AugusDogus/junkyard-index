import { fenixPageUrl } from "./fenix-parser";
import {
  FENIX_INVENTORY_URL,
  FENIX_ORIGIN,
  FENIX_YARD_CODES,
} from "./fenix-yard-metadata";
import {
  isWeberbrothersDonorUrl,
  weberbrothersListingPage,
} from "./weberbrothers-parser";
import {
  WEBERBROTHERS_ORIGIN,
  WEBERBROTHERS_YARD,
} from "./weberbrothers-yard-metadata";

export function ordinaryProviderTarget(
  source: string,
  origin: string,
  target: string,
  yard: string | undefined,
) {
  const url = URL.parse(target);
  if (
    !url ||
    url.href !== target ||
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.hash
  )
    return false;

  if (source === "weberbrothers")
    return (
      origin === WEBERBROTHERS_ORIGIN &&
      yard === WEBERBROTHERS_YARD.code &&
      (weberbrothersListingPage(target) !== null ||
        isWeberbrothersDonorUrl(target))
    );

  if (source === "fenix") {
    const order = url.searchParams.get("sort_direction");
    const page = url.searchParams.get("pg") ?? "";
    return (
      origin === FENIX_ORIGIN &&
      FENIX_YARD_CODES.some((code) => code === yard) &&
      (target === FENIX_INVENTORY_URL ||
        ((order === "ASC" || order === "DESC") &&
          /^[1-9]\d{0,2}$/.test(page) &&
          target === fenixPageUrl(order, Number(page))))
    );
  }

  return !url.search;
}
