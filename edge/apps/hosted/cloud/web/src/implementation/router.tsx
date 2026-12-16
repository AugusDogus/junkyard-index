/// <reference types="vite/client" />
import { RegistryContext, scheduleTask } from "@effect/atom-react";
import { RouterSearch } from "@junkyard-index/search/url";
import { createRouter } from "@tanstack/react-router";
import { AtomRegistry } from "effect/reactivity";
import { routeTree } from "./routeTree.gen.ts";

export const getRouter = () => {
  const registry = AtomRegistry.make(
    import.meta.env.SSR ? {} : { scheduleTask, defaultIdleTTL: 400 },
  );

  return createRouter({
    routeTree,
    parseSearch: RouterSearch.parse,
    stringifySearch: RouterSearch.stringify,
    scrollRestoration: true,
    defaultPreload: "intent",
    defaultPreloadStaleTime: 30_000,
    Wrap: ({ children }) => (
      <RegistryContext.Provider value={registry}>{children}</RegistryContext.Provider>
    ),
  });
};

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
