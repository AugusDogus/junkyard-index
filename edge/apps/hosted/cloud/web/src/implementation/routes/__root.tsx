import { brandFontUrls } from "@junkyard-index/marketing/font-preloads";
import { Experiments, type ExperimentAssignments } from "@junkyard-index/marketing/experiments";
import {
  PartsAffiliate,
  type PartsAffiliateConfig,
} from "@junkyard-index/marketing/parts-affiliate";
import {
  decodeHeaderSlot,
  readAccountHintCookie,
  type InitialAccountSlot,
} from "@junkyard-index/marketing/header-account";
import { PublicFooter, PublicHeader } from "@junkyard-index/marketing/public-navigation";
import { themeScript } from "@junkyard-index/marketing/theme";
import {
  createRootRoute,
  HeadContent,
  Outlet,
  Scripts,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import { createIsomorphicFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";
import type { ReactNode } from "react";
import { ExperimentsProvider } from "../experiments.tsx";
import "../../styles.css";

interface RootLoaderData {
  readonly initialAccount: InitialAccountSlot;
  readonly initialExperiments: ExperimentAssignments;
  readonly initialAffiliate: PartsAffiliateConfig;
}

const resolveInitialAccount = createIsomorphicFn()
  .server((): InitialAccountSlot => decodeHeaderSlot(getRequestHeader("x-jyi-account-hint")))
  .client((): InitialAccountSlot => {
    const hinted = readAccountHintCookie();

    return hinted ? { state: "account", account: hinted } : { state: "guest" };
  });

const resolveInitialExperiments = createIsomorphicFn()
  .server((): ExperimentAssignments =>
    Experiments.decodeHeader(getRequestHeader("x-jyi-experiments")),
  )
  .client((): ExperimentAssignments => Experiments.readDocumentAssignments());

const resolveInitialAffiliate = createIsomorphicFn()
  .server((): PartsAffiliateConfig =>
    PartsAffiliate.decodeHeader(getRequestHeader("x-jyi-affiliate")),
  )
  .client((): PartsAffiliateConfig => PartsAffiliate.readDocumentConfig());

function Document({ children }: { readonly children: ReactNode }) {
  const router = useRouter();
  const location = useRouterState({ select: (state) => state.location });
  const { initialAccount, initialExperiments, initialAffiliate } = Route.useLoaderData();
  const query = new URLSearchParams(location.searchStr).toString();
  const returnPath = location.pathname + (query ? "?" + query : "");
  const experimentsJson = JSON.stringify(initialExperiments).replaceAll("<", "\\u003c");
  const affiliateJson = JSON.stringify(initialAffiliate).replaceAll("<", "\\u003c");

  const isStandaloneShell =
    location.pathname.startsWith("/yard-preview/") ||
    location.pathname === "/yard-os" ||
    location.pathname.startsWith("/yard-os/");

  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <HeadContent />
        <script
          id="jyi-experiments"
          type="application/json"
          dangerouslySetInnerHTML={{ __html: experimentsJson }}
        />
        <script
          id="jyi-affiliate"
          type="application/json"
          dangerouslySetInnerHTML={{ __html: affiliateJson }}
        />
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body className="flex min-h-dvh flex-col">
        <ExperimentsProvider value={initialExperiments} affiliate={initialAffiliate}>
          {!isStandaloneShell && (
            <PublicHeader
              pathname={location.pathname}
              returnPath={location.pathname.startsWith("/auth/") ? null : returnPath}
              initialAccount={initialAccount}
              onInternalIntent={(href) => {
                void router.preloadRoute({ to: href });
              }}
              onInternalNavigate={(href) => {
                void router.navigate({ href });
              }}
            />
          )}
          <div id="main-content" tabIndex={-1} className="min-h-dvh flex-1">
            {children}
          </div>
          {!isStandaloneShell && <PublicFooter />}
        </ExperimentsProvider>
        <Scripts />
      </body>
    </html>
  );
}

export const Route = createRootRoute({
  loader: (): RootLoaderData => ({
    initialAccount: resolveInitialAccount(),
    initialExperiments: resolveInitialExperiments(),
    initialAffiliate: resolveInitialAffiliate(),
  }),
  head: () => ({
    links: [
      ...brandFontUrls.map((href) => ({
        rel: "preload",
        as: "font",
        type: "font/woff2",
        crossOrigin: "anonymous" as const,
        href,
      })),
      { rel: "icon", href: "/favicon.svg", type: "image/svg+xml" },
      { rel: "icon", href: "/icon.png", type: "image/png", sizes: "48x48" },
      { rel: "apple-touch-icon", href: "/apple-icon.png", type: "image/png", sizes: "180x180" },
    ],
  }),
  shellComponent: Document,
  component: Outlet,
});
