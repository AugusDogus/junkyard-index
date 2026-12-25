import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/vite";
import react from "@astrojs/react";
import { defineConfig } from "astro/config";
import { siteOrigin } from "./src/content/site-origin.ts";

/** `client:near` hydrates the home page's map when it is near the screen. */
const hydrateNear = {
  name: "hydrate-near",
  hooks: {
    "astro:config:setup": ({ addClientDirective }) =>
      addClientDirective({
        name: "near",
        entrypoint: fileURLToPath(new URL("./src/components/map/hydrate-near.ts", import.meta.url)),
      }),
  },
};

/** The home page's yard list, beside the other content-hashed files. */
const homeYardsFile = {
  name: "home-yards-file",
  hooks: {
    "astro:config:setup": ({ injectRoute }) =>
      injectRoute({
        pattern: "/_astro/yards.[hash].js",
        entrypoint: new URL("./src/content/yards-file-route.ts", import.meta.url),
      }),
  },
};

export default defineConfig({
  site: siteOrigin,
  output: "static",
  vite: { plugins: [tailwind()] },
  integrations: [react(), hydrateNear, homeYardsFile],
});
