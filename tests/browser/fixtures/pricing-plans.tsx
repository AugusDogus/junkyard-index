import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { Suspense } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToReadableStream } from "react-dom/server";
import { PricingPlansSection } from "~/components/marketing/PricingPlansSection";

const router = {
  back() {},
  forward() {},
  refresh() {},
  hmrRefresh() {},
  push() {},
  replace() {},
  async prefetch() {},
};

// As on /pricing, which the CDN serves to every visitor.
function Fixture() {
  return (
    <AppRouterContext.Provider value={router}>
      <Suspense>
        <PricingPlansSection initialViewer="unknown" />
      </Suspense>
    </AppRouterContext.Provider>
  );
}

if (typeof document === "undefined") {
  const stream = await renderToReadableStream(<Fixture />);
  await stream.allReady;
  console.log(await new Response(stream).text());
} else {
  const root = document.querySelector("#root");
  if (root) hydrateRoot(root, <Fixture />);
}
