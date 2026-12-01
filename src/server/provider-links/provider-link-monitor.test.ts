import { describe, expect, test } from "bun:test";
import { ACTIVE_INGESTION_SOURCES } from "~/lib/ingestion-source";
import type { FetchedPage, LinkSample } from "./provider-link-check";
import {
  BROWSER_LOAD_LIMIT_MS,
  type BrowserOpener,
} from "./provider-link-browser";
import {
  HOST_GAP_MS,
  ProviderLinkMonitor,
  type CheckedSource,
} from "./provider-link-monitor";
import type { SourcePlan } from "./provider-link-sample";

const VIN = "1HGCM82633A004352";

function sample(source: LinkSample["source"], href: string): LinkSample {
  return {
    source,
    vin: VIN,
    stockNumber: null,
    year: 2003,
    make: "Honda",
    model: "Accord",
    locationCode: "y",
    locationName: "Yard",
    destination: { kind: "inventory", href },
  };
}

const shell = `<html><head><title>App</title></head><body><div id="root"></div></body></html>`;
const vehiclePage = `<html><body><h1>2003 Honda Accord</h1><p>${VIN}</p></body></html>`;

function page(url: string, body: string, finalUrl = url): FetchedPage {
  return {
    kind: "page",
    requestedUrl: url,
    finalUrl,
    status: 200,
    contentType: "text/html",
    challengeHeader: false,
    body,
  };
}

function clock() {
  let now = 0;
  const sleeps: number[] = [];
  return {
    now: () => now,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    },
    advance: (ms: number) => {
      now += ms;
    },
    sleeps,
  };
}

function plan(
  source: LinkSample["source"],
  hrefs: readonly string[],
): SourcePlan {
  return {
    source,
    status: "check",
    samples: hrefs.map((href) => sample(source, href)),
    unlinked: [],
  };
}

function browserOf(
  time: ReturnType<typeof clock>,
  loaded: string[],
  options: { loadMs?: number; openMs?: number; body?: string } = {},
): BrowserOpener {
  return async () => {
    time.advance(options.openMs ?? 0);
    return {
      ok: true,
      browser: {
        load: async (url) => {
          loaded.push(url);
          time.advance(options.loadMs ?? 0);
          return page(url, options.body ?? vehiclePage);
        },
        close: async () => undefined,
      },
    };
  };
}

describe("plain checks", () => {
  test("each distinct link gets one paced request; sources past the deadline wait for the next step", async () => {
    const time = clock();
    const plain: string[] = [];
    const plans: SourcePlan[] = [
      plan("pyp", ["https://pyp.example/v/1", "https://pyp.example/v/2"]),
      { source: "aero", status: "skipped", reason: "hidden" },
      plan("row52", ["https://row52.example/v/1"]),
    ];
    const batch = await ProviderLinkMonitor.checkPlain(
      plans,
      {
        fetchPage: async (url) => {
          plain.push(url);
          time.advance(1_000);
          return page(url, url.endsWith("/1") ? vehiclePage : shell);
        },
        sleep: time.sleep,
        now: time.now,
      },
      0,
    );
    expect(plain).toEqual([
      "https://pyp.example/v/1",
      "https://pyp.example/v/2",
    ]);
    // The gap runs from the end of the previous request to the host.
    expect(time.sleeps).toEqual([HOST_GAP_MS]);
    expect(batch.checked).toMatchObject([
      {
        source: "pyp",
        kind: "checked",
        checks: [
          { verdict: { outcome: "pass" } },
          { verdict: { outcome: "needs_browser", reason: "app_shell" } },
        ],
      },
    ]);
    expect(batch.remaining).toEqual(plans.slice(1));
    expect(batch.requests).toBe(2);
  });
});

