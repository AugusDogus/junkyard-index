import { eq } from "drizzle-orm";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import { chromium, type Browser } from "playwright-core";
import { kernelBrowserUsage } from "~/schema";
import { protectCrawlBrowser } from "~/server/ingestion/crawl-origin-guard";
import { KernelSessions } from "~/server/ingestion/kernel-sessions";
import { KernelUsage } from "~/server/ingestion/kernel-usage";
import type { FetchedPage } from "./provider-link-check";
import { ProviderLinkFetch } from "./provider-link-fetch";

/** The `kernel_browser_usage.source` of the monitor's browsers. */
export const LINK_MONITOR_KERNEL_SOURCE = "provider-link-monitor";

/**
 * The monitor's Kernel caps, apart from every ingestion source's. The $5
 * monthly credit already carries $3.90 of metered ingestion caps and about
 * $0.94 of unmetered sources, so the monitor may spend at most $0.15 a month
 * (150 headless minutes) and $0.01 a UTC day (10 minutes). A run uses at
 * most RUN_BROWSER_BUDGET_MS: 4 minutes, $0.004, $0.124 over 31 days.
 */
export const LINK_MONITOR_KERNEL_BUDGET_USD = {
  monthly: 0.15,
  daily: 0.01,
} as const;

/** Browser time one run may use across its steps: the first runs needed
 * about 30 loads of 5 to 8 seconds. */
export const RUN_BROWSER_BUDGET_MS = 4 * 60_000;
/** The longest one browser page check can take. */
export const BROWSER_LOAD_LIMIT_MS = 45_000;

const GOTO_TIMEOUT_MS = 25_000;
const SETTLE_TIMEOUT_MS = 8_000;
const CHALLENGE_POLLS = 5;
const CHALLENGE_POLL_MS = 2_000;
const CDP_CONNECT_TIMEOUT_MS = 30_000;
const RENDERING_RESOURCE_TYPES: ReadonlySet<string> = new Set([
  "image",
  "media",
  "font",
]);
const CHALLENGE_TITLE = /^(just a moment|checking your browser|please wait)/i;

/** A real browser that loads provider links one at a time. */
export interface LinkBrowser {
  load(url: string): Promise<FetchedPage>;
  close(): Promise<void>;
}

export type BrowserOpen =
  | { readonly ok: true; readonly browser: LinkBrowser }
  | { readonly ok: false; readonly reason: string };

/** Opens the run's browser, or says why none may open. */
export type BrowserOpener = () => Promise<BrowserOpen>;

/** Records each browser's billed time, refusing a new one past a cap. */
export interface BrowserMeter {
  start(): Promise<
    | { readonly allowed: true; finish(endedAt: number): Promise<void> }
    | { readonly allowed: false; readonly reason: string }
  >;
}

function dayStart(at: Date): Date {
  return new Date(
    Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()),
  );
}

function monthStart(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
}

/**
 * Production's meter: each browser is a `kernel_browser_usage` row written
 * before it is created (so a process that dies still counts it), refused once
 * this UTC month's or day's spend reaches LINK_MONITOR_KERNEL_BUDGET_USD.
 * About two indexed reads of a handful of rows and two writes per run.
 */
function kernelUsageMeter(
  database: LibSQLDatabase,
  now: () => Date = () => new Date(),
): BrowserMeter {
  return {
    async start() {
      const at = now();
      for (const [cap, from] of [
        ["monthly", monthStart(at)],
        ["daily", dayStart(at)],
      ] as const) {
        const spent = await KernelUsage.spentSinceUsd(
          database,
          LINK_MONITOR_KERNEL_SOURCE,
          from,
          at,
        );
        const budget = LINK_MONITOR_KERNEL_BUDGET_USD[cap];
        if (spent >= budget)
          return {
            allowed: false,
            reason: `The provider link monitor has spent $${spent.toFixed(3)} of its $${budget.toFixed(2)} ${cap} Kernel cap since ${from.toISOString()} (kernel_browser_usage), so no browser was opened and links that need one are inconclusive. Ingestion's Kernel budgets are untouched. Raise LINK_MONITOR_KERNEL_BUDGET_USD in provider-link-browser.ts only if the Kernel dashboard shows credit to spare.`,
          };
      }
      const id = crypto.randomUUID();
      await database.insert(kernelBrowserUsage).values({
        id,
        source: LINK_MONITOR_KERNEL_SOURCE,
        mode: "headless",
        startedAt: at.getTime(),
      });
      return {
        allowed: true,
        finish: async (endedAt) => {
          await database
            .update(kernelBrowserUsage)
            .set({ endedAt: Math.max(endedAt, at.getTime()) })
            .where(eq(kernelBrowserUsage.id, id));
        },
      };
    },
  };
}

/** A meter that records nothing, for local runs that must not write to the
 * database; the run's own browser budget still bounds them. */
const unrecordedMeter: BrowserMeter = {
  async start() {
    return { allowed: true, finish: async () => undefined };
  },
};

