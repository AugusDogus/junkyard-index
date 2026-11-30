import { expect, test } from "bun:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { YardMap } from "./YardMap";

const router = {
  back() {},
  forward() {},
  refresh() {},
  hmrRefresh() {},
  push() {},
  replace() {},
  async prefetch() {},
};

test("the yard filter turns off iOS autocorrect and spellcheck for yard and city names", () => {
  const html = renderToStaticMarkup(
    <AppRouterContext.Provider value={router}>
      <YardMap yards={[]} vehicleCount={0} layout="home" />
    </AppRouterContext.Provider>,
  );
  const filter = /<input[^>]*id="yard-filter"[^>]*>/.exec(html)?.[0];
  expect(filter).toContain('autoCorrect="off"');
  expect(filter).toContain('spellCheck="false"');
});
