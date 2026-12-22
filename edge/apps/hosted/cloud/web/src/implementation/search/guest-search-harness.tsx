import { RegistryContext, scheduleTask } from "@effect/atom-react";
import { RouterSearch } from "@junkyard-index/search/url";
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { AtomRegistry } from "effect/reactivity";
import { createRoot } from "react-dom/client";
import { GuestSearch } from "./guest-search.tsx";

interface TearMountCtx {
  readonly urls: Readonly<Record<string, string>>;
  readonly bug: string | null;
}

declare global {
  interface Window {
    __TEAR_MOUNT_CTX__?: TearMountCtx;
    __TEAR_HISTORY__?: {
      back(): void;
      forward(): void;
      getIndex(): number;
      getLength(): number;
      getHref(): string;
    };
  }
}

const root = document.getElementById("root");
const ctx = window.__TEAR_MOUNT_CTX__ ?? { urls: {}, bug: null };
const searchBase = ctx.urls["search"] ?? "";
const nativeFetch = window.fetch.bind(window);

window.fetch = Object.assign(
  (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = input instanceof Request ? input.url : String(input);

    if (raw === "/api/dashboard/search" || raw.startsWith("/api/dashboard/search?")) {
      return nativeFetch(searchBase + raw, init);
    }

    if (raw.startsWith("/api/dashboard/search-filters")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            makes: ["HONDA", "SUBARU", "FORD"],
            colors: ["Blue"],
            states: ["NC"],
            yards: ["LKQ Greensboro"],
            sources: ["pyp"],
            drivetrains: ["FWD"],
            transmissions: ["Automatic"],
            engines: ["2.0L I4"],
            trims: ["EX"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }

    if (raw.startsWith("/api/dashboard/saved-searches")) {
      return Promise.resolve(
        new Response(JSON.stringify({ message: "Sign in required." }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
      );
    }

    if (raw.startsWith("/api/bounties/nearby")) {
      return Promise.resolve(
        new Response(JSON.stringify({ count: 0, maxBountyCents: 0, bounties: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }

    return Promise.resolve(new Response(null, { status: 204 }));
  },
  { preconnect: window.fetch.preconnect },
);

if (root) {
  const registry = AtomRegistry.make({ scheduleTask, defaultIdleTTL: 400 });
  const history = createMemoryHistory({ initialEntries: ["/search"] });

  window.__TEAR_HISTORY__ = {
    back: () => history.back(),
    forward: () => history.forward(),
    getIndex: () => history.location.state.__TSR_index ?? 0,
    getLength: () => history.length,
    getHref: () => history.location.href,
  };

  const rootRoute = createRootRoute({
    component: () => <Outlet />,
  });

  const searchRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/search",
    component: () => (
      <GuestSearch
        initialLocation={{ mode: "zip", zipCode: "27401", lat: 36.0726, lng: -79.792 }}
      />
    ),
  });

  const routeTree = rootRoute.addChildren([searchRoute]);

  const router = createRouter({
    routeTree,
    history,
    parseSearch: RouterSearch.parse,
    stringifySearch: RouterSearch.stringify,
    Wrap: ({ children }) => (
      <RegistryContext.Provider value={registry}>{children}</RegistryContext.Provider>
    ),
  });

  createRoot(root).render(<RouterProvider router={router} />);
}
