import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createClient } from "@libsql/client";
import type * as Sentry from "@sentry/nextjs";
import { drizzle } from "drizzle-orm/libsql";
import type { LinkVerdict } from "./provider-link-check";
import { ProviderLinkAlerts } from "./provider-link-alerts";
import {
  ProviderLinkStatus,
  type StoredSourceCheck,
} from "./provider-link-status";

type SentryEvent = Parameters<typeof Sentry.captureEvent>[0];

const RUN_AT = new Date("2026-12-02T16:30:00Z");
const NOW = new Date("2026-12-02T17:00:00Z");
const HOUR = 60 * 60 * 1000;

const homepage: LinkVerdict = {
  outcome: "fail",
  reason: "generic_homepage",
  evidence: {
    via: "http",
    finalUrl: "https://upullyards.com/",
    status: 200,
    matched: [],
    excerpt: "U Pull Yards | Home",
  },
};
const challenge: LinkVerdict = {
  outcome: "inconclusive",
  reason: "challenge",
  evidence: {
    via: "browser",
    finalUrl: "https://bigd.example/inventory",
    status: 403,
    matched: [],
    excerpt: "Just a moment...",
  },
};

function row(
  source: string,
  outcome: StoredSourceCheck["outcome"],
  options: {
    streak?: number;
    checkedAt?: Date;
    samples?: readonly LinkVerdict[];
  } = {},
): StoredSourceCheck {
  const checkedAt = options.checkedAt ?? RUN_AT;
  return {
    source,
    outcome,
    streak: options.streak ?? 1,
    since: new Date(
      checkedAt.getTime() - ((options.streak ?? 1) - 1) * 24 * HOUR,
    ),
    checkedAt,
    detail: {
      kind: "checked",
      samples: (options.samples ?? []).map((verdict, index) => ({
        vin: `1FTRX18W1XKA0000${index}`,
        locationCode: `yard-${index}`,
        locationName: `Yard ${index}`,
        kind: "inventory" as const,
        href: `https://${source}.example/vehicle/${index}`,
        verdict,
      })),
      unlinked: [],
    },
  };
}

function eventsFor(rows: readonly StoredSourceCheck[]) {
  return ProviderLinkAlerts.forRun(
    ProviderLinkStatus.evaluate(rows, NOW),
    RUN_AT,
  );
}

describe("provider link Sentry events for a recorded run", () => {
  test("one error event per failing source, fingerprinted by source and outcome, with each link's evidence", () => {
    const events = eventsFor([
      row("pyp", "pass"),
      row("autorecycler", "fail", { samples: [homepage, homepage] }),
    ]);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      message: "autorecycler provider links failing",
      level: "error",
      fingerprint: ["provider-link", "autorecycler", "fail"],
      tags: {
        failure_category: "provider-link",
        ingestion_source: "autorecycler",
        provider_link_outcome: "fail",
        workflow: "provider-link-monitor",
      },
      extra: {
        runAt: RUN_AT.toISOString(),
        runs: 1,
        runbook: "docs/runbooks/provider-link-monitor.md",
        samples: [
          {
            href: "https://autorecycler.example/vehicle/0",
            outcome: "fail",
            reason: "generic_homepage",
            via: "http",
            finalUrl: "https://upullyards.com/",
            status: 200,
            excerpt: "U Pull Yards | Home",
          },
          { href: "https://autorecycler.example/vehicle/1" },
        ],
      },
    });
  });

  test("degraded only from its second run in a row, inconclusive only from its third", () => {
    expect(
      eventsFor([
        row("urgiis", "degraded", { samples: [homepage] }),
        row("bigd", "inconclusive", { streak: 2, samples: [challenge] }),
      ]),
    ).toEqual([]);

    const events = eventsFor([
      row("urgiis", "degraded", { streak: 2, samples: [homepage] }),
      row("bigd", "inconclusive", { streak: 3, samples: [challenge] }),
    ]);
    expect(events.map((event) => [event.message, event.fingerprint])).toEqual([
      [
        "urgiis provider links degraded 2 runs in a row",
        ["provider-link", "urgiis", "degraded"],
      ],
      [
        "bigd provider links inconclusive 3 runs in a row",
        ["provider-link", "bigd", "inconclusive"],
      ],
    ]);
    expect(events[1]?.extra).toMatchObject({
      runs: 3,
      samples: [{ reason: "challenge", status: 403, via: "browser" }],
    });
  });

  test("nothing for healthy, partial or skipped sources", () => {
    expect(
      eventsFor([
        row("pyp", "pass"),
        row("row52", "partial"),
        row("aero", "skipped"),
      ]),
    ).toEqual([]);
  });

  test("only sources this run recorded, not an earlier run's rows", () => {
    expect(
      eventsFor([
        row("pyp", "pass"),
        row("michigantruck", "fail", {
          checkedAt: new Date(RUN_AT.getTime() - 20 * HOUR),
        }),
      ]),
    ).toEqual([]);
  });

  test("a retried record step builds the same event ids, so Sentry keeps one event per source and run", () => {
    const rows = [row("autorecycler", "fail"), row("pyp", "fail")];
    const first = eventsFor(rows);
    const retried = eventsFor(rows);

    expect(first.map((event) => event.event_id)).toEqual(
      retried.map((event) => event.event_id),
    );
    expect(first[0]?.event_id).toMatch(/^[0-9a-f]{32}$/);
    expect(first[0]?.event_id).not.toBe(first[1]?.event_id);
    const nextRun = ProviderLinkAlerts.forRun(
      ProviderLinkStatus.evaluate(
        [row("autorecycler", "fail", { checkedAt: NOW })],
        NOW,
      ),
      NOW,
    );
    expect(nextRun[0]?.event_id).not.toBe(first[0]?.event_id);
  });
});

