import react from "@astrojs/react";
import { defineConfig } from "astro/config";
import { siteOrigin } from "./src/content/site-origin.ts";

export default defineConfig({
  site: siteOrigin,
  output: "static",
  integrations: [react()],
});
