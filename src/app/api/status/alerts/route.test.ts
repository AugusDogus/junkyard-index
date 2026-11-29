import { expect, test } from "bun:test";

const ROUTE = new URL("./route.ts", import.meta.url).pathname;

/**
 * Calls GET /api/status/alerts while its status read fails `failures` times
 * with a Turso HTTP 502, in a child process so the module mocks stay out of
 * other test files. Resolves the response status and how many reads ran.
 * With `recentIntents` (JSON, `since` as an ISO string), alerts are enabled
 * and the read returns those intents after yesterday's completed check.
 */
async function check(
  failures: number,
  recentIntents?: { since: string; groups: unknown[]; recipients: number },
) {
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `
      import { mock } from "bun:test";
      const { LibsqlError } = await import("@libsql/client/web");
      const { DrizzleQueryError } = await import("drizzle-orm");
      let reads = 0;
      mock.module("~/lib/db", () => ({ db: {} }));
      mock.module("~/server/alerts/search-alerts-flag", () => ({
        SearchAlertsFlag: { mode: async () => ${JSON.stringify(recentIntents === undefined ? "disabled" : "enabled")} },
      }));
      mock.module("~/server/alerts/durable-alert-delivery-runtime", () => ({
        DELIVERY_LEASE_MS: 1000,
      }));
      const { AlertStatus } = await import("~/server/alerts/alert-status");
      mock.module("~/server/alerts/alert-status", () => ({
        AlertStatus: {
          ...AlertStatus,
          load: async (_db, _now, mode) => {
            reads += 1;
            if (reads <= ${failures}) {
              const cause = Object.assign(new Error("Server returned HTTP status 502"), { status: 502 });
              // Drizzle wraps every failed query, as in production.
          throw new DrizzleQueryError("select", [], new LibsqlError(cause.message, "SERVER_ERROR", undefined, undefined, cause));
            }
            const recent = ${JSON.stringify(recentIntents ?? null)};
            if (recent === null) {
              return { mode, lastCompletedDay: null, openedChecks: [], oldestDeliverableAt: null, recentIntents: null, failingSends: null };
            }
            const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
            return {
              mode,
              lastCompletedDay: yesterday.toISOString().slice(0, 10),
              openedChecks: [],
              oldestDeliverableAt: null,
              recentIntents: { ...recent, since: new Date(recent.since) },
              failingSends: [],
            };
          },
        },
      }));
      const { GET } = await import(${JSON.stringify(ROUTE)});
      const result = await GET().then(
        async (response) => ({
          status: response.status,
          ...(${JSON.stringify(recentIntents !== undefined)}
            ? { problems: (await response.json()).problems.length }
            : {}),
        }),
        (error) => ({ error: error.cause.message }),
      );
      console.log(JSON.stringify({ ...result, reads }));
    `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [output, errors, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`child exited ${exitCode}: ${errors}`);
  const parsed: unknown = JSON.parse(output.trim().split("\n").at(-1) ?? "");
  return parsed;
}

test("a one-off Turso 502 while reading alert status is retried, not a 500", async () => {
  expect(await check(1)).toEqual({ status: 200, reads: 2 });
});

test("alerts cancelled for an invalid payload are a 503, intended cancels a 200", async () => {
  const since = new Date(Date.now() - 30 * 60 * 60 * 1000).toISOString();
  const cancelled = (cancelReason: string, channel: string) => ({
    status: "cancelled",
    channel,
    cancelReason,
    intents: 2,
  });
  // 2026-11-26: the check completed and every intent was cancelled.
  expect(
    await check(0, {
      since,
      groups: [
        cancelled("invalid_intent_payload", "email"),
        cancelled("invalid_intent_payload", "discord"),
      ],
      recipients: 2,
    }),
  ).toEqual({ status: 503, problems: 2, reads: 1 });
  expect(
    await check(0, {
      since,
      groups: [cancelled("alert_channel_disabled", "email")],
      recipients: 1,
    }),
  ).toEqual({ status: 200, problems: 0, reads: 1 });
});

test("a sustained Turso outage still fails the check after bounded retries", async () => {
  expect(await check(5)).toEqual({
    error: "SERVER_ERROR: Server returned HTTP status 502",
    reads: 3,
  });
});
