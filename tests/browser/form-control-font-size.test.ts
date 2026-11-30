import { afterAll, beforeAll, expect, test } from "bun:test";
import tailwind from "@tailwindcss/postcss";
import postcss from "postcss";
import type { Browser, BrowserContextOptions } from "playwright-core";
import { createElement, createRef, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AdvancedEditor } from "~/components/search/editor/AdvancedEditor";
import { BuilderEdits } from "~/components/search/editor/BuilderEdits";
import { SearchField } from "~/components/search/SearchField";
import { SearchScopeFilters } from "~/components/search/SearchScopeFilters";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { closePage, createPage, launchBrowser } from "./browser-page";

let browser: Browser;
let stylesheet: string;

const noop = () => undefined;

// iOS Safari zooms the page when a focused form control's text is under 16px.
const markup = renderToStaticMarkup(
  createElement(
    Fragment,
    null,
    createElement(Input, { id: "input" }),
    createElement(Textarea, { id: "textarea" }),
    createElement(SearchField, { id: "search-field" }),
    createElement(SearchScopeFilters, {
      arrivalWindow: undefined,
      onArrivalWindowChange: noop,
      locationLabel: "Dallas, TX",
      onChooseLocation: noop,
      radiusMiles: null,
      onRadiusChange: noop,
      yardTypes: [],
      onYardTypesChange: noop,
      onEditExpression: noop,
    }),
    createElement(
      "div",
      { className: "se-workspace" },
      createElement(
        BuilderEdits,
        { value: { pending: 0, setPending: noop } },
        createElement(AdvancedEditor, {
          id: "editor-expression",
          expression: "make:Honda",
          inputRef: createRef<HTMLTextAreaElement>(),
          onTextChange: noop,
          onExpressionChange: noop,
        }),
      ),
    ),
  ),
);

beforeAll(async () => {
  const globals = await postcss([tailwind()]).process(
    await Bun.file("src/styles/globals.css").text(),
    { from: "src/styles/globals.css" },
  );
  stylesheet = `${globals.css}\n${await Bun.file("src/components/search/editor/editor.css").text()}`;
  browser = await launchBrowser();
}, 30_000);

afterAll(async () => {
  await browser?.close();
});

async function fontSizes(options: BrowserContextOptions) {
  const page = await createPage(browser, options);
  try {
    await page.setContent(
      `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${stylesheet}</style></head><body>${markup}</body></html>`,
    );
    return await page.evaluate(() => ({
      coarse: matchMedia("(pointer: coarse)").matches,
      sizes: Object.fromEntries(
        Array.from(
          document.querySelectorAll<HTMLElement>(
            "input:not([type=hidden]):not([type=checkbox]):not([type=radio]), select, textarea",
          ),
          (element) => [element.id, getComputedStyle(element).fontSize],
        ),
      ),
    }));
  } finally {
    await closePage(page);
  }
}

const controls = [
  "input",
  "textarea",
  "search-field",
  "search-distance-radius",
  "editor-expression",
];

const touchDevices: [string, BrowserContextOptions][] = [
  ["phone portrait", { viewport: { width: 390, height: 844 } }],
  ["phone landscape", { viewport: { width: 844, height: 390 } }],
  ["iPad", { viewport: { width: 1024, height: 1366 } }],
];

for (const [name, options] of touchDevices) {
  test(`form controls render at 16px on a touch ${name} so Safari does not zoom on focus`, async () => {
    const result = await fontSizes({
      ...options,
      isMobile: true,
      hasTouch: true,
    });
    expect(result.coarse).toBe(true);
    expect(result.sizes).toEqual(
      Object.fromEntries(controls.map((id) => [id, "16px"])),
    );
  });
}

test("form controls keep their compact 14px text on a desktop pointer", async () => {
  const result = await fontSizes({ viewport: { width: 1440, height: 900 } });
  expect(result.coarse).toBe(false);
  expect(result.sizes).toEqual({
    input: "14px",
    textarea: "14px",
    "search-field": "16px",
    "search-distance-radius": "14px",
    "editor-expression": "14px",
  });
});
