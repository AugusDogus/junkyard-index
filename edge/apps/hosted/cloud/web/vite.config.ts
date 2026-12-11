import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

import type { PluginOption } from "vite";

// Start records local source paths in its route manifest. Ship paths relative to the app.
function relativeRouteFiles(): PluginOption {
  let root: string;

  return {
    name: "junkyard-index-relative-route-files",
    enforce: "post",
    configResolved(config) {
      root = config.root + "/";
    },
    transform(code, id) {
      return id.includes("tanstack-start-manifest:v") ? code.replaceAll(root, "") : undefined;
    },
  };
}

export default defineConfig(({ command }) => ({
  plugins: [
    tanstackStart({
      srcDirectory: "src",
      router: {
        routesDirectory: "implementation/routes",
        generatedRouteTree: "implementation/routeTree.gen.ts",
        entry: "implementation/router.tsx",
      },
      client: { entry: "client.tsx" },
      server: { entry: "server.ts", build: { inlineCss: true } },
    }),
    relativeRouteFiles(),
    react(),
    tailwindcss(),
  ],
  // A single stylesheet keeps hydration from fetching the CSS already in the search document.
  build: { cssCodeSplit: false },
  environments: {
    ssr: {
      resolve:
        command === "build"
          ? {
              noExternal: true,
              conditions: ["workerd", "worker", "module", "import", "default"],
              external: ["effect"],
            }
          : { external: ["effect"] },
    },
  },
  server: { host: "127.0.0.1", port: Number(process.env.PORT ?? 4412), strictPort: true },
}));