async function load(browser: Browser, url: string): Promise<FetchedPage> {
  const context = browser.contexts()[0] ?? (await browser.newContext());
  const page = await context.newPage();
  try {
    await protectCrawlBrowser(page);
    await page.route("**/*", (route) =>
      RENDERING_RESOURCE_TYPES.has(route.request().resourceType())
        ? route.abort()
        : route.continue(),
    );
    // The last main-frame document: after a challenge clears, the page.
    let status = 0;
    let challengeHeader = false;
    let contentType: string | null = null;
    page.on("response", (response) => {
      const request = response.request();
      if (
        request.isNavigationRequest() &&
        request.frame() === page.mainFrame()
      ) {
        status = response.status();
        const headers = response.headers();
        challengeHeader = headers["cf-mitigated"] === "challenge";
        contentType = headers["content-type"] ?? null;
      }
    });
    await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: GOTO_TIMEOUT_MS,
    });
    // Client-rendered pages fetch their data after load. Pages that keep a
    // connection open never go idle; the content after the wait is judged.
    await page
      .waitForLoadState("networkidle", { timeout: SETTLE_TIMEOUT_MS })
      .catch(() => undefined);
    for (
      let poll = 0;
      poll < CHALLENGE_POLLS && CHALLENGE_TITLE.test(await page.title());
      poll += 1
    )
      await page.waitForTimeout(CHALLENGE_POLL_MS);
    return {
      kind: "page",
      requestedUrl: url,
      finalUrl: page.url(),
      status,
      contentType,
      challengeHeader,
      body: await page.content(),
    };
  } catch (error) {
    return {
      kind: "error",
      requestedUrl: url,
      reason: ProviderLinkFetch.isTimeout(error) ? "timeout" : "network",
      message: ProviderLinkFetch.errorMessage(error),
    };
  } finally {
    await page.close().catch(() => undefined);
  }
}

/** A load that outlives BROWSER_LOAD_LIMIT_MS (a stalled CDP connection can
 * hang `title()` or `content()`) is a timeout; closing the browser ends it. */
async function withLoadLimit(
  url: string,
  loading: Promise<FetchedPage>,
): Promise<FetchedPage> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<FetchedPage>((resolve) => {
    timer = setTimeout(
      () =>
        resolve({
          kind: "error",
          requestedUrl: url,
          reason: "timeout",
          message: `The browser load did not finish within ${BROWSER_LOAD_LIMIT_MS / 1000} s.`,
        }),
      BROWSER_LOAD_LIMIT_MS,
    );
  });
  try {
    return await Promise.race([loading, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Opens one headless Kernel browser (stealth, CAPTCHA solver, direct egress:
 * the ingestion default) for the step's browser checks. Kernel deletes it
 * KERNEL_SESSION_TIMEOUT_SECONDS after its connection closes even if the
 * delete fails. Every failure comes back as a reason, never thrown.
 */
function kernel(params: {
  apiKey: string | undefined;
  meter: BrowserMeter;
}): BrowserOpener {
  return async () => {
    const { apiKey, meter } = params;
    if (apiKey === undefined || apiKey === "")
      return {
        ok: false,
        reason:
          "KERNEL_API_KEY is not set, so no browser was opened and links that need one are inconclusive. Set it in the deployment's environment and redeploy.",
      };
    let metered: Awaited<ReturnType<BrowserMeter["start"]>>;
    try {
      metered = await meter.start();
    } catch (error) {
      return {
        ok: false,
        reason: `Could not read or record the monitor's Kernel spend (kernel_browser_usage), so no browser was opened: ${ProviderLinkFetch.errorMessage(error)}`,
      };
    }
    if (!metered.allowed) return { ok: false, reason: metered.reason };
    // A row left open counts the browser's longest possible life, more than
    // it billed, so a failed close only makes the cap stricter: log it and
    // keep the checks' results.
    const finish = (endedAt: number) =>
      metered.finish(endedAt).catch((error: unknown) => {
        console.warn(
          `[provider-links] kernel_browser_usage row for the monitor's browser was not closed (${ProviderLinkFetch.errorMessage(error)}); the monitor's Kernel cap counts it as open longer than it billed. Nothing else is affected.`,
        );
      });
    let sessionId: string | null = null;
    try {
      const session = await KernelSessions.create(apiKey, {
        mode: "headless",
        egress: "direct",
      });
      sessionId = session.id;
      const browser = await chromium.connectOverCDP(session.wsEndpoint, {
        timeout: CDP_CONNECT_TIMEOUT_MS,
      });
      const id = session.id;
      return {
        ok: true,
        browser: {
          load: (url) => withLoadLimit(url, load(browser, url)),
          close: async () => {
            await browser.close().catch(() => undefined);
            await KernelSessions.stop(apiKey, id).catch((error: unknown) => {
              console.warn(
                `[provider-links] Kernel browser ${id} was not deleted (${ProviderLinkFetch.errorMessage(error)}); Kernel deletes it after its inactivity timeout.`,
              );
            });
            await finish(Date.now());
          },
        },
      };
    } catch (error) {
      if (sessionId !== null)
        await KernelSessions.stop(apiKey, sessionId).catch(() => undefined);
      await finish(Date.now());
      return {
        ok: false,
        reason: `Kernel browser could not open: ${ProviderLinkFetch.errorMessage(error)}`,
      };
    }
  };
}

export const ProviderLinkBrowser = {
  kernel,
  kernelUsageMeter,
  unrecordedMeter,
} as const;
