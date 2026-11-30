import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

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
      server: { entry: "server.ts" },
    }),
    react(),
  ],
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
