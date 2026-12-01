import {
  ProviderLinkCheck,
  type FetchedPage,
  type HttpVerdict,
  type LinkSample,
  type LinkVerdict,
} from "./provider-link-check";
import {
  BROWSER_LOAD_LIMIT_MS,
  type BrowserOpener,
} from "./provider-link-browser";
import type { SourcePlan } from "./provider-link-sample";
import {
  ProviderLinkStatus,
  type SampleResult,
  type SourceResult,
  type UnlinkedRow,
} from "./provider-link-status";

/** Least time between two requests to one host, plain or browser. */
export const HOST_GAP_MS = 10_000;
/** Browser time to allow for opening a browser before its first load. */
export const BROWSER_OPEN_ALLOWANCE_MS = 15_000;

type Clock = {
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
};

export type PlainDeps = Clock & {
  readonly fetchPage: (url: string) => Promise<FetchedPage>;
};

export type BrowserDeps = Clock & {
  readonly openBrowser: BrowserOpener;
};

type SkipReason = Extract<SourcePlan, { status: "skipped" }>["reason"];

/** One link's plain request verdict, which may ask for a browser. */
export type PlainCheck = {
  readonly sample: LinkSample;
  readonly verdict: HttpVerdict;
};

/** A source after its plain requests, before any browser. */
export type CheckedSource =
  | {
      readonly source: SourcePlan["source"];
      readonly kind: "skipped";
      readonly reason: SkipReason;
    }
  | {
      readonly source: SourcePlan["source"];
      readonly kind: "checked";
      readonly checks: readonly PlainCheck[];
      readonly unlinked: readonly UnlinkedRow[];
    };

export type PlainBatch = {
  readonly checked: readonly CheckedSource[];
  /** Plans not reached before the deadline, for the next step. */
  readonly remaining: readonly SourcePlan[];
  readonly requests: number;
};

/** A browser's verdict for one sample. */
export type BrowserJudgement = {
  readonly source: SourcePlan["source"];
  readonly vin: string;
  readonly href: string;
  readonly verdict: LinkVerdict;
};

export type BrowserBatch = {
  readonly judged: readonly BrowserJudgement[];
  /** Index into the run's browser queue to continue from. */
  readonly next: number;
  /** Every queued link was loaded. */
  readonly done: boolean;
  /** Why no more links can be loaded this run, or null to go on. */
  readonly stopped: string | null;
  readonly browserMsUsed: number;
  readonly loads: number;
};

/** Keeps HOST_GAP_MS between requests to one host; requests are sequential. */
function hostPacer(clock: Clock) {
  const last = new Map<string, number>();
  const hostOf = (url: string) => URL.parse(url)?.host ?? url;
  const waitMs = (url: string) => {
    const previous = last.get(hostOf(url));
    return previous === undefined
      ? 0
      : Math.max(0, previous + HOST_GAP_MS - clock.now());
  };
  return {
    waitMs,
    async run<T>(url: string, request: () => Promise<T>): Promise<T> {
      const wait = waitMs(url);
      if (wait > 0) await clock.sleep(wait);
      try {
        return await request();
      } finally {
        last.set(hostOf(url), clock.now());
      }
    },
  };
}

/**
 * One plain request per distinct link of each plan, in order, until
 * `deadline`: no new source starts after it, and at least one plan is always
 * checked, so a run always progresses.
 */
async function checkPlain(
  plans: readonly SourcePlan[],
  deps: PlainDeps,
  deadline: number,
): Promise<PlainBatch> {
  const paced = hostPacer(deps);
  const checked: CheckedSource[] = [];
  let requests = 0;
  let reached = 0;

  for (const plan of plans) {
    if (reached > 0 && deps.now() >= deadline) break;
    reached += 1;
    if (plan.status === "skipped") {
      checked.push({
        source: plan.source,
        kind: "skipped",
        reason: plan.reason,
      });
      continue;
    }
    const pages = new Map<string, FetchedPage>();
    const checks: PlainCheck[] = [];
    for (const sample of plan.samples) {
      const href = sample.destination.href;
      let page = pages.get(href);
      if (page === undefined) {
        page = await paced.run(href, () => deps.fetchPage(href));
        requests += 1;
        pages.set(href, page);
      }
      checks.push({
        sample,
        verdict: ProviderLinkCheck.classifyHttp(sample, page),
      });
    }
    checked.push({
      source: plan.source,
      kind: "checked",
      checks,
      unlinked: plan.unlinked,
    });
  }

  return { checked, remaining: plans.slice(reached), requests };
}

type BrowserJob = { readonly href: string; readonly samples: LinkSample[] };

/**
 * The run's links a browser must judge, each once: every source's first such
 * link before any source's second, so a short budget still reaches every
 * source, wherever it sits in the source list.
 */
function browserQueue(checked: readonly CheckedSource[]): BrowserJob[] {
  const needs = checked.map((source) =>
    source.kind === "skipped"
      ? []
      : source.checks
          .filter(({ verdict }) => verdict.outcome === "needs_browser")
          .map(({ sample }) => sample),
  );
  const jobs = new Map<string, BrowserJob>();
  const rounds = Math.max(0, ...needs.map((samples) => samples.length));
  for (let round = 0; round < rounds; round += 1)
    for (const samples of needs) {
      const sample = samples[round];
      if (sample === undefined) continue;
      const href = sample.destination.href;
      const job = jobs.get(href);
      if (job === undefined) jobs.set(href, { href, samples: [sample] });
      else job.samples.push(sample);
    }
  return [...jobs.values()];
}

