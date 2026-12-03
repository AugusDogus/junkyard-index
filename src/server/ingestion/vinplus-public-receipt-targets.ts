import {
  JOLIET_ANALYTICS_URL,
  JOLIET_CONFIG_URL,
  JOLIET_CONTACT_URL,
  JOLIET_INVENTORY_URL,
  JOLIET_ORIGIN,
  JOLIET_SEARCH_URL,
} from "./joliet-yard-metadata";
import { PICKERS_SEARCH_URL, PICKERS_SITES } from "./pickers-yard-metadata";
import {
  PIPES_CONFIG_URL,
  PIPES_DIRECTIONS_URL,
  PIPES_INVENTORY_URL,
  PIPES_ORIGIN,
  PIPES_SEARCH_URL,
} from "./pipes-yard-metadata";
import {
  UWRENCH_ANALYTICS_URL,
  UWRENCH_CONFIG_URL,
  UWRENCH_INVENTORY_URL,
  UWRENCH_ORIGIN,
  UWRENCH_SEARCH_URL,
} from "./uwrench-yard-metadata";

const routes = new Map<string, ReadonlyMap<string, "page" | "guard">>([
  [
    "joliet",
    new Map([
      ["GET " + JOLIET_ORIGIN + "/", "guard"],
      ["GET " + JOLIET_CONTACT_URL, "guard"],
      ["GET " + JOLIET_INVENTORY_URL, "guard"],
      ["GET " + JOLIET_CONFIG_URL, "guard"],
      ["GET " + JOLIET_ANALYTICS_URL, "guard"],
      ["POST " + JOLIET_SEARCH_URL, "page"],
    ]),
  ],
  [
    "uwrench",
    new Map([
      ["GET " + UWRENCH_ORIGIN + "/", "guard"],
      ["GET " + UWRENCH_INVENTORY_URL, "guard"],
      ["GET " + UWRENCH_CONFIG_URL, "guard"],
      ["GET " + UWRENCH_ANALYTICS_URL, "guard"],
      ["POST " + UWRENCH_SEARCH_URL, "page"],
    ]),
  ],
  [
    "pipes",
    new Map([
      ["GET " + PIPES_ORIGIN + "/", "page"],
      ["GET " + PIPES_DIRECTIONS_URL, "page"],
      ["GET " + PIPES_CONFIG_URL, "page"],
      ["POST " + PIPES_INVENTORY_URL, "page"],
      ["POST " + PIPES_SEARCH_URL, "page"],
    ]),
  ],
  [
    "pickers",
    new Map([
      ["POST " + PICKERS_SEARCH_URL, "page"],
      ...Object.values(PICKERS_SITES).flatMap(
        (site) =>
          [
            ["GET " + site.origin + "/", "guard"],
            ["GET " + site.appUrl, "guard"],
            ["GET " + site.configUrl, "guard"],
            ["GET " + site.origin + "/Home/Inventory", "guard"],
            ["POST " + site.origin + "/Home/Inventory", "page"],
          ] as const,
      ),
    ]),
  ],
]);

export function ordinaryReceiptTarget(
  source: string,
  origin: string,
  target: string,
  method: "GET" | "POST",
) {
  const allowed = routes.get(source);
  if (allowed) return allowed.get(method + " " + target);
  const url = URL.parse(target);
  return url?.href === target &&
    url.origin === origin &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
    ? "page"
    : undefined;
}

export function vinplusPublicReceiptSource(source: string) {
  return routes.has(source);
}
