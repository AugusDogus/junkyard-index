import { Schema } from "effect";

const path =
  /^\/(?:assets\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*-[a-zA-Z0-9_-]{8,}|_astro\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*\.[a-zA-Z0-9_-]{8})\.(?:js|css|woff2)$/u;

export const SiteAssetPath = Schema.String.check(Schema.isPattern(path));
export const isSiteAssetPath = Schema.is(SiteAssetPath);

export function dashboardAssetKey(path: string) {
  return isSiteAssetPath(path) ? "v1" + path : null;
}

export function dashboardAssetType(name: string) {
  if (name.endsWith(".js")) return "text/javascript";

  return name.endsWith(".css") ? "text/css" : "font/woff2";
}
