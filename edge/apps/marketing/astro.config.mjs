import tailwind from "@tailwindcss/vite";
import react from "@astrojs/react";
import { defineConfig } from "astro/config";
import { siteOrigin } from "./src/content/site-origin.ts";

export default defineConfig({
  site: siteOrigin,
  output: "static",
  vite: { plugins: [tailwind()] },
  integrations: [react()],
});
