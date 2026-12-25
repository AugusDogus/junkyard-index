import {
  assert,
  choice,
  expect,
  reply,
  test,
  type Choice,
  type OpenCall,
  type ReplyPart,
} from "@anomaly/tear/mbt";
import { browser, wrapComponentInitScript } from "@anomaly/tear-browser";
import type { SearchCard } from "@junkyard-index/inventory/search-card";
import { Schema } from "effect";
import { fileURLToPath } from "node:url";
import type { BuyerPage } from "./guest-page.ts";

type ViewerTier = "guest" | "lite" | "full";

type QueryWord = "Honda" | "Subaru" | "Ford";

type SortKind = "newest" | "distance";

type UiAction =
  | { readonly kind: "type"; readonly text: QueryWord }
  | { readonly kind: "enter" }
  | { readonly kind: "clear_input" }
  | { readonly kind: "open_sort" }
  | { readonly kind: "pick_sort"; readonly sort: SortKind }
  | { readonly kind: "open_filters" }
  | { readonly kind: "open_radius" }
  | { readonly kind: "pick_radius_100" }
  | { readonly kind: "click_empty_clear" }
  | { readonly kind: "load_more" }
  | { readonly kind: "back" }
  | { readonly kind: "forward" }
  | { readonly kind: "switch_viewer"; readonly viewer: ViewerTier };

type Act =
  | { readonly ui: UiAction }
  | { readonly search: { readonly call: string; readonly part: ReplyPart } }
  | { readonly env: { readonly kind: "advance"; readonly by: { readonly ms: number } } };

const SnapSchema = Schema.Struct({
  href: Schema.String,
  q: Schema.String,
  sort: Schema.String,
  radius: Schema.String,
  inputValue: Schema.String,
  heading: Schema.String,
  cardTitles: Schema.Array(Schema.String),
  hasClearInput: Schema.Boolean,
  hasEmptyClear: Schema.Boolean,
  hasLoadMore: Schema.Boolean,
  hasSortOptions: Schema.Boolean,
  hasRadiusOptions: Schema.Boolean,
  hasDistanceTrigger: Schema.Boolean,
  updating: Schema.Boolean,
  historyIndex: Schema.Number,
  historyLength: Schema.Number,
});

type Snap = typeof SnapSchema.Type;

const decodeSnap = Schema.decodeUnknownSync(SnapSchema);

interface Ref {
  viewer: ViewerTier;
  typingPending: boolean;
  clearedEmptyFilters: boolean;
  respondedQueries: Record<
    string,
    { readonly viewer: ViewerTier; readonly nbHits: number; readonly tag: string }
  >;
}