test("a recorded and re-recorded run reports its failing source once per id", async () => {
  const client = createClient({ url: ":memory:" });
  await client.executeMultiple(
    readFileSync(
      new URL("../../../drizzle/0038_provider_link_check.sql", import.meta.url),
      "utf8",
    ).replaceAll("--> statement-breakpoint", ""),
  );
  const database = drizzle(client);
  const runAt = new Date("2026-12-02T16:30:00.123Z");
  const results = [
    {
      source: "autorecycler",
      outcome: "fail" as const,
      detail: {
        kind: "checked" as const,
        samples: [homepage, homepage].map((verdict, index) => ({
          vin: `VIN${index}`,
          locationCode: "yard-1",
          locationName: "Yard",
          kind: "inventory" as const,
          href: "https://autorecycler.example/vehicle/1",
          verdict,
        })),
        unlinked: [],
      },
    },
  ];
  const recordAndBuild = async () => {
    await ProviderLinkStatus.record(database, results, runAt);
    return ProviderLinkAlerts.forRun(
      ProviderLinkStatus.evaluate(
        await ProviderLinkStatus.load(database),
        new Date(runAt.getTime() + HOUR),
      ),
      runAt,
    );
  };

  const first = await recordAndBuild();
  const retried = await recordAndBuild();
  client.close();

  expect(first.map((event) => event.fingerprint)).toEqual([
    ["provider-link", "autorecycler", "fail"],
  ]);
  expect(retried.map((event) => event.event_id)).toEqual(
    first.map((event) => event.event_id),
  );
});

describe("provider link monitor overdue event", () => {
  test("one event when no run was recorded in 30 hours", () => {
    const stale = new Date(NOW.getTime() - 31 * HOUR);
    const event = ProviderLinkAlerts.forOverdue(
      ProviderLinkStatus.evaluate(
        [row("pyp", "pass", { checkedAt: stale })],
        NOW,
      ),
      NOW,
    );
    expect(event).toMatchObject({
      message: `Provider link monitor overdue: no run recorded since ${stale.toISOString()}`,
      level: "error",
      fingerprint: ["provider-link", "monitor", "overdue"],
      tags: {
        failure_category: "provider-link",
        workflow: "provider-link-monitor",
      },
      extra: {
        checkedAt: stale.toISOString(),
        runbook: "docs/runbooks/provider-link-monitor.md",
      },
    });
    expect(event?.event_id).toMatch(/^[0-9a-f]{32}$/);
  });

  test("an event before the first recorded run, as the status endpoint fails then", () => {
    expect(
      ProviderLinkAlerts.forOverdue(ProviderLinkStatus.evaluate([], NOW), NOW),
    ).toMatchObject({
      message: "Provider link monitor overdue: no run recorded yet",
      extra: { checkedAt: null },
    });
  });

  test("nothing when a run was recorded in the last 30 hours", () => {
    expect(
      ProviderLinkAlerts.forOverdue(
        ProviderLinkStatus.evaluate([row("pyp", "fail")], NOW),
        NOW,
      ),
    ).toBeNull();
  });

  test("the same stale run on the same day keeps one event id; the next day reports again", () => {
    const report = ProviderLinkStatus.evaluate([], NOW);
    const again = ProviderLinkAlerts.forOverdue(
      report,
      new Date(NOW.getTime() + HOUR),
    );
    const nextDay = ProviderLinkAlerts.forOverdue(
      report,
      new Date(NOW.getTime() + 24 * HOUR),
    );
    expect(again?.event_id).toBe(
      ProviderLinkAlerts.forOverdue(report, NOW)?.event_id,
    );
    expect(nextDay?.event_id).not.toBe(again?.event_id);
  });
});

describe("sending provider link events", () => {
  test("sends every event and never throws when Sentry does", () => {
    const sent: SentryEvent[] = [];
    const logged = spyOn(console, "error").mockImplementation(() => {});
    const events = eventsFor([row("autorecycler", "fail"), row("pyp", "fail")]);

    expect(() =>
      ProviderLinkAlerts.send(events, (event) => {
        sent.push(event);
        if (sent.length === 1) throw new Error("Sentry transport down");
        return "event-id";
      }),
    ).not.toThrow();
    expect(sent).toHaveLength(2);
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });
});
