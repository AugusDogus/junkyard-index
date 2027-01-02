import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createClient, type Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { Effect } from "effect";
import { kernelBrowserUsage } from "~/schema";
import { DocumentTransport, type BrowserSessions } from "./document-transport";
import { KernelApiError } from "./kernel-sessions";
import {
  KERNEL_DAILY_BUDGET_USD,
  KERNEL_MAX_BROWSER_MS,
  KERNEL_MONTHLY_BUDGET_USD,
  KERNEL_USD_PER_SECOND,
  KernelBudgetSpent,
  kernelDailyBudgetUsd,
  KernelUsage,
  type MeteredKernelSource,
} from "./kernel-usage";
import {
  KernelPendingChunk,
  type KernelUsageEntry,
} from "./kernel-usage-store";
import { ProviderCapacityDeferred } from "./provider-chunk-clock";

let client: Client;
beforeEach(async () => {
  client = createClient({ url: ":memory:" });
  await client.executeMultiple(`
    create table kernel_browser_usage (
      id text primary key not null, source text not null, mode text not null,
      started_at integer not null, ended_at integer,
      check (mode in ('headless', 'headful')),
      check (ended_at is null or ended_at >= started_at)
    );
    create index kernel_browser_usage_source_idx on kernel_browser_usage (source, started_at);
  `);
});
afterEach(() => client.close());

/** Fake Kernel sessions that record creates and deletes. */
function fakeSessions(
  options: { create?: () => Promise<never>; stop?: () => Promise<never> } = {},
) {
  const calls: string[] = [];
  let created = 0;
  const sessions: BrowserSessions = {
    provider: "kernel",
    lease: Effect.void,
    create: async () => {
      calls.push("create");
      if (options.create) return options.create();
      created += 1;
      return { id: `browser-${created}`, wsEndpoint: "wss://kernel.invalid" };
    },
    stop: async (id) => {
      calls.push(`stop ${id}`);
      if (options.stop) return options.stop();
    },
    connect: () => Promise.reject(new Error("not used")),
  };
  return { sessions, calls };
}

const at = (iso: string) => new Date(iso);
const headful = KERNEL_USD_PER_SECOND.headful;

async function insertUsage(
  id: string,
  startedAt: string,
  endedAt: string | null,
  source = "upullrparts",
  mode: "headless" | "headful" = "headful",
) {
  await client.execute({
    sql: "insert into kernel_browser_usage (id, source, mode, started_at, ended_at) values (?, ?, ?, ?, ?)",
    args: [
      id,
      source,
      mode,
      Date.parse(startedAt),
      endedAt === null ? null : Date.parse(endedAt),
    ],
  });
}

describe("KernelUsage.monthToDateUsd", () => {
  test("bills each of the source's browsers this UTC month by its seconds at its mode's rate", async () => {
    await insertUsage(
      "last-month",
      "2026-10-31T23:00:00Z",
      "2026-10-31T23:10:00Z",
    );
    await insertUsage("a", "2026-11-02T07:00:00Z", "2026-11-02T07:01:00Z");
    await insertUsage("b", "2026-11-05T07:00:00Z", "2026-11-05T07:00:30Z");
    await insertUsage(
      "other",
      "2026-11-05T07:00:00Z",
      "2026-11-05T08:00:00Z",
      "bigd",
    );
    expect(
      await KernelUsage.monthToDateUsd(
        drizzle(client),
        "upullrparts",
        at("2026-11-20T00:00:00Z"),
      ),
    ).toBeCloseTo(90 * headful, 10);
  });

  test("counts a browser never closed until now, at most its longest possible life", async () => {
    await insertUsage("open", "2026-11-02T07:00:00Z", null);
    const db = drizzle(client);
    expect(
      await KernelUsage.monthToDateUsd(
        db,
        "upullrparts",
        at("2026-11-02T07:00:10Z"),
      ),
    ).toBeCloseTo(10 * headful, 10);
    // The container chunk timeout (240 s) plus Kernel's 60 s inactivity timeout.
    expect(KERNEL_MAX_BROWSER_MS).toBe(300_000);
    expect(
      await KernelUsage.monthToDateUsd(
        db,
        "upullrparts",
        at("2026-11-03T00:00:00Z"),
      ),
    ).toBeCloseTo(300 * headful, 10);
  });
});

