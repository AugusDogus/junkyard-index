import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type {
  Browser,
  BrowserContext,
  BrowserContextOptions,
  Page,
  Request,
} from "playwright-core";
import type { FixtureVehicle } from "./fixture";
import {
  answerAlgoliaRequest,
  isAlgoliaHost,
  type MockQuery,
} from "./mock-search";

export type DeviceName = "phone" | "desktop";

/** A 390x844 touch iPhone and a 1440x900 desktop, both with browser user agents, so /search treats them as people. */
export const DEVICES: Record<DeviceName, BrowserContextOptions> = {
  phone: {
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1",
  },
  desktop: {
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
  },
};

/**
 * Chromium resolves no Algolia host, so a request that somehow skipped the
 * route below still could not reach Algolia. The route answers first, so
 * the page never sees these failures. WebKit has no such switch; there the
 * route and the escape count are the guard.
 */
export const CHROMIUM_ARGS = [
  `--host-resolver-rules=${["algolia.net", "algolianet.com", "algolia.io"]
    .flatMap((domain) => [domain, `*.${domain}`])
    .flatMap((host) => [host, `${host}.`])
    .map((host) => `MAP ${host} ~NOTFOUND`)
    .join(", ")}`,
];

export type CheckStatus = "PASS" | "FAIL";

export type Check = {
  target: "live" | "local";
  flow: string;
  device: DeviceName | "all";
  name: string;
  status: CheckStatus;
  detail: string;
  screenshots: string[];
  data?: unknown;
};

export type ConsoleEntry = {
  target: "live" | "local";
  flow: string;
  device: DeviceName;
  kind: "console.error" | "pageerror";
  text: string;
  url: string;
};

/**
 * Every Algolia request any page made, across every context. `seen` counts
 * requests the browser started; `intercepted` counts those the route
 * answered from the fixture. Any difference is a request that escaped.
 */
export class AlgoliaLedger {
  readonly seen = new Set<Request>();
  readonly intercepted = new Set<Request>();
  readonly queries: (MockQuery & {
    flow: string;
    device: DeviceName;
    t: number;
  })[] = [];

  escaped(): string[] {
    return [...this.seen]
      .filter((request) => !this.intercepted.has(request))
      .map((request) => request.url());
  }
}

export type Run = {
  target: "live" | "local";
  baseUrl: string;
  outDir: string;
  browser: Browser;
  vehicles: readonly FixtureVehicle[];
  ledger: AlgoliaLedger;
  checks: Check[];
  consoleEntries: ConsoleEntry[];
  /**
   * Extra routes the target needs, such as faked auth on the local build.
   * Returns a check to run when the flow ends.
   */
  prepare?: (context: BrowserContext, walk: Walk) => Promise<() => void>;
};

const TELEMETRY = [
  /(^|\.)posthog\.com$/i,
  /(^|\.)sentry\.io$/i,
  /(^|\.)googletagmanager\.com$/i,
  /(^|\.)google-analytics\.com$/i,
  /(^|\.)googleadservices\.com$/i,
  /(^|\.)doubleclick\.net$/i,
  /(^|\.)google\.com$/i,
];
const SAME_ORIGIN_TELEMETRY =
  /^\/(monitoring|_vercel\/insights|_vercel\/speed-insights)(\/|$|\?)/;

/** A neutral 4:3 photo stand-in, so the walkthrough never runs the image proxy. */
const PHOTO_PLACEHOLDER = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"><rect width="640" height="480" fill="#c9c6bd"/><text x="320" y="250" font-family="sans-serif" font-size="28" text-anchor="middle" fill="#55524a">walkthrough photo</text></svg>`;

/** One flow on one device: its page, screenshots and checks. */
export class Walk {
  private stepIndex = 0;
  private readonly shots: string[] = [];
  readonly started = Date.now();

  constructor(
    readonly run: Run,
    readonly flow: string,
    readonly device: DeviceName,
    readonly context: BrowserContext,
    readonly page: Page,
    readonly dir: string,
  ) {}

  url(path: string): string {
    return new URL(path, this.run.baseUrl).toString();
  }

  /** The phone in the opt-in WebKit run, which adds the iPhone Safari checks. */
  get iPhoneWebKit(): boolean {
    return (
      this.device === "phone" &&
      this.run.browser.browserType().name() === "webkit"
    );
  }

  /** Screenshots the viewport as the next numbered step. */
  async step(name: string): Promise<string> {
    this.stepIndex += 1;
    const file = join(
      this.dir,
      `${String(this.stepIndex).padStart(2, "0")}-${name}.png`,
    );
    await this.page
      .screenshot({ path: file, timeout: 15_000 })
      .catch(() => undefined);
    this.shots.push(file);
    return file;
  }

  lastShot(): string[] {
    const last = this.shots.at(-1);
    return last ? [last] : [];
  }

  check(
    name: string,
    ok: boolean,
    detail: string,
    data?: unknown,
    screenshots?: string[],
  ): boolean {
    this.run.checks.push({
      target: this.run.target,
      flow: this.flow,
      device: this.device,
      name,
      status: ok ? "PASS" : "FAIL",
      detail,
      screenshots: screenshots ?? this.lastShot(),
      ...(data === undefined ? {} : { data }),
    });
    return ok;
  }