describe("the run's browser phase", () => {
  test("every source's first link that needs a browser is loaded before any second one, across the whole run", async () => {
    const time = clock();
    const checked: CheckedSource[] = [];
    // The full source list in its real order: the earliest sources need
    // three browser loads each, so a budget spent in list order would never
    // reach the late ones (carsandparts, alshned, harrys) that always need one.
    for (const source of ACTIVE_INGESTION_SOURCES) {
      const batch = await ProviderLinkMonitor.checkPlain(
        [
          plan(
            source,
            [1, 2, 3].map((n) => `https://${source}.example/v/${n}`),
          ),
        ],
        {
          fetchPage: async (url) => page(url, shell),
          sleep: time.sleep,
          now: time.now,
        },
        Number.POSITIVE_INFINITY,
      );
      checked.push(...batch.checked);
    }
    const loaded: string[] = [];
    const firstRound = ACTIVE_INGESTION_SOURCES.length;
    // A budget for one round of loads only.
    const loadMs = 2_000;
    const batch = await ProviderLinkMonitor.checkInBrowser(
      checked,
      0,
      {
        openBrowser: browserOf(time, loaded, { loadMs }),
        sleep: time.sleep,
        now: time.now,
      },
      {
        deadline: Number.POSITIVE_INFINITY,
        budgetMs: firstRound * loadMs + BROWSER_LOAD_LIMIT_MS - 1,
      },
    );
    expect(loaded.slice(0, firstRound)).toEqual(
      ACTIVE_INGESTION_SOURCES.map((source) => `https://${source}.example/v/1`),
    );
    expect(batch.stopped).toContain("budget");
    const results = ProviderLinkMonitor.finish(
      checked,
      batch.judged,
      batch.stopped,
    );
    for (const source of ["carsandparts", "alshned", "harrys"] as const) {
      expect(results.find((result) => result.source === source)).toMatchObject({
        outcome: "pass",
      });
    }
  });

  test("a step stops loading before its deadline and the next step continues where it stopped", async () => {
    const time = clock();
    const checked: CheckedSource[] = [
      {
        source: "pyp",
        kind: "checked",
        unlinked: [],
        checks: [1, 2, 3].map((n) => ({
          sample: sample("pyp", `https://pyp${n}.example/v`),
          verdict: {
            outcome: "needs_browser" as const,
            reason: "app_shell" as const,
            evidence: {
              via: "http" as const,
              finalUrl: null,
              status: 200,
              matched: [],
              excerpt: "",
            },
          },
        })),
      },
    ];
    const loaded: string[] = [];
    const deps = {
      openBrowser: browserOf(time, loaded, { loadMs: 30_000, openMs: 5_000 }),
      sleep: time.sleep,
      now: time.now,
    };
    const first = await ProviderLinkMonitor.checkInBrowser(checked, 0, deps, {
      deadline: 5_000 + 30_000 + BROWSER_LOAD_LIMIT_MS - 1,
      budgetMs: 600_000,
    });
    expect(first).toMatchObject({ next: 1, done: false, stopped: null });
    const second = await ProviderLinkMonitor.checkInBrowser(
      checked,
      first.next,
      deps,
      { deadline: time.now() + 600_000, budgetMs: 600_000 },
    );
    expect(second).toMatchObject({ next: 3, done: true, stopped: null });
    expect(loaded).toEqual([
      "https://pyp1.example/v",
      "https://pyp2.example/v",
      "https://pyp3.example/v",
    ]);
  });

  test("no browser is opened when the budget cannot cover opening one and a load", async () => {
    const time = clock();
    let opened = 0;
    const checked: CheckedSource[] = [
      {
        source: "pyp",
        kind: "checked",
        unlinked: [],
        checks: [
          {
            sample: sample("pyp", "https://pyp.example/v/1"),
            verdict: {
              outcome: "needs_browser",
              reason: "app_shell",
              evidence: {
                via: "http",
                finalUrl: null,
                status: 200,
                matched: [],
                excerpt: "",
              },
            },
          },
        ],
      },
    ];
    const batch = await ProviderLinkMonitor.checkInBrowser(
      checked,
      0,
      {
        openBrowser: async () => {
          opened += 1;
          return { ok: false, reason: "unused" };
        },
        sleep: time.sleep,
        now: time.now,
      },
      { deadline: Number.POSITIVE_INFINITY, budgetMs: BROWSER_LOAD_LIMIT_MS },
    );
    expect(opened).toBe(0);
    expect(batch.stopped).toContain("budget");
  });
});

describe("results", () => {
  const evidence = {
    via: "http" as const,
    finalUrl: "https://upullyards.com/search?yard=1",
    status: 200,
    matched: [],
    excerpt: "U-Pull Yards - Search",
  };

  test("without a browser, a redirect to another site naming nothing of ours fails as off_site (the Ario case)", () => {
    const checked: CheckedSource[] = [
      {
        source: "autorecycler",
        kind: "checked",
        unlinked: [],
        checks: [1, 2, 3].map((n) => ({
          sample: sample("autorecycler", `https://ario.example/v/${n}`),
          verdict: {
            outcome: "needs_browser" as const,
            reason: "off_site" as const,
            evidence,
          },
        })),
      },
    ];
    expect(
      ProviderLinkMonitor.finish(checked, [], "Kernel cap spent."),
    ).toMatchObject([
      {
        source: "autorecycler",
        outcome: "fail",
        detail: {
          samples: [
            { verdict: { outcome: "fail", reason: "off_site" } },
            { verdict: { outcome: "fail", reason: "off_site" } },
            { verdict: { outcome: "fail", reason: "off_site" } },
          ],
        },
      },
    ]);
  });

  test("without a browser, any other link that needs one is inconclusive with the reason", () => {
    const checked: CheckedSource[] = [
      {
        source: "pyp",
        kind: "checked",
        unlinked: [],
        checks: [
          {
            sample: sample("pyp", "https://pyp.example/v/2"),
            verdict: {
              outcome: "needs_browser",
              reason: "app_shell",
              evidence,
            },
          },
        ],
      },
    ];
    expect(
      ProviderLinkMonitor.finish(checked, [], "Kernel cap spent."),
    ).toMatchObject([
      {
        outcome: "inconclusive",
        detail: {
          samples: [
            {
              verdict: {
                outcome: "inconclusive",
                reason: "browser_unavailable",
                evidence: {
                  excerpt: "Needed a browser (app_shell). Kernel cap spent.",
                },
              },
            },
          ],
        },
      },
    ]);
  });

  test("a shown source without live vehicles is inconclusive; a hidden one is skipped; unlinked rows count", () => {
    const results = ProviderLinkMonitor.finish(
      [
        { source: "pyp", kind: "skipped", reason: "no_live_vehicles" },
        { source: "aero", kind: "skipped", reason: "hidden" },
        {
          source: "row52",
          kind: "checked",
          checks: [],
          unlinked: [{ vin: VIN, locationCode: "r1", locationName: "Yard" }],
        },
      ],
      [],
      null,
    );
    expect(results.map((result) => [result.source, result.outcome])).toEqual([
      ["pyp", "inconclusive"],
      ["aero", "skipped"],
      ["row52", "fail"],
    ]);
  });
});