describe("KernelUsage.metered", () => {
  test("records each browser from before its create to its delete", async () => {
    const { sessions, calls } = fakeSessions();
    let now = at("2026-11-02T07:00:00Z");
    const metered = KernelUsage.metered(sessions, {
      database: drizzle(client),
      source: "upullrparts",
      now: () => now,
    });
    const created = await metered.create();
    now = at("2026-11-02T07:01:00Z");
    await metered.stop(created.id);
    expect(calls).toEqual(["create", "stop browser-1"]);
    const rows = await drizzle(client)
      .select({
        source: kernelBrowserUsage.source,
        mode: kernelBrowserUsage.mode,
        startedAt: kernelBrowserUsage.startedAt,
        endedAt: kernelBrowserUsage.endedAt,
      })
      .from(kernelBrowserUsage);
    expect(rows).toEqual([
      {
        source: "upullrparts",
        mode: "headful",
        startedAt: Date.parse("2026-11-02T07:00:00Z"),
        endedAt: Date.parse("2026-11-02T07:01:00Z"),
      },
    ]);
  });

  test("counts nothing for a create Kernel refused, and passes its refusal on", async () => {
    const refusal = new KernelApiError({
      operation: "create",
      status: 429,
      code: "org_limit_exceeded",
      detail: "full",
    });
    const { sessions } = fakeSessions({
      create: () => Promise.reject(refusal),
    });
    const metered = KernelUsage.metered(sessions, {
      database: drizzle(client),
      source: "upullrparts",
      now: () => at("2026-11-02T07:00:00Z"),
    });
    await expect(metered.create()).rejects.toBe(refusal);
    expect(
      await KernelUsage.monthToDateUsd(
        drizzle(client),
        "upullrparts",
        at("2026-11-03T00:00:00Z"),
      ),
    ).toBe(0);
  });

  test("counts a browser whose delete failed until Kernel's inactivity timeout deletes it", async () => {
    const { sessions } = fakeSessions({
      stop: () => Promise.reject(new Error("delete failed")),
    });
    const metered = KernelUsage.metered(sessions, {
      database: drizzle(client),
      source: "upullrparts",
      now: () => at("2026-11-02T07:00:00Z"),
    });
    const created = await metered.create();
    await expect(metered.stop(created.id)).rejects.toThrow("delete failed");
    expect(
      await KernelUsage.monthToDateUsd(
        drizzle(client),
        "upullrparts",
        at("2026-11-03T00:00:00Z"),
      ),
    ).toBeCloseTo(60 * headful, 10);
  });

  test("opens no browser once the month's spend reaches the budget, until the next month", async () => {
    // $1.80 at $0.48 an hour is 13,500 headful seconds.
    expect(KERNEL_MONTHLY_BUDGET_USD.upullrparts).toBe(1.8);
    await insertUsage("spent", "2026-11-02T00:00:00Z", "2026-11-02T03:45:00Z");
    const { sessions, calls } = fakeSessions();
    let now = at("2026-11-20T07:00:00Z");
    const metered = KernelUsage.metered(sessions, {
      database: drizzle(client),
      source: "upullrparts",
      now: () => now,
    });
    const refused = await metered.create().then(
      () => null,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(KernelBudgetSpent);
    expect(calls).toEqual([]);
    expect(
      String(refused instanceof KernelBudgetSpent && refused.message),
    ).toBe(
      "U Pull R Parts has spent $1.80 of its $1.80 monthly Kernel budget since 2026-11-01 (kernel_browser_usage), so no browser was opened and the other Kernel sources keep the rest of Kernel's credit. Its chunks defer, opening no browser, until 2026-12-01, and a run still deferred after three hours fails, so the source shows as failing until then; raise KERNEL_MONTHLY_BUDGET_USD in kernel-usage.ts only if the Kernel dashboard shows credit to spare.",
    );

    now = at("2026-12-01T07:00:00Z");
    await metered.create();
    expect(calls).toEqual(["create"]);
  });

  test("opens no browser once the UTC day's spend reaches its daily cap, until the next day", async () => {
    // $0.25 at $0.48 an hour is 1,875 headful seconds.
    expect(KERNEL_DAILY_BUDGET_USD.upullrparts).toBe(0.25);
    await insertUsage(
      "yesterday",
      "2026-11-23T07:00:00Z",
      "2026-11-23T08:00:00Z",
    );
    await insertUsage("today", "2026-11-24T07:00:00Z", "2026-11-24T07:31:15Z");
    const { sessions, calls } = fakeSessions();
    let now = at("2026-11-24T09:00:00Z");
    const metered = KernelUsage.metered(sessions, {
      database: drizzle(client),
      source: "upullrparts",
      now: () => now,
    });
    const refused = await metered.create().then(
      () => null,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(KernelBudgetSpent);
    expect(calls).toEqual([]);
    expect(
      String(refused instanceof KernelBudgetSpent && refused.message),
    ).toBe(
      "U Pull R Parts has spent $0.25 of its $0.25 daily Kernel cap since 2026-11-24 00:00 UTC (kernel_browser_usage), so no browser was opened; a full day's crawl costs about $0.02 to $0.05, so its chunks are most likely failing and retrying. Its chunks defer, opening no browser, until the cap resets at 2026-11-25 00:00 UTC; a run still deferred after three hours fails and the next scheduled run tries again, and prior inventory is preserved. Read the run's errors in /admin before raising KERNEL_DAILY_BUDGET_USD in kernel-usage.ts.",
    );

    now = at("2026-11-25T07:00:00Z");
    await metered.create();
    expect(calls).toEqual(["create"]);
  });

  test("counts the Worker's rows for lost U Pull R Parts chunks toward both caps, and never as URG's lost chunks", async () => {
    // `KernelPendingChunk.begin` in edge's `kernel-pending-chunk.ts`.
    const lostChunk = (n: number, startedAt: string): KernelUsageEntry => ({
      id: `kernel-chunk:upullrparts:run-${n}`,
      source: "upullrparts",
      mode: "headful",
      startedAt: Date.parse(startedAt),
      endedAt: Date.parse(startedAt) + 240_000,
    });
    const capAfter = (rows: readonly KernelUsageEntry[]) =>
      KernelUsage.capReached(
        KernelUsage.inMemory(rows),
        "upullrparts",
        at("2026-11-24T23:00:00Z"),
      );
    // Each is $0.032, so the eighth in a day passes $0.25.
    const today = Array.from({ length: 8 }, (_, n) =>
      lostChunk(n, `2026-11-24T0${n}:00:00Z`),
    );
    expect(await capAfter(today.slice(1))).toBeNull();
    expect(await capAfter(today)).toMatchObject({ cap: "daily" });
    const month = Array.from({ length: 57 }, (_, n) =>
      lostChunk(
        n,
        `2026-11-${String((n % 20) + 1).padStart(2, "0")}T12:00:00Z`,
      ),
    );
    expect(await capAfter(month)).toMatchObject({ cap: "monthly" });
    expect(today.some(KernelPendingChunk.isLost)).toBe(false);
  });

  test("defers the chunk, not fails it, when the budget is spent", async () => {
    await insertUsage("spent", "2026-11-02T00:00:00Z", "2026-11-03T00:00:00Z");
    const { sessions } = fakeSessions();
    const metered = KernelUsage.metered(sessions, {
      database: drizzle(client),
      source: "upullrparts",
      now: () => at("2026-11-20T07:00:00Z"),
    });
    const result = await Effect.runPromise(
      Effect.either(Effect.scoped(DocumentTransport.acquireSession(metered))),
    );
    expect(result).toMatchObject({ _tag: "Left" });
    const error = result._tag === "Left" ? result.left : null;
    expect(error).toBeInstanceOf(ProviderCapacityDeferred);
    expect(error?.message).toContain("until 2026-12-01");
  });
});

describe("URG's daily cap on January 2, 2027", () => {
  test("is $1.50 for that UTC day only, and no other cap changes", () => {
    const urg = (iso: string) => kernelDailyBudgetUsd("urgiis", at(iso));
    expect(urg("2027-01-01T23:59:59.999Z")).toBe(0.9);
    expect(urg("2027-01-02T00:00:00Z")).toBe(1.5);
    expect(urg("2027-01-02T23:59:59.999Z")).toBe(1.5);
    expect(urg("2027-01-03T00:00:00Z")).toBe(0.9);
    expect(KERNEL_MONTHLY_BUDGET_USD.urgiis).toBe(12);
    const others: MeteredKernelSource[] = [
      "upullrparts",
      "six03",
      "citymotors",
      "allied",
    ];
    for (const source of others)
      expect(kernelDailyBudgetUsd(source, at("2027-01-02T12:00:00Z"))).toBe(
        KERNEL_DAILY_BUDGET_USD[source],
      );
  });

  test("decides when URG stops, and is the cap it reports", async () => {
    // $1.00 at $0.48 an hour is 7,500 headful seconds.
    const spend = (day: string, hours: number) => ({
      id: day,
      source: "urgiis",
      mode: "headful" as const,
      startedAt: at(`${day}T01:00:00Z`).getTime(),
      endedAt: at(`${day}T01:00:00Z`).getTime() + hours * 3_600_000,
    });
    const reached = (day: string, hours: number) =>
      KernelUsage.capReached(
        KernelUsage.inMemory([spend(day, hours)]),
        "urgiis",
        at(`${day}T23:59:00Z`),
      );
    const dollar = 1 / 0.48;
    for (const day of ["2027-01-01", "2027-01-03"])
      expect(await reached(day, dollar)).toMatchObject({
        cap: "daily",
        budgetUsd: 0.9,
      });
    expect(await reached("2027-01-02", dollar)).toBeNull();
    const spent = await reached("2027-01-02", 1.51 * dollar);
    expect(spent).toMatchObject({ cap: "daily", budgetUsd: 1.5 });
    expect(spent?.message).toContain("of its $1.50 daily Kernel cap");
  });
});

describe("603 Kernel caps", () => {
  test("each metered source spends only its own budgets: $3.90 of the $5 monthly credit plus Allied's $2.30 and URG's $12 caps on approved paid usage", async () => {
    expect(KERNEL_MONTHLY_BUDGET_USD).toEqual({
      upullrparts: 1.8,
      six03: 0.6,
      citymotors: 1.5,
      allied: 2.3,
      urgiis: 12,
    });
    // With the unmetered sources' $0.94, every cap together fits the $5 credit
    // plus the $15 cap in Kernel's own dashboard. At that cap all sources stop.
    expect(
      Object.values(KERNEL_MONTHLY_BUDGET_USD).reduce((a, b) => a + b, 0.94),
    ).toBeLessThanOrEqual(20);
    expect(KERNEL_DAILY_BUDGET_USD).toEqual({
      upullrparts: 0.25,
      six03: 0.15,
      citymotors: 0.15,
      allied: 0.15,
      urgiis: 0.9,
    });
    // U Pull R Parts has spent its whole daily cap; 603 has spent nothing.
    await insertUsage("today", "2026-11-24T07:00:00Z", "2026-11-24T07:31:15Z");
    const { sessions, calls } = fakeSessions();
    const metered = KernelUsage.metered(sessions, {
      database: drizzle(client),
      source: "six03",
      now: () => at("2026-11-24T09:00:00Z"),
    });
    await metered.create();
    expect(calls).toEqual(["create"]);
  });

  test("603 opens no browser once its UTC day's headless spend reaches its daily cap", async () => {
    // $0.15 at $0.06 an hour is 9,000 headless seconds.
    await insertUsage(
      "cold-census",
      "2026-11-24T07:00:00Z",
      "2026-11-24T09:30:00Z",
      "six03",
      "headless",
    );
    const { sessions, calls } = fakeSessions();
    const metered = KernelUsage.metered(sessions, {
      database: drizzle(client),
      source: "six03",
      now: () => at("2026-11-24T10:00:00Z"),
    });
    const refused = await metered.create().then(
      () => null,
      (error: unknown) => error,
    );
    expect(calls).toEqual([]);
    expect(
      String(refused instanceof KernelBudgetSpent && refused.message),
    ).toBe(
      "603 Auto Salvage has spent $0.15 of its $0.15 daily Kernel cap since 2026-11-24 00:00 UTC (kernel_browser_usage), so no browser was opened; a full day's crawl costs about $0.01, or about $0.05 for a cold census, so its chunks are most likely failing and retrying. Its chunks defer, opening no browser, until the cap resets at 2026-11-25 00:00 UTC; a run still deferred after three hours fails and the next scheduled run tries again, and prior inventory is preserved. Read the run's errors in /admin before raising KERNEL_DAILY_BUDGET_USD in kernel-usage.ts.",
    );
  });
});

describe("DocumentTransport.meteredSourceSessions", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });
  const keys = { hyperbrowserApiKey: "h", kernelApiKey: "k" };

  test.each(["six03"] as const)(
    "%s's Kernel browsers are recorded headless in kernel_browser_usage",
    async (source) => {
      const requests: string[] = [];
      globalThis.fetch = Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          requests.push(`${init?.method ?? "GET"} ${String(input)}`);
          return init?.method === "DELETE"
            ? new Response(null, { status: 200 })
            : Response.json({
                session_id: "kernel-1",
                cdp_ws_url: "wss://kernel.invalid/cdp",
              });
        },
        { preconnect: originalFetch.preconnect },
      );
      const sessions = DocumentTransport.meteredSourceSessions(
        source,
        keys,
        drizzle(client),
        "page",
      );
      expect(sessions.provider).toBe("kernel");
      const created = await sessions.create();
      await sessions.stop(created.id);
      expect(requests).toEqual([
        "POST https://api.onkernel.com/browsers",
        "DELETE https://api.onkernel.com/browsers/kernel-1",
      ]);
      const rows = await drizzle(client)
        .select({
          source: kernelBrowserUsage.source,
          mode: kernelBrowserUsage.mode,
          endedAt: kernelBrowserUsage.endedAt,
        })
        .from(kernelBrowserUsage);
      expect(rows).toEqual([
        { source, mode: "headless", endedAt: expect.any(Number) },
      ]);
    },
  );

  test.each([["six03", 0.6, "603 Auto Salvage"]] as const)(
    "%s sends nothing to Kernel once its monthly budget is spent",
    async (source, budgetUsd, name) => {
      const now = new Date();
      const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
      const seconds = Math.ceil(budgetUsd / KERNEL_USD_PER_SECOND.headless);
      await client.execute({
        sql: "insert into kernel_browser_usage (id, source, mode, started_at, ended_at) values ('spent', ?, 'headless', ?, ?)",
        args: [source, monthStart, monthStart + seconds * 1_000],
      });
      globalThis.fetch = Object.assign(
        async () => {
          throw new Error("sent a request to Kernel");
        },
        { preconnect: originalFetch.preconnect },
      );
      const refused = await DocumentTransport.meteredSourceSessions(
        source,
        keys,
        drizzle(client),
        "page",
      )
        .create()
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(refused).toBeInstanceOf(KernelBudgetSpent);
      expect(
        String(refused instanceof KernelBudgetSpent && refused.message),
      ).toStartWith(
        `${name} has spent $${budgetUsd.toFixed(2)} of its $${budgetUsd.toFixed(2)} monthly Kernel budget`,
      );
    },
  );
});