  /** Searches this walk sent to the mock since `since` (ms epoch). */
  queriesSince(since: number) {
    return this.run.ledger.queries.filter(
      (query) =>
        query.flow === this.flow &&
        query.device === this.device &&
        query.t >= since,
    );
  }
}

async function guardContext(
  run: Run,
  context: BrowserContext,
  flow: string,
  device: DeviceName,
) {
  context.on("request", (request) => {
    if (isAlgoliaHost(new URL(request.url()))) run.ledger.seen.add(request);
  });
  await context.route(
    (url) => isAlgoliaHost(url),
    async (route) => {
      const request = route.request();
      run.ledger.intercepted.add(request);
      let body: unknown = null;
      try {
        body = request.postDataJSON();
      } catch {
        body = null;
      }
      const answer = answerAlgoliaRequest(
        run.vehicles,
        new URL(request.url()),
        body,
      );
      const t = Date.now();
      for (const query of answer.queries)
        run.ledger.queries.push({ ...query, flow, device, t });
      await route.fulfill({
        status: answer.status,
        contentType: "application/json",
        headers: { "access-control-allow-origin": "*" },
        body: JSON.stringify(answer.json),
      });
    },
  );
  await context.route(
    (url) => TELEMETRY.some((pattern) => pattern.test(url.hostname)),
    (route) => route.fulfill({ status: 204, body: "" }),
  );
  await context.route(
    (url) =>
      url.origin === new URL(run.baseUrl).origin &&
      (url.pathname === "/api/search-observations" ||
        SAME_ORIGIN_TELEMETRY.test(url.pathname)),
    (route) => route.fulfill({ status: 204, body: "" }),
  );
  await context.route(
    (url) => url.pathname.startsWith("/api/inventory-photos/"),
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "image/svg+xml",
        body: PHOTO_PLACEHOLDER,
      }),
  );
}

/** History writes and popstates, kept on `window.__walkHistory` across same-document navigations. */
function recordHistory() {
  type Entry = { t: number; kind: string; url: string; length: number };
  const log: Entry[] = [];
  Object.defineProperty(window, "__walkHistory", {
    value: log,
    configurable: true,
  });
  const stamp = (kind: string) =>
    log.push({
      t: Math.round(performance.now()),
      kind,
      url: location.href,
      length: history.length,
    });
  const push = history.pushState.bind(history);
  const replace = history.replaceState.bind(history);
  history.pushState = (...args: Parameters<History["pushState"]>) => {
    push(...args);
    stamp("push");
  };
  history.replaceState = (...args: Parameters<History["replaceState"]>) => {
    replace(...args);
    stamp("replace");
  };
  window.addEventListener("popstate", () => stamp("popstate"));
}

export type FlowFn = (walk: Walk) => Promise<void>;

/** Runs one flow on one device in a fresh guarded context. A throw becomes a FAIL with a screenshot. */
export async function runFlow(
  run: Run,
  flow: string,
  device: DeviceName,
  fn: FlowFn,
  timeoutMs = 150_000,
) {
  const dir = join(run.outDir, run.target, `${flow}-${device}`);
  await mkdir(dir, { recursive: true });
  const context = await run.browser.newContext({
    ...DEVICES[device],
    serviceWorkers: "block",
    ignoreHTTPSErrors: run.target === "local",
    locale: "en-US",
    timezoneId: "America/Chicago",
  });
  await guardContext(run, context, flow, device);
  await context.addInitScript(recordHistory);
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const walk = new Walk(run, flow, device, context, page, dir);
  page.on("console", (message) => {
    if (message.type() === "error")
      run.consoleEntries.push({
        target: run.target,
        flow,
        device,
        kind: "console.error",
        text: message.text().slice(0, 500),
        url: page.url(),
      });
  });
  page.on("pageerror", (error) =>
    run.consoleEntries.push({
      target: run.target,
      flow,
      device,
      kind: "pageerror",
      text: `${error.name}: ${error.message}`.slice(0, 500),
      url: page.url(),
    }),
  );
  const finish = run.prepare ? await run.prepare(context, walk) : () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      fn(walk),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${timeoutMs} ms`)),
          timeoutMs,
        );
      }),
    ]);
  } catch (error) {
    await walk.step("error");
    walk.check(
      "flow completed",
      false,
      `The flow stopped at ${page.url()}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
    );
  } finally {
    clearTimeout(timer);
  }
  const errors = run.consoleEntries.filter(
    (entry) =>
      entry.flow === flow &&
      entry.device === device &&
      entry.target === run.target &&
      (entry.kind === "pageerror" ||
        /hydrat|Minified React error|Hydration/i.test(entry.text)),
  );
  walk.check(
    "no uncaught or hydration errors",
    errors.length === 0,
    errors.length === 0
      ? "No uncaught exceptions or hydration errors."
      : errors.map((entry) => entry.text).join(" | "),
    errors.length === 0 ? undefined : errors,
  );
  finish();
  await context.close().catch(() => undefined);
}