/**
 * Loads the run's browser queue from `from` in one browser, while each load
 * fits both the step's `deadline` (the next step goes on from `next`) and
 * the run's remaining `budgetMs` (past it, the run stops loading). No
 * browser is opened when the budget cannot cover opening one and a load.
 */
async function checkInBrowser(
  checked: readonly CheckedSource[],
  from: number,
  deps: BrowserDeps,
  limits: { readonly deadline: number; readonly budgetMs: number },
): Promise<BrowserBatch> {
  const jobs = browserQueue(checked);
  const idle = { judged: [], browserMsUsed: 0, loads: 0 };
  if (from >= jobs.length)
    return { ...idle, next: from, done: true, stopped: null };
  if (limits.budgetMs < BROWSER_OPEN_ALLOWANCE_MS + BROWSER_LOAD_LIMIT_MS)
    return {
      ...idle,
      next: from,
      done: false,
      stopped: "The run's browser budget is spent, so no browser was opened.",
    };

  const openedAt = deps.now();
  const opened = await deps.openBrowser();
  if (!opened.ok)
    return { ...idle, next: from, done: false, stopped: opened.reason };

  const paced = hostPacer(deps);
  const judged: BrowserJudgement[] = [];
  let next = from;
  let stopped: string | null = null;
  let browserMsUsed = 0;
  try {
    for (const job of jobs.slice(from)) {
      const wait = paced.waitMs(job.href);
      if (
        deps.now() - openedAt + wait + BROWSER_LOAD_LIMIT_MS >
        limits.budgetMs
      ) {
        stopped =
          "The run's browser budget ran out before this link was loaded.";
        break;
      }
      if (deps.now() + wait + BROWSER_LOAD_LIMIT_MS > limits.deadline) break;
      const page = await paced.run(job.href, () =>
        opened.browser.load(job.href),
      );
      for (const sample of job.samples)
        judged.push({
          source: sample.source,
          vin: sample.vin,
          href: job.href,
          verdict: ProviderLinkCheck.classifyBrowser(sample, page),
        });
      next += 1;
    }
  } finally {
    await opened.browser.close();
    browserMsUsed = deps.now() - openedAt;
  }
  if (next === from && stopped === null)
    stopped = "The browser step reached its deadline before loading a link.";
  return {
    judged,
    next,
    done: next >= jobs.length,
    stopped,
    browserMsUsed,
    loads: next - from,
  };
}

function sampleResult(sample: LinkSample, verdict: LinkVerdict): SampleResult {
  return {
    vin: sample.vin,
    locationCode: sample.locationCode,
    locationName: sample.locationName,
    kind: sample.destination.kind,
    href: sample.destination.href,
    verdict,
  };
}

/** A link that needed a browser it never got: a redirect to another site
 * naming nothing of ours fails as off_site (the Ario case); anything else
 * is inconclusive. */
function withoutBrowser(
  verdict: Extract<HttpVerdict, { outcome: "needs_browser" }>,
  stopped: string | null,
): LinkVerdict {
  const why = stopped ?? "No browser was opened.";
  if (verdict.reason === "off_site")
    return {
      outcome: "fail",
      reason: "off_site",
      evidence: {
        ...verdict.evidence,
        excerpt:
          `${verdict.evidence.excerpt} (redirected to another site naming nothing of ours; not rendered: ${why})`.slice(
            0,
            240,
          ),
      },
    };
  return {
    outcome: "inconclusive",
    reason: "browser_unavailable",
    evidence: {
      ...verdict.evidence,
      excerpt: `Needed a browser (${verdict.reason}). ${why}`.slice(0, 240),
    },
  };
}

/** Each source's result from its plain checks and the run's browser
 * verdicts. A shown source without live vehicles is inconclusive. */
function finish(
  checked: readonly CheckedSource[],
  judged: readonly BrowserJudgement[],
  stopped: string | null,
): SourceResult[] {
  const rendered = new Map(
    judged.map((judgement) => [
      `${judgement.source}\n${judgement.vin}\n${judgement.href}`,
      judgement.verdict,
    ]),
  );
  return checked.map((source): SourceResult => {
    if (source.kind === "skipped")
      return {
        source: source.source,
        outcome:
          source.reason === "no_live_vehicles" ? "inconclusive" : "skipped",
        detail: { kind: "skipped", reason: source.reason },
      };
    const samples = source.checks.map(({ sample, verdict }) => {
      if (verdict.outcome !== "needs_browser")
        return sampleResult(sample, verdict);
      const browser = rendered.get(
        `${sample.source}\n${sample.vin}\n${sample.destination.href}`,
      );
      return sampleResult(sample, browser ?? withoutBrowser(verdict, stopped));
    });
    return {
      source: source.source,
      outcome: ProviderLinkStatus.aggregate(
        samples.map((sample) => sample.verdict),
        source.unlinked.length,
      ),
      detail: { kind: "checked", samples, unlinked: source.unlinked },
    };
  });
}

export const ProviderLinkMonitor = {
  checkPlain,
  browserQueue,
  checkInBrowser,
  finish,
} as const;