async function buildHarnessFiles(): Promise<Record<string, string | Uint8Array>> {
  const entryPath = fileURLToPath(new URL("./guest-search-harness.tsx", import.meta.url));

  const built = await Bun.build({
    entrypoints: [entryPath],
    target: "browser",
    format: "esm",
    plugins: [
      {
        name: "stub-tanstack-start-server",
        setup(build) {
          build.onResolve({ filter: /^@tanstack\/react-start(\/server)?$/u }, (args) => ({
            path: args.path,
            namespace: "stub-start",
          }));
          build.onLoad({ filter: /.*/u, namespace: "stub-start" }, () => ({
            contents:
              "export function createIsomorphicFn() { const chain = { server() { return chain; }, client(fn) { return fn; } }; return chain; } export function getGlobalStartContext() { return null; } export function getRequestHeader() { return undefined; }",
            loader: "js",
          }));
        },
      },
    ],
  });

  if (!built.success) {
    throw new Error(
      `Failed to bundle guest-search harness: ${built.logs.map((l) => l.message).join("; ")}`,
    );
  }

  const files: Record<string, string | Uint8Array> = {};
  let jsFile = "app.js";
  let cssTag = "";

  for (const artifact of built.outputs) {
    const name = artifact.path.replace(/^.*\//u, "");
    const bytes = new Uint8Array(await artifact.arrayBuffer());

    if (artifact.kind === "entry-point" || name.endsWith(".js")) {
      jsFile = name;
      files[name] = bytes;
    } else if (name.endsWith(".css")) {
      files[name] = bytes;
      cssTag += `<link rel="stylesheet" href="/${name}" />`;
    } else {
      files[name] = bytes;
    }
  }

  files["index.html"] =
    `<!doctype html><html><head><meta charset="utf-8" />${cssTag}</head><body><div id="root"></div><script type="module" src="/${jsFile}"></script></body></html>`;

  return files;
}

const harnessFiles = await buildHarnessFiles();

function parseCallParams(call: OpenCall) {
  const url = new URL(call.path, "http://search.tear.test");
  const sp = url.searchParams;
  const page = Number(sp.get("page") ?? "0");
  const base = new URLSearchParams(sp);
  base.delete("page");
  const baseStr = base.toString();

  return {
    searchStr: baseStr ? "?" + baseStr : "",
    q: sp.get("q") ?? "",
    sort: sp.get("sort") ?? "newest",
    radius: sp.get("radius") ?? "",
    page,
  };
}

function expectedMeta(q: string, sort: string, radius: string) {
  // Ford + radius=100 returns 0 hits so the empty-results "Clear filters" action is exercised.
  if (q === "Ford" && radius === "100") {
    return { nbHits: 0, make: "FORD", tag: `FORD-${sort}-R100` };
  }

  const tag = `${q || "ALL"}-${sort}-${radius ? "R" + radius : "ANY"}`;

  if (q === "Honda") return { nbHits: 30, make: "HONDA", tag };

  if (q === "Subaru") return { nbHits: 5, make: "SUBARU", tag };

  if (q === "Ford") return { nbHits: 12, make: "FORD", tag };

  return { nbHits: 14, make: "TOYOTA", tag };
}

function makeCard(index: number, make: string, tag: string): SearchCard {
  const num = String(index + 1).padStart(4, "0");

  return {
    objectID: `${tag}-${num}`,
    source: "pyp",
    vin: `1HGCM82633A${String(100000 + index).slice(-6)}`,
    year: 2016,
    make,
    model: tag,
    sourceModel: tag,
    color: "Blue",
    trim: "EX",
    transmission: "Automatic",
    engine: "2.0L I4",
    imageUrl: null,
    stockNumber: num,
    detailsUrl: null,
    locationCode: "greensboro",
    locationName: "LKQ Greensboro",
    locationCity: "Greensboro",
    stateAbbr: "NC",
    section: "B",
    row: "10",
    space: null,
    missingSinceAt: null,
    isMissing: false,
    arrivalDate: { kind: "yard", date: "2026-12-20T00:00:00.000Z" },
    _geoloc: { lat: 36.0726, lng: -79.792 },
  };
}

function buildSearchPage(call: OpenCall, viewer: ViewerTier): BuyerPage {
  const info = parseCallParams(call);
  const meta = expectedMeta(info.q, info.sort, info.radius);
  const start = info.page * 24;
  const count = Math.min(24, Math.max(0, meta.nbHits - start));
  const hits: SearchCard[] = [];

  for (let i = 0; i < count; i += 1) {
    hits.push(makeCard(start + i, meta.make, meta.tag));
  }

  return {
    viewer,
    nbHits: meta.nbHits,
    extraFullServiceCount: 0,
    hits,
  };
}

declare global {
  interface Window {
    __TEAR_HISTORY__?: {
      back(): void;
      forward(): void;
      getIndex(): number;
      getLength(): number;
      getHref(): string;
    };
  }
}

const uiHost = browser<void, UiAction, Snap>({
  files: harnessFiles,
  spa: true,
  url: "/search",
  viewport: { width: 1280, height: 800 },
  initScript: wrapComponentInitScript(),
  act: async (page, action) => {
    if (action.kind === "switch_viewer") return;

    if (action.kind === "type") {
      await page.fill("#guest-search-input", action.text);

      return;
    }

    if (action.kind === "enter") {
      await page.press("#guest-search-input", "Enter");

      return;
    }

    if (action.kind === "clear_input") {
      const btn = page.locator(".guest-search-clear");

      if ((await btn.count()) > 0) await btn.click({ force: true });

      return;
    }

    if (action.kind === "open_sort") {
      await page.locator(".guest-sort-trigger").focus();
      await page.keyboard.press("Enter");

      return;
    }

    if (action.kind === "pick_sort") {
      await page.keyboard.press(action.sort === "distance" ? "End" : "Home");
      await page.keyboard.press("Enter");

      return;
    }

    if (action.kind === "open_filters") {
      const btn = page.locator(".guest-actions button", { hasText: "Filters" });

      if ((await btn.count()) > 0) {
        await btn.first().evaluate((el) => el.scrollIntoView({ block: "center" }));
        await btn.first().click({ force: true });
      }

      return;
    }

    if (action.kind === "open_radius") {
      const trigger = page.locator(".guest-distance button").first();

      if ((await trigger.count()) > 0) {
        await trigger.focus();
        await page.keyboard.press("Enter");
      }

      return;
    }

    if (action.kind === "pick_radius_100") {
      await page.keyboard.press("Home");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");

      return;
    }

    if (action.kind === "click_empty_clear") {
      const btn = page.locator(".guest-results-empty button", { hasText: "Clear filters" });

      if ((await btn.count()) > 0) {
        await btn.first().evaluate((el) => el.scrollIntoView({ block: "center" }));
        await btn.first().click({ force: true });
      }

      return;
    }

    if (action.kind === "load_more") {
      const btn = page.locator(".guest-load-more");

      if ((await btn.count()) > 0) {
        await btn.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await btn.click({ force: true });
      }

      return;
    }

    if (action.kind === "back") {
      await page.evaluate(() => window.__TEAR_HISTORY__?.back());

      return;
    }

    await page.evaluate(() => window.__TEAR_HISTORY__?.forward());
  },
  observe: (page) =>
    page.evaluate((): Snap => {
      const href = window.__TEAR_HISTORY__?.getHref() ?? "/search";
      const url = new URL(href, "http://ui.tear.localhost");
      const sp = url.searchParams;
      const input = document.getElementById("guest-search-input");
      const inputValue = input instanceof HTMLInputElement ? input.value : "";

      const headingEl =
        document.querySelector(".guest-results-header h2") ??
        document.querySelector(".guest-results-empty h2");

      const cardTitles = Array.from(document.querySelectorAll(".guest-card h3")).map(
        (el) => el.textContent?.trim() ?? "",
      );

      return {
        href,
        q: sp.get("q") ?? "",
        sort: sp.get("sort") ?? "newest",
        radius: sp.get("radius") ?? "",
        inputValue,
        heading: headingEl?.textContent?.trim() ?? "",
        cardTitles,
        hasClearInput: document.querySelector(".guest-search-clear") !== null,
        hasEmptyClear: Array.from(document.querySelectorAll(".guest-results-empty button")).some(
          (b) => b.textContent?.includes("Clear filters"),
        ),
        hasLoadMore: document.querySelector(".guest-load-more") !== null,
        hasSortOptions:
          document.querySelector(".guest-sort-trigger")?.getAttribute("aria-expanded") === "true",
        hasRadiusOptions:
          document.querySelector(".guest-distance button")?.getAttribute("aria-expanded") ===
          "true",
        hasDistanceTrigger: document.querySelector(".guest-distance button") !== null,
        updating: document.querySelector(".guest-results-updating") !== null,
        historyIndex: window.__TEAR_HISTORY__?.getIndex() ?? 0,
        historyLength: window.__TEAR_HISTORY__?.getLength() ?? 1,
      };
    }),
});

export default test<Act, Ref, { ui: typeof uiHost }>({
  id: "paid-search-ui-state-machine",
  description:
    "GuestSearch / GuestResults / PaidCards keep rendered cards and counts aligned with URL query/sort/radius under debounces, filters, pagination, history navigation, and out-of-order responses",
  maxSteps: 14,
  horizonMs: 50,
  hosts: { ui: uiHost },
  services: ["search"],
  links: { ui: ["search"] },
  state: (): Ref => ({
    viewer: "full",
    typingPending: false,
    clearedEmptyFilters: false,
    respondedQueries: {},
  }),
  choices(w): Choice<Act>[] {
    const s = decodeSnap(w.snapshots.ui);
    const out: Choice<Act>[] = [];

    // Answer any open /api/dashboard/search call in any order (allowing out-of-order responses!).
    for (const call of w.calls) {
      if (call.service !== "search") continue;
      const page = buildSearchPage(call, w.state.viewer);
      out.push(choice<Act>({ search: { call: call.id, part: reply.json(200, page) } }, 8));
    }

    // While a Select dropdown popup is open, pick an option to close it.
    if (s.hasSortOptions) {
      out.push(
        choice<Act>(
          { ui: { kind: "pick_sort", sort: s.sort === "distance" ? "newest" : "distance" } },
          10,
        ),
      );

      return out;
    }

    if (s.hasRadiusOptions) {
      out.push(choice<Act>({ ui: { kind: "pick_radius_100" } }, 10));

      return out;
    }

    // Advance virtual time past the typing pause when user typed without pressing Enter.
    if (w.state.typingPending) {
      out.push(choice<Act>({ env: { kind: "advance", by: { ms: 1250 } } }, 6));
    }

    // Typing a new query without pressing Enter (including overwriting without clearing).
    for (const text of ["Honda", "Subaru", "Ford"] as const) {
      if (s.inputValue !== text) {
        out.push(choice<Act>({ ui: { kind: "type", text } }, 3));
      }
    }

    if (w.state.typingPending) {
      out.push(choice<Act>({ ui: { kind: "enter" } }, 2));
    }

    if (s.hasClearInput) {
      out.push(choice<Act>({ ui: { kind: "clear_input" } }, 2));
    }

    out.push(choice<Act>({ ui: { kind: "open_sort" } }, 3));

    if (s.hasDistanceTrigger && s.radius !== "100") {
      out.push(choice<Act>({ ui: { kind: "open_radius" } }, 6));
    } else if (!s.hasDistanceTrigger && s.radius !== "100") {
      out.push(choice<Act>({ ui: { kind: "open_filters" } }, 3));
    }

    if (s.hasEmptyClear) {
      out.push(choice<Act>({ ui: { kind: "click_empty_clear" } }, 8));
    }

    if (s.hasLoadMore) {
      out.push(choice<Act>({ ui: { kind: "load_more" } }, 4));
    }

    if (s.historyIndex > 0) {
      out.push(choice<Act>({ ui: { kind: "back" } }, 2));
    }

    if (s.historyIndex + 1 < s.historyLength) {
      out.push(choice<Act>({ ui: { kind: "forward" } }, 1));
    }

    // Switch viewer tier (guest / lite / full) on new searches.
    for (const tier of ["guest", "lite", "full"] as const) {
      if (tier !== w.state.viewer) {
        out.push(choice<Act>({ ui: { kind: "switch_viewer", viewer: tier } }, 1));
      }
    }

    return out;
  },
  act(w, action) {
    if ("ui" in action) {
      const a = action.ui;

      if (a.kind === "switch_viewer") {
        w.state.viewer = a.viewer;
      } else if (a.kind === "type") {
        w.state.typingPending = true;
      } else if (
        a.kind === "enter" ||
        a.kind === "clear_input" ||
        a.kind === "pick_sort" ||
        a.kind === "pick_radius_100" ||
        a.kind === "back" ||
        a.kind === "forward"
      ) {
        w.state.typingPending = false;

        if (a.kind === "pick_radius_100") w.state.clearedEmptyFilters = false;
      } else if (a.kind === "click_empty_clear") {
        w.state.typingPending = false;
        w.state.clearedEmptyFilters = true;
      }

      w.hosts.ui.send(a);
    } else if ("search" in action) {
      const call = w.calls.find((c) => c.id === action.search.call);

      if (call) {
        const info = parseCallParams(call);
        const meta = expectedMeta(info.q, info.sort, info.radius);
        w.state.respondedQueries[`${info.q}|${info.sort}|${info.radius}`] = {
          viewer: w.state.viewer,
          nbHits: meta.nbHits,
          tag: meta.tag,
        };
      }

      w.services["search"]?.reply(action.search.call, action.search.part);
    } else {
      w.state.typingPending = false;
      w.env.advance(action.env.by.ms);
    }
  },
  reply() {
    // State updates happen deterministically in act().
  },
  check(w) {
    const s = decodeSnap(w.snapshots.ui);
    const currentKey = `${s.q}|${s.sort}|${s.radius}`;

    const hasOpenForCurrent = w.calls.some((call) => {
      if (call.service !== "search") return false;
      const info = parseCallParams(call);

      return `${info.q}|${info.sort}|${info.radius}` === currentKey && info.page === 0;
    });

    // If user clicked Clear filters on empty results and later an old debounce timer fired,
    // radius MUST NOT silently be restored from a stale closure!
    if (w.state.clearedEmptyFilters && !w.state.typingPending) {
      assert(
        s.radius === "",
        "clear-filters-not-overwritten-by-stale-debounce",
        `stale debounce timer restored radius=${s.radius} after clicking Clear filters (${s.href})`,
      );
      w.collect("cleared-empty-filters");
    }

    const responded = w.state.respondedQueries[currentKey];

    if (!hasOpenForCurrent && !s.updating && responded) {
      const meta = expectedMeta(s.q, s.sort, s.radius);

      if (meta.nbHits === 0) {
        assert(
          s.cardTitles.length === 0,
          "empty-results-shows-no-stale-cards",
          `expected 0 cards for ${currentKey}, got ${JSON.stringify(s.cardTitles.slice(0, 3))}`,
        );
        w.collect("empty-state");
      } else {
        const isPaid = responded.viewer === "lite" || responded.viewer === "full";
        const capped = !isPaid && meta.nbHits > 24;
        const count = meta.nbHits.toLocaleString("en-US");
        const vehicles = meta.nbHits === 1 ? "vehicle" : "vehicles";

        expect(s.heading, "heading-matches-query-count").toEqual(
          `${capped ? "24 of " : ""}${count} ${vehicles}`,
        );

        assert(
          s.cardTitles.length > 0,
          "non-empty-results-renders-cards",
          `expected cards for ${currentKey}, rendered 0`,
        );

        for (const title of s.cardTitles) {
          assert(
            title.includes(meta.tag),
            "cards-match-current-query-sort-radius",
            `stale card "${title}" rendered while current URL expects "${meta.tag}" (${s.href})`,
          );
        }

        w.collect("settled-cards");
      }

      if (s.sort === "distance") w.collect("sorted-distance");

      if (s.radius === "100") w.collect("filtered-radius-100");

      if (responded.viewer === "guest") w.collect("viewer-guest");

      if (responded.viewer === "lite") w.collect("viewer-lite");

      if (responded.viewer === "full") w.collect("viewer-full");
    }

    if (!w.state.typingPending) {
      expect(s.inputValue, "input-synced-with-url-when-not-typing").toEqual(s.q);
    }
  },
});
