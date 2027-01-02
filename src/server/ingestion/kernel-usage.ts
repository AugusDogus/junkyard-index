import { CONTAINER_CHUNK_TIMEOUT_MS } from "@junkyard-index/inventory/chunk-limits";
import { Data } from "effect";
import { and, eq, gte } from "drizzle-orm";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import { INGESTION_SOURCE_DISPLAY_NAMES } from "~/lib/ingestion-source";
import { kernelBrowserUsage } from "~/schema";
import type { BrowserSessions } from "./document-transport";
import {
  KERNEL_SESSION_TIMEOUT_SECONDS,
  KernelSessions,
  type KernelBrowserMode,
  type KernelSource,
} from "./kernel-sessions";
import {
  KernelLedgerUnreadable,
  KernelUsageStoreContext,
  type KernelUsageEntry,
  type KernelUsageStore,
} from "./kernel-usage-store";

export { KernelLedgerUnreadable };
export type { KernelUsageEntry, KernelUsageStore };

export type KernelUsageBacking = LibSQLDatabase | KernelUsageStore | null;

function isKernelUsageStore(
  value: KernelUsageBacking,
): value is KernelUsageStore {
  return (
    value !== null &&
    typeof (value as Partial<KernelUsageStore>).listSince === "function" &&
    typeof (value as Partial<KernelUsageStore>).recordStart === "function" &&
    typeof (value as Partial<KernelUsageStore>).recordEnd === "function"
  );
}

function fromLibSql(database: LibSQLDatabase): KernelUsageStore {
  return {
    async listSince(source, fromMs) {
      const rows = await database
        .select({
          id: kernelBrowserUsage.id,
          source: kernelBrowserUsage.source,
          mode: kernelBrowserUsage.mode,
          startedAt: kernelBrowserUsage.startedAt,
          endedAt: kernelBrowserUsage.endedAt,
        })
        .from(kernelBrowserUsage)
        .where(
          and(
            eq(kernelBrowserUsage.source, source),
            gte(kernelBrowserUsage.startedAt, fromMs),
          ),
        );
      return rows;
    },
    async recordStart(entry) {
      await database.insert(kernelBrowserUsage).values({
        id: entry.id,
        source: entry.source,
        mode: entry.mode,
        startedAt: entry.startedAt,
      });
    },
    async recordEnd(id, endedAt) {
      await database
        .update(kernelBrowserUsage)
        .set({ endedAt })
        .where(eq(kernelBrowserUsage.id, id));
    },
  };
}

function resolveStore(backing: KernelUsageBacking): KernelUsageStore {
  const scoped = KernelUsageStoreContext.current();
  if (scoped) return scoped;
  if (isKernelUsageStore(backing)) return backing;
  if (backing !== null) return fromLibSql(backing);
  return KernelUsageStoreContext.unreadable(
    "no Kernel usage ledger store is configured",
  );
}

/** Kernel's price per browser-second (November 2026): $0.06 an hour
 * headless, $0.48 an hour headful. */
export const KERNEL_USD_PER_SECOND: Readonly<
  Record<KernelBrowserMode, number>
> = {
  headless: 0.06 / 3_600,
  headful: 0.48 / 3_600,
};

