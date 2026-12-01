import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createClient, type Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import type { LinkVerdict } from "./provider-link-check";
import {
  ProviderLinkStatus,
  type SourceResult,
  type StoredSourceCheck,
} from "./provider-link-status";

const NOW = new Date("2026-12-02T17:00:00Z");
const HOUR = 60 * 60 * 1000;

const evidence = {
  via: "http" as const,
  finalUrl: "https://example.com/vehicle/1",
  status: 200,
  matched: [],
  excerpt: "Example",
};
const pass: LinkVerdict = { outcome: "pass", evidence };
const fail: LinkVerdict = {
  outcome: "fail",
  reason: "generic_homepage",
  evidence,
};
const inconclusive: LinkVerdict = {
  outcome: "inconclusive",
  reason: "challenge",
  evidence,
};

const sold: LinkVerdict = {
  outcome: "fail",
  reason: "vehicle_missing",
  evidence,
};

describe("a source's outcome from its samples", () => {
  test("fails when nothing passed and at least two samples failed, or every sample failed", () => {
    expect(ProviderLinkStatus.aggregate([fail, fail, fail])).toBe("fail");
    expect(ProviderLinkStatus.aggregate([fail, fail, inconclusive])).toBe(
      "fail",
    );
    expect(ProviderLinkStatus.aggregate([sold, sold, inconclusive])).toBe(
      "fail",
    );
    expect(ProviderLinkStatus.aggregate([sold])).toBe("fail");
    expect(ProviderLinkStatus.aggregate([pass, pass])).toBe("pass");
    expect(ProviderLinkStatus.aggregate([pass, inconclusive])).toBe("pass");
  });

  test("a structural failure beside a pass, or alone among inconclusive samples, is degraded", () => {
    expect(ProviderLinkStatus.aggregate([pass, fail, fail])).toBe("degraded");
    expect(ProviderLinkStatus.aggregate([pass, pass, fail])).toBe("degraded");
    expect(
      ProviderLinkStatus.aggregate([inconclusive, fail, inconclusive]),
    ).toBe("degraded");
  });

  test("a sold-car failure beside a pass is partial; alone among inconclusive samples, inconclusive", () => {
    expect(ProviderLinkStatus.aggregate([pass, sold, pass])).toBe("partial");
    expect(ProviderLinkStatus.aggregate([inconclusive, sold])).toBe(
      "inconclusive",
    );
  });

  test("rows without a usable link count as structural failures", () => {
    expect(ProviderLinkStatus.aggregate([pass, pass], 1)).toBe("degraded");
    expect(ProviderLinkStatus.aggregate([], 3)).toBe("fail");
    expect(ProviderLinkStatus.aggregate([])).toBe("skipped");
  });
});

function row(
  source: string,
  outcome: StoredSourceCheck["outcome"],
  options: { streak?: number; checkedHoursAgo?: number } = {},
): StoredSourceCheck {
  const checkedAt = new Date(
    NOW.getTime() - (options.checkedHoursAgo ?? 1) * HOUR,
  );
  return {
    source,
    outcome,
    streak: options.streak ?? 1,
    since: checkedAt,
    checkedAt,
    detail: { kind: "checked", samples: [], unlinked: [] },
  };
}

