import {
  ProviderLinkCheck,
  type LinkSample,
  type FetchedPage,
  type HttpVerdict,
  type LinkVerdict,
} from "./check.ts";
import type { Render } from "./browser.ts";
import type { SourcePlan } from "./sample.ts";
import type { SourceResult } from "./status.ts";

type Read = (samples: readonly LinkSample[], key: string, href: string) => Promise<FetchedPage>;

type Checked = Extract<SourceResult["detail"], { kind: "checked" }>;

const structural = new Set([
  "http_status",
  "soft_404",
  "generic_homepage",
  "off_site",
  "search_page_missing",
  "no_provider_link",
]);

function aggregate(samples: Checked["samples"], unlinked: number): SourceResult["outcome"] {
  const passed = samples.some((s) => s.verdict.outcome === "pass");
  const failures = samples.flatMap((s) => (s.verdict.outcome === "fail" ? [s.verdict.reason] : []));
  const n = failures.length + unlinked;

  if (!passed && (n >= 2 || n === samples.length + unlinked)) return "fail";

  if (unlinked || failures.some((f) => structural.has(f))) return "degraded";

  return passed ? (n ? "partial" : "pass") : "inconclusive";
}

type Pending = Extract<HttpVerdict, { outcome: "needs_browser" }>;

type Check = { sample: LinkSample; verdict: LinkVerdict | Pending };

type Group = { samples: LinkSample[]; href: string };

function groups(samples: readonly LinkSample[]): Group[] {
  const byHref = new Map<string, Group>();

  for (const sample of samples) {
    const href = sample.destination.href;
    const group = byHref.get(href) ?? { href, samples: [] };
    group.samples.push(sample);
    byHref.set(href, group);
  }

  return [...byHref.values()];
}

export async function plainChecks(plan: SourcePlan, read: Read): Promise<Check[]> {
  if (plan.kind === "skipped") return [];
  const checks: Check[] = [];

  for (const { href, samples } of groups(plan.samples)) {
    const page = await read(samples, "plain:" + href, href);

    for (const sample of samples)
      checks.push({ sample, verdict: ProviderLinkCheck.classifyHttp(sample, page) });
  }

  return checks;
}

function fallback(verdict: Pending, reason: string): LinkVerdict {
  if (verdict.reason === "off_site")
    return { outcome: "fail", reason: "off_site", evidence: verdict.evidence };

  return {
    outcome: "inconclusive",
    reason: "browser_unavailable",
    evidence: { ...verdict.evidence, excerpt: reason.slice(0, 240) },
  };
}

export async function browserChecks(group: Group, read: Read, render: Render) {
  // The browser's main document is one admitted GET. It may have changed
  // since the plain check. Never render a fresh block, throttle or challenge.
  const page = await read(group.samples, "navigation:" + group.href, group.href);

  const needsRender = group.samples.some(
    (sample) => ProviderLinkCheck.classifyHttp(sample, page).outcome === "needs_browser",
  );

  let ordinal = 0;
  const start = Date.now();

  const rendered =
    page.kind === "page" && page.status >= 200 && page.status < 300 && needsRender
      ? await render(page, (href) =>
          read(group.samples, "asset:" + group.href + ":" + ordinal++, href),
        )
      : null;

  return {
    browserMs: rendered ? Date.now() - start : 0,
    verdicts: group.samples.map((sample) => {
      const fresh = ProviderLinkCheck.classifyHttp(sample, page);

      if (fresh.outcome !== "needs_browser") return fresh;

      if (rendered?.kind === "rendered")
        return ProviderLinkCheck.classifyBrowser(sample, rendered.page);

      return fallback(
        fresh,
        rendered?.reason ?? "No supported ordinary browser navigation was available.",
      );
    }),
  };
}

interface Job {
  sample: () => Promise<SourcePlan[]>;
  plain: (plan: SourcePlan) => Promise<Check[]>;
  browser: (group: Group) => ReturnType<typeof browserChecks>;
  record: (results: SourceResult[]) => Promise<void>;
}

export async function runOwner(job: Job) {
  const plans = await job.sample();
  const checksBySource = new Map<string, Check[]>();
  const queues: Group[][] = [];

  for (const plan of plans) {
    if (plan.kind === "skipped") continue;
    const checks = await job.plain(plan);
    checksBySource.set(plan.source, checks);

    const pending = new Set(
      checks.flatMap((check) =>
        check.verdict.outcome === "needs_browser" ? [check.sample.destination.href] : [],
      ),
    );

    queues.push(groups(plan.samples).filter((group) => pending.has(group.href)));
  }

  let remainingMs = 240_000;

  for (let i = 0; i < 3; i++) {
    for (const queue of queues) {
      const group = queue[i];

      if (!group || remainingMs < 45_000) continue;
      const rendered = await job.browser(group);
      remainingMs -= rendered.browserMs;

      for (const [index, sample] of group.samples.entries()) {
        const check = checksBySource.get(sample.source)?.find((c) => c.sample.vin === sample.vin);
        const verdict = rendered.verdicts[index];

        if (!check || !verdict) throw new Error("Missing browser verdict for sampled vehicle.");

        if (check.verdict.outcome === "needs_browser") check.verdict = verdict;
      }
    }
  }

  const results = plans.map((plan): SourceResult => {
    const source = plan.source;

    if (plan.kind === "skipped")
      return {
        source,
        outcome: plan.reason === "no_live_vehicles" ? "inconclusive" : "skipped",
        detail: { kind: "skipped", reason: plan.reason },
      };
    const checks = checksBySource.get(source) ?? [];

    const samples = plan.samples.map((sample) => {
      const checked = checks.find((c) => c.sample.vin === sample.vin);

      if (!checked) throw new Error("Missing plain verdict for sampled vehicle.");

      const verdict =
        checked.verdict.outcome === "needs_browser"
          ? fallback(checked.verdict, "The daily browser budget is spent.")
          : checked.verdict;

      return {
        vin: sample.vin,
        locationCode: sample.locationCode,
        locationName: sample.locationName,
        kind: sample.destination.kind,
        href: sample.destination.href,
        verdict,
      };
    });

    return {
      source,
      outcome: aggregate(samples, plan.unlinked.length),
      detail: { kind: "checked", samples, unlinked: plan.unlinked },
    };
  });

  await job.record(results);
}
