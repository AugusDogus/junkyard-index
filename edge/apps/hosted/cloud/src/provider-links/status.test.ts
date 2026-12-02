import { describe, expect, test } from "bun:test";
import { evaluate, type RecordedSource } from "./status.ts";

const NOW = new Date("2026-12-02T17:00:00Z");
const HOUR = 3600000;

function row(
  source: string,
  outcome: RecordedSource["outcome"],
  options: { streak?: number; checkedHoursAgo?: number } = {},
): RecordedSource {
  const checkedAt = new Date(NOW.getTime() - (options.checkedHoursAgo ?? 1) * HOUR);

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
    const report = evaluate(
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
  });

  test("unhealthy (503) when a source failed", () => {
    const report = evaluate([row("pyp", "pass"), row("autorecycler", "fail")], NOW);
    expect(report).toMatchObject({
      status: "unhealthy",
      failing: ["autorecycler"],
    });
  });

  test("an inconclusive source turns it unhealthy on its third run in a row", () => {
    const twoDays = evaluate([row("bigd", "inconclusive", { streak: 2 })], NOW);
    expect(twoDays.status).toBe("healthy");
    const threeDays = evaluate([row("bigd", "inconclusive", { streak: 3 })], NOW);
    expect(threeDays).toMatchObject({
      status: "unhealthy",
      inconclusive: [{ source: "bigd", runs: 3 }],
    });
  });

  test("unhealthy when no check finished in the last 30 hours, or ever", () => {
    expect(evaluate([], NOW)).toMatchObject({
      status: "unhealthy",
      overdue: true,
      checkedAt: null,
    });
    expect(evaluate([row("pyp", "pass", { checkedHoursAgo: 31 })], NOW)).toMatchObject({
      status: "unhealthy",
      overdue: true,
    });
  });

  test("a degraded source turns it unhealthy on its second run in a row", () => {
    expect(evaluate([row("urgiis", "degraded")], NOW)).toMatchObject({
      status: "healthy",
      degraded: [],
    });
    expect(evaluate([row("urgiis", "degraded", { streak: 2 })], NOW)).toMatchObject({
      status: "unhealthy",
      degraded: [{ source: "urgiis", runs: 2 }],
    });
  });

  test("a source the latest run no longer checked is listed but never fails the status", () => {
    const report = evaluate(
      [row("pyp", "pass"), row("michigantruck", "fail", { checkedHoursAgo: 72 })],
      NOW,
    );

    expect(report).toMatchObject({
      status: "healthy",
      failing: [],
      notChecked: ["michigantruck"],
    });
  });
});