describe("the status endpoint's verdict", () => {
  test("healthy (200) when every source passed or was skipped, partial ones listed", () => {
    const report = ProviderLinkStatus.evaluate(
      [row("pyp", "pass"), row("row52", "partial"), row("aero", "skipped")],
      NOW,
    );
    expect(report).toMatchObject({
      status: "healthy",
      overdue: false,
      failing: [],
      inconclusive: [],
      partial: ["row52"],
    });
    expect(ProviderLinkStatus.httpStatus(report)).toBe(200);
  });

  test("unhealthy (503) when a source failed", () => {
    const report = ProviderLinkStatus.evaluate(
      [row("pyp", "pass"), row("autorecycler", "fail")],
      NOW,
    );
    expect(report).toMatchObject({
      status: "unhealthy",
      failing: ["autorecycler"],
    });
    expect(ProviderLinkStatus.httpStatus(report)).toBe(503);
  });

  test("an inconclusive source turns it unhealthy on its third run in a row", () => {
    const twoDays = ProviderLinkStatus.evaluate(
      [row("bigd", "inconclusive", { streak: 2 })],
      NOW,
    );
    expect(twoDays.status).toBe("healthy");
    const threeDays = ProviderLinkStatus.evaluate(
      [row("bigd", "inconclusive", { streak: 3 })],
      NOW,
    );
    expect(threeDays).toMatchObject({
      status: "unhealthy",
      inconclusive: [{ source: "bigd", runs: 3 }],
    });
  });

  test("unhealthy when no check finished in the last 30 hours, or ever", () => {
    expect(ProviderLinkStatus.evaluate([], NOW)).toMatchObject({
      status: "unhealthy",
      overdue: true,
      checkedAt: null,
    });
    expect(
      ProviderLinkStatus.evaluate(
        [row("pyp", "pass", { checkedHoursAgo: 31 })],
        NOW,
      ),
    ).toMatchObject({ status: "unhealthy", overdue: true });
  });

  test("a degraded source turns it unhealthy on its second run in a row", () => {
    expect(
      ProviderLinkStatus.evaluate([row("urgiis", "degraded")], NOW),
    ).toMatchObject({ status: "healthy", degraded: [] });
    expect(
      ProviderLinkStatus.evaluate(
        [row("urgiis", "degraded", { streak: 2 })],
        NOW,
      ),
    ).toMatchObject({
      status: "unhealthy",
      degraded: [{ source: "urgiis", runs: 2 }],
    });
  });

  test("a source the latest run no longer checked is listed but never fails the status", () => {
    const report = ProviderLinkStatus.evaluate(
      [
        row("pyp", "pass"),
        row("michigantruck", "fail", { checkedHoursAgo: 72 }),
      ],
      NOW,
    );
    expect(report).toMatchObject({
      status: "healthy",
      failing: [],
      notChecked: ["michigantruck"],
    });
  });
});

let client: Client;
beforeEach(async () => {
  client = createClient({ url: ":memory:" });
  await client.executeMultiple(
    readFileSync(
      new URL("../../../drizzle/0038_provider_link_check.sql", import.meta.url),
      "utf8",
    ).replaceAll("--> statement-breakpoint", ""),
  );
});
afterEach(() => client.close());

function result(source: string, verdicts: LinkVerdict[]): SourceResult {
  return {
    source,
    outcome: ProviderLinkStatus.aggregate(verdicts),
    detail: {
      kind: "checked",
      samples: verdicts.map((verdict, index) => ({
        vin: `VIN${index}`,
        locationCode: "yard-1",
        locationName: "Yard",
        kind: "inventory",
        href: "https://example.com/vehicle/1",
        verdict,
      })),
      unlinked: [],
    },
  };
}

describe("recording results", () => {
  test("each run overwrites a source's row, counting runs in a row with the same outcome", async () => {
    const database = drizzle(client);
    const day = (n: number) => new Date(NOW.getTime() + n * 24 * HOUR);

    await ProviderLinkStatus.record(
      database,
      [result("bigd", [inconclusive])],
      day(0),
    );
    await ProviderLinkStatus.record(
      database,
      [result("bigd", [inconclusive])],
      day(1),
    );
    await ProviderLinkStatus.record(
      database,
      [
        result("bigd", [inconclusive]),
        {
          source: "aero",
          outcome: "skipped",
          detail: { kind: "skipped", reason: "hidden" },
        },
      ],
      day(2),
    );
    let rows = await ProviderLinkStatus.load(database);
    expect(rows).toEqual([
      {
        source: "aero",
        outcome: "skipped",
        streak: 1,
        since: day(2),
        checkedAt: day(2),
        detail: { kind: "skipped", reason: "hidden" },
      },
      {
        source: "bigd",
        outcome: "inconclusive",
        streak: 3,
        since: day(0),
        checkedAt: day(2),
        detail: result("bigd", [inconclusive]).detail,
      },
    ]);
    expect(ProviderLinkStatus.evaluate(rows, day(2)).status).toBe("unhealthy");

    // A retried record step writes the same run again: no new run counted.
    await ProviderLinkStatus.record(
      database,
      [result("bigd", [inconclusive])],
      day(2),
    );
    rows = await ProviderLinkStatus.load(database);
    expect(rows.find((stored) => stored.source === "bigd")).toMatchObject({
      streak: 3,
      since: day(0),
    });

    await ProviderLinkStatus.record(database, [result("bigd", [pass])], day(3));
    rows = await ProviderLinkStatus.load(database);
    expect(rows.find((stored) => stored.source === "bigd")).toMatchObject({
      outcome: "pass",
      streak: 1,
      since: day(3),
    });
  });

  test("an unreadable samples column keeps the row's outcome", async () => {
    await client.execute(
      "insert into provider_link_check values ('pyp', 'fail', 1, 0, 0, 'not json')",
    );
    const [stored] = await ProviderLinkStatus.load(drizzle(client));
    expect(stored).toMatchObject({
      outcome: "fail",
      detail: { kind: "unreadable" },
    });
  });
});
