import { Schema } from "effect";

const filename = /^[a-zA-Z0-9_.-]+-[a-zA-Z0-9_-]{8,}\.(?:js|css|woff2)$/u;

export const DashboardAssetName = Schema.String.check(Schema.isPattern(filename));

export function dashboardAssetKey(path: string) {
  const name = path.slice("/assets/".length);

  return path.startsWith("/assets/") && filename.test(name) ? "v1/assets/" + name : null;
}

export function dashboardAssetType(name: string) {
  if (name.endsWith(".js")) return "text/javascript";

  return name.endsWith(".css") ? "text/css" : "font/woff2";
}