/**
 * Month-to-date Kernel spend at which a source's chunks stop opening
 * browsers, by source. The organization's $5 monthly credit is shared with
 * the unmetered Big D, Northwest, Vander Haags and U Pull It Davie (about
 * $0.94 a month together), so the metered budgets stay within about $4: U
 * Pull R Parts may spend at most $1.80 of it (a healthy month is $0.50 to
 * $1.61), 603 $0.60 (a warm month is about $0.30, and each cold census after
 * a missed or failed run adds about $0.05) and City Motors $1.50 (a warm
 * census, reading only new, changed and swept donors, costs about $0.01, a
 * cold one reading all of them about $0.04, so even an all-cold 31-day month
 * is about $1.24 and the rest covers retries), whatever their crawls cost.
 * Allied's is paid usage beyond the credit, about $1.80 a month approved on
 * December 9, 2026: its daily census is about 145 four-page chunks, each one
 * browser billed 20 to 30 seconds (measured), so $0.05 to $0.07 a day and
 * $1.60 to $2.25 a month. Its $2.30 cap covers the slow end, so a slow month
 * does not stop the daily crawl. URG's is paid usage too, for its eight yards
 * behind a Cloudflare check (`kernel-yard-reader.ts`): about 1,180 pages a day
 * in one headful browser that up to three yards share, estimated at $0.30 to
 * $0.40 a day. The organization may spend $20 a month, the $5 credit plus the
 * $15 cap in its Kernel dashboard, and every cap here plus the unmetered sources
 * fits it, so no source can stop the others.
 */
export const KERNEL_MONTHLY_BUDGET_USD = {
  upullrparts: 1.8,
  six03: 0.6,
  citymotors: 1.5,
  allied: 2.3,
  urgiis: 12,
} as const satisfies Partial<Record<KernelSource, number>>;
export type MeteredKernelSource = keyof typeof KERNEL_MONTHLY_BUDGET_USD;

/** What a normal day's crawl of each metered source costs on Kernel, named
 * in its daily cap's message. */
const KERNEL_DAY_CRAWL_COST: Readonly<Record<MeteredKernelSource, string>> = {
  upullrparts: "about $0.02 to $0.05",
  six03: "about $0.01, or about $0.05 for a cold census",
  citymotors: "about $0.01, or about $0.04 for a cold census",
  allied: "about $0.05 to $0.07",
  urgiis: "about $0.30 to $0.40",
};

/**
 * UTC-day Kernel spend at which a source's chunks stop opening browsers. A
 * full U Pull R Parts crawl costs about $0.02 to $0.05, so $0.25 allows every
 * retry a bad day needs, while a crawl stuck failing cannot spend the month's
 * budget in a few days. A warm 603 day costs about $0.01 and a cold census
 * (every donor article) about $0.05, so $0.15 fits a cold census with every
 * chunk retried. A cold City Motors census (every donor page) costs up to
 * about $0.04, so $0.15 fits three such attempts. A full Allied census costs
 * $0.05 to $0.07, so $0.15 fits it with most chunks retried. URG's $0.90 is
 * about 110 browser-minutes, twice a normal day, for days that read one yard
 * in full.
 */
export const KERNEL_DAILY_BUDGET_USD = {
  upullrparts: 0.25,
  six03: 0.15,
  citymotors: 0.15,
  allied: 0.15,
  urgiis: 0.9,
} as const satisfies Record<MeteredKernelSource, number>;

/** `source`'s daily cap on `now`'s UTC day. URG's is $1.50 on January 2, 2027
 * only (approved by the owner), so that a yard that missed several nights is
 * read in full beside the others. Its monthly cap does not change. */
export const kernelDailyBudgetUsd = (
  source: MeteredKernelSource,
  now: Date,
): number =>
  source === "urgiis" && now.toISOString().slice(0, 10) === "2027-01-02"
    ? 1.5
    : KERNEL_DAILY_BUDGET_USD[source];

/** The longest a chunk's browser can bill: even if a chunk stalls up to the
 * Worker's `CONTAINER_CHUNK_TIMEOUT_MS` (240 s) before closing or crashing and
 * its delete call fails, Kernel deletes the browser `KERNEL_SESSION_TIMEOUT_SECONDS`
 * (60 s) after its CDP connection closes. A row the process never closed counts
 * this long (300 s). */
export const KERNEL_MAX_BROWSER_MS =
  CONTAINER_CHUNK_TIMEOUT_MS + KERNEL_SESSION_TIMEOUT_SECONDS * 1_000;
const MAX_BROWSER_MS = KERNEL_MAX_BROWSER_MS;

