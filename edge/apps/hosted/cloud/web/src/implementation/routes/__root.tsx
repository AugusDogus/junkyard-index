import { PublicFooter, PublicHeader } from "@junkyard-index/marketing/public-navigation";
import { themeScript } from "@junkyard-index/marketing/theme";
import {
  createRootRoute,
  HeadContent,
  Outlet,
  Scripts,
  useRouterState,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import styles from "../../styles.css?url";

function Document({ children }: { readonly children: ReactNode }) {
  const location = useRouterState({ select: (state) => state.location });
  const query = new URLSearchParams(location.searchStr).toString();
  const returnPath = location.pathname + (query ? "?" + query : "");

  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <HeadContent />
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body className="flex min-h-dvh flex-col">
        <PublicHeader pathname={location.pathname} returnPath={returnPath} />
        <div id="main-content" tabIndex={-1} className="min-h-screen flex-1">
          {children}
        </div>
        <PublicFooter />
        <Scripts />
      </body>
    </html>
  );
}

export const Route = createRootRoute({
  head: () => ({ links: [{ rel: "stylesheet", href: styles }] }),
  shellComponent: Document,
  component: Outlet,
});