describe("City Motors Kernel caps", () => {
  test("City Motors opens no browser once its UTC day's headless spend reaches its daily cap", async () => {
    // $0.15 at $0.06 an hour is 9,000 headless seconds.
    await insertUsage(
      "retried-census",
      "2026-11-25T07:00:00Z",
      "2026-11-25T09:30:00Z",
      "citymotors",
      "headless",
    );
    const { sessions, calls } = fakeSessions();
    const metered = KernelUsage.metered(sessions, {
      database: drizzle(client),
      source: "citymotors",
      now: () => at("2026-11-25T10:00:00Z"),
    });
    const refused = await metered.create().then(
      () => null,
      (error: unknown) => error,
    );
    expect(calls).toEqual([]);
    expect(
      String(refused instanceof KernelBudgetSpent && refused.message),
    ).toBe(
      "City Motors has spent $0.15 of its $0.15 daily Kernel cap since 2026-11-25 00:00 UTC (kernel_browser_usage), so no browser was opened; a full day's crawl costs about $0.01, or about $0.04 for a cold census, so its chunks are most likely failing and retrying. Its chunks defer, opening no browser, until the cap resets at 2026-11-26 00:00 UTC; a run still deferred after three hours fails and the next scheduled run tries again, and prior inventory is preserved. Read the run's errors in /admin before raising KERNEL_DAILY_BUDGET_USD in kernel-usage.ts.",
    );
  });

  test("retries transient database errors when closing a kernel_browser_usage row", async () => {
    const database = drizzle(client);
    const originalUpdate = database.update.bind(database);
    let updateCalls = 0;
    database.update = ((table: Parameters<typeof database.update>[0]) => {
      updateCalls += 1;
      if (updateCalls === 1) {
        return {
          set: () => ({
            where: () => Promise.reject(new Error("transient Turso 503")),
          }),
        } as unknown as ReturnType<typeof database.update>;
      }
      return originalUpdate(table);
    }) as typeof database.update;

    const { sessions } = fakeSessions();
    let clock = at("2026-12-18T16:00:00Z").getTime();
    const metered = KernelUsage.metered(sessions, {
      database,
      source: "six03",
      now: () => new Date(clock),
    });
    const session = await metered.create();
    clock += 25_000;
    await metered.stop(session.id);

    expect(updateCalls).toBe(2);
    const rows = await database
      .select({ endedAt: kernelBrowserUsage.endedAt })
      .from(kernelBrowserUsage);
    expect(rows).toEqual([{ endedAt: at("2026-12-18T16:00:25Z").getTime() }]);
  });

  test("fails closed on unreadable Kernel ledger: refuses Kernel browser allocation and never overwrites ledger state", async () => {
    const { sessions, calls } = fakeSessions();
    let recordStartCalls = 0;
    let recordEndCalls = 0;
    const unreadableStore = {
      async listSince(): Promise<never> {
        throw new Error("R2 GET 503 reading kernel_browser_usage");
      },
      async recordStart() {
        recordStartCalls += 1;
      },
      async recordEnd() {
        recordEndCalls += 1;
      },
    };

    const metered = KernelUsage.metered(sessions, {
      database: unreadableStore,
      source: "six03",
      now: () => at("2026-12-27T01:00:00Z"),
    });

    const refused = await metered.create().then(
      () => null,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(Error);
    expect((refused as { _tag?: string })._tag).toBe("KernelLedgerUnreadable");
    expect(calls).toEqual([]);
    expect(recordStartCalls).toBe(0);
    expect(recordEndCalls).toBe(0);

    // DocumentTransport.acquireSession defers cleanly without opening a Kernel browser.
    const deferred = await Effect.runPromise(
      Effect.either(Effect.scoped(DocumentTransport.acquireSession(metered))),
    );
    expect(deferred._tag).toBe("Left");
    const err = deferred._tag === "Left" ? deferred.left : null;
    expect(err).toBeInstanceOf(ProviderCapacityDeferred);
    expect(calls).toEqual([]);
    expect(recordStartCalls).toBe(0);

    // Null backing with no scoped store also fails closed (never counts as $0).
    const unconfiguredMetered = KernelUsage.metered(sessions, {
      database: null,
      source: "six03",
      now: () => at("2026-12-27T01:00:00Z"),
    });
    const unconfiguredRefused = await unconfiguredMetered.create().then(
      () => null,
      (error: unknown) => error,
    );
    expect((unconfiguredRefused as { _tag?: string })._tag).toBe(
      "KernelLedgerUnreadable",
    );
    expect(calls).toEqual([]);
  });
});