/** The source's Kernel spend this UTC day or month reached that period's
 * cap, so no browser was opened. */
export class KernelBudgetSpent extends Data.TaggedError("KernelBudgetSpent")<{
  source: MeteredKernelSource;
  cap: "daily" | "monthly";
  spentUsd: number;
  budgetUsd: number;
  periodStart: Date;
  nextPeriodStart: Date;
}> {
  override get message() {
    const name = INGESTION_SOURCE_DISPLAY_NAMES[this.source];
    const spent = `$${this.spentUsd.toFixed(2)} of its $${this.budgetUsd.toFixed(2)}`;
    if (this.cap === "monthly") {
      const day = (date: Date) => date.toISOString().slice(0, 10);
      return `${name} has spent ${spent} monthly Kernel budget since ${day(this.periodStart)} (kernel_browser_usage), so no browser was opened and the other Kernel sources keep the rest of Kernel's credit. Its chunks defer, opening no browser, until ${day(this.nextPeriodStart)}, and a run still deferred after three hours fails, so the source shows as failing until then; raise KERNEL_MONTHLY_BUDGET_USD in kernel-usage.ts only if the Kernel dashboard shows credit to spare.`;
    }
    const minute = (date: Date) =>
      `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
    return `${name} has spent ${spent} daily Kernel cap since ${minute(this.periodStart)} (kernel_browser_usage), so no browser was opened; a full day's crawl costs ${KERNEL_DAY_CRAWL_COST[this.source]}, so its chunks are most likely failing and retrying. Its chunks defer, opening no browser, until the cap resets at ${minute(this.nextPeriodStart)}; a run still deferred after three hours fails and the next scheduled run tries again, and prior inventory is preserved. Read the run's errors in /admin before raising KERNEL_DAILY_BUDGET_USD in kernel-usage.ts.`;
  }
}

function monthStart(now: Date, monthsAhead = 0): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + monthsAhead, 1),
  );
}

function dayStart(now: Date, daysAhead = 0): Date {
  return new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + daysAhead,
    ),
  );
}

/** The source's Kernel spend from the first of `now`'s UTC month. */
function monthToDateUsd(
  database: KernelUsageBacking,
  source: MeteredKernelSource,
  now: Date,
): Promise<number> {
  return spentSinceUsd(database, source, monthStart(now), now);
}

/** The source's Kernel spend from the start of `now`'s UTC day. */
function dayToDateUsd(
  database: KernelUsageBacking,
  source: MeteredKernelSource,
  now: Date,
): Promise<number> {
  return spentSinceUsd(database, source, dayStart(now), now);
}

/** The cap the source's spend has reached, the monthly one first, or null. */
async function capReached(
  database: KernelUsageBacking,
  source: MeteredKernelSource,
  now: Date,
): Promise<KernelBudgetSpent | null> {
  const monthly = await monthToDateUsd(database, source, now);
  if (monthly >= KERNEL_MONTHLY_BUDGET_USD[source])
    return new KernelBudgetSpent({
      source,
      cap: "monthly",
      spentUsd: monthly,
      budgetUsd: KERNEL_MONTHLY_BUDGET_USD[source],
      periodStart: monthStart(now),
      nextPeriodStart: monthStart(now, 1),
    });
  const daily = await dayToDateUsd(database, source, now);
  const dailyBudget = kernelDailyBudgetUsd(source, now);
  if (daily >= dailyBudget)
    return new KernelBudgetSpent({
      source,
      cap: "daily",
      spentUsd: daily,
      budgetUsd: dailyBudget,
      periodStart: dayStart(now),
      nextPeriodStart: dayStart(now, 1),
    });
  return null;
}

/**
 * The source's Kernel spend from `from` to `now`: each browser started since
 * `from`, billed for its seconds from create to delete at its mode's rate. A
 * browser not yet closed counts until `now`, at most its longest possible
 * life. `source` is a metered source or another `kernel_browser_usage`
 * user, such as the provider link monitor.
 */
async function spentSinceUsd(
  database: KernelUsageBacking,
  source: string,
  from: Date,
  now: Date,
): Promise<number> {
  const store = resolveStore(database);
  let rows: readonly KernelUsageEntry[];
  try {
    rows = await store.listSince(source, from.getTime());
  } catch (cause) {
    if (cause instanceof KernelLedgerUnreadable) throw cause;
    throw new KernelLedgerUnreadable({
      source,
      reason: cause instanceof Error ? cause.message : String(cause),
      cause,
    });
  }
  return rows.reduce((total, row) => {
    const end =
      row.endedAt ?? Math.min(now.getTime(), row.startedAt + MAX_BROWSER_MS);
    const seconds = Math.max(0, end - row.startedAt) / 1_000;
    return total + seconds * KERNEL_USD_PER_SECOND[row.mode];
  }, 0);
}

/**
 * `sessions` with each browser recorded in `kernel_browser_usage`, and a
 * create refused with `KernelBudgetSpent` once the source's spend this UTC
 * month reaches its monthly budget, or this UTC day its daily cap. The row is written before the browser is created,
 * so a process that dies with it open still counts it; a refused create
 * counts nothing, and a failed delete counts until Kernel deletes it.
 */
function metered(
  sessions: BrowserSessions,
  params: {
    database: KernelUsageBacking;
    source: MeteredKernelSource;
    now?: () => Date;
  },
): BrowserSessions {
  const { database, source } = params;
  const now = params.now ?? (() => new Date());
  const mode = KernelSessions.browserProfile(source).mode;
  const rows = new Map<string, string>();
  const store = () => resolveStore(database);
  // A row left open counts its longest possible life, more than the browser
  // billed, so a failed write only makes the guard stricter; retry transient
  // storage errors before falling back to a warning so routine hiccups do
  // not inflate daily spend by MAX_BROWSER_MS (300 s).
  const close = async (rowId: string, endedAt: number) => {
    const delaysMs = [200, 500];
    for (let attempt = 0; ; attempt++) {
      try {
        await store().recordEnd(rowId, endedAt);
        return;
      } catch (cause: unknown) {
        const delayMs = delaysMs[attempt];
        if (delayMs !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        console.warn(
          `The kernel_browser_usage row ${rowId} for ${source} was not closed: ${String(cause)}. The monthly Kernel budget counts that browser as open for ${MAX_BROWSER_MS / 1_000} s, more than it billed; nothing else is affected.`,
        );
        return;
      }
    }
  };
  return {
    ...sessions,
    create: async () => {
      const at = now();
      const activeStore = store();
      const refused = await capReached(activeStore, source, at);
      if (refused) throw refused;
      const rowId = crypto.randomUUID();
      await activeStore.recordStart({
        id: rowId,
        source,
        mode,
        startedAt: at.getTime(),
      });
      try {
        const session = await sessions.create();
        rows.set(session.id, rowId);
        return session;
      } catch (cause) {
        // Kernel bills nothing for a create it refused.
        await close(rowId, at.getTime());
        throw cause;
      }
    },
    stop: async (id) => {
      const rowId = rows.get(id);
      rows.delete(id);
      try {
        const stopped = await sessions.stop(id);
        if (rowId !== undefined) await close(rowId, now().getTime());
        return stopped;
      } catch (cause) {
        // Kernel deletes it this long after its CDP connection closed.
        if (rowId !== undefined)
          await close(
            rowId,
            now().getTime() + KERNEL_SESSION_TIMEOUT_SECONDS * 1_000,
          );
        throw cause;
      }
    },
  };
}

export const KernelUsage = {
  store: resolveStore,
  spentSinceUsd,
  monthToDateUsd,
  dayToDateUsd,
  capReached,
  metered,
  fromLibSql,
  inMemory: KernelUsageStoreContext.inMemory,
  withStore: KernelUsageStoreContext.withStore,
} as const;
