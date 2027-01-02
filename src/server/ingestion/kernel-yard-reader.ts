import { z } from "zod";
import {
  BACKUP_BROWSER_IDLE_SECONDS,
  BACKUP_BROWSER_MINUTES,
  backupBrowserUsd,
  BackupYardBrowserError,
  type BackupYardBrowser,
  type OpenBackupYardBrowser,
} from "./backup-yard-browser";
import type { BoatReader } from "./boat-reader";
import {
  KernelApiError,
  KernelSessions,
  type KernelBrowserProfile,
} from "./kernel-sessions";
import { KERNEL_USD_PER_SECOND } from "./kernel-usage";
import { ProviderCapacityDeferred } from "./provider-chunk-clock";
import {
  KernelPendingChunk,
  type KernelUsageStore,
  type KernelYardRead,
} from "./kernel-usage-store";

/**
 * Reads yards behind a Cloudflare check through one Kernel browser, with the
 * same interface as `boatReader` (docs/runbooks/kernel-yard-reader.md).
 *
 * The browser keeps Kernel's own macOS identity, its challenge handling and its
 * managed proxy; replacing its user agent is what stopped working in December
 * 2026. Each yard has its own tab (a Kernel "executor"), so yards are read side
 * by side in one billed browser. A yard is opened by loading `landing`, which
 * runs the check, and its pages are then same-origin fetches from inside it.
 *
 * A yard that stays on the check is read through the backup browser for the rest
 * of that UTC day (`backup-yard-browser.ts`). If the check does not clear there
 * either it stops, and every later read is refused without visiting the yard.
 * Without a backup, or for a browser Kernel closed, it gets one new Kernel
 * browser instead. These facts are rows in the spending ledger, so a restarted
 * container cannot begin again.
 */
export interface KernelYardReader extends BoatReader {
  /** Ends this chunk: saves the browser's spend and logs each yard. The
   * browser stays for the pass's next chunk. */
  readonly settle: () => Promise<void>;
  /** Deletes the browser this process still holds once no browser-backed yards
   * remain in the run. */
  readonly release: () => Promise<void>;
}

/** The yard is not read again today: its check did not clear in a second
 * browser, or the spending cap is reached. */
export class YardReaderStopped extends Error {
  override readonly name = "YardReaderStopped";
  constructor(host: string, reason: string) {
    super(
      `${host} is not read again today: ${reason}. Its prior inventory is preserved.`,
    );
  }
}

/** The yard's request aborted or timed out while waiting in the shared browser
 * open queue, before any request reached its site. The run retries it in the
 * next chunk without blocking the yard. */
export class YardReaderDeferred extends Error {
  override readonly name = "YardReaderDeferred";
  constructor(
    readonly host: string,
    readonly reason: string,
    readonly retryAfterMs = 15_000,
  ) {
    super(
      `${host} deferred before opening: ${reason}. No request reached the yard; the next chunk will retry it.`,
    );
  }
}

/** One read failed. Nothing was kept from it, so prior inventory stays. */
export class KernelYardReaderError extends Error {
  override readonly name = "KernelYardReaderError";
  constructor(
    readonly operation: string,
    detail: string,
    /** Kernel's HTTP status, when it refused the call. */
    readonly status: number | null = null,
  ) {
    super(
      `Kernel yard reader ${operation} failed: ${detail}. Nothing was kept from this read; see docs/runbooks/kernel-yard-reader.md.`,
    );
  }
}

/** Kernel deletes the browser after this long idle, unbilled. Only a fallback:
 * the Worker has it deleted at the end of a pass (`KernelYardState.release`). */
const IDLE_DELETE_SECONDS = 120;
/** A browser this old is deleted for a new one. Kernel has no such limit. */
const MAX_AGE_MS = 20 * 60_000;
/** After this many chunks whose reply was lost, no yard is read again today. */
const MAX_LOST_CHUNKS = 3;
const PROFILE: KernelBrowserProfile = {
  mode: "headful",
  identity: "macos",
  egress: "stealthProxy",
  idleSeconds: IDLE_DELETE_SECONDS,
};
/** Past this the browser may already be deleted, so a new one is opened. */
const REUSE_WITHIN_MS = (IDLE_DELETE_SECONDS - 30) * 1_000;
/** Kernel bills on for about this long after the last use. */
const BILLED_TAIL_MS = 15_000;
const CHECK_STAYED = "the Cloudflare check did not clear";
const OPEN_SECONDS = 35;
const OPEN_GOTO_SECONDS = 25;
/** The backup's check clears only once its box is clicked, which took 17 to 28
 * seconds (January 1, 2027). */
export const BACKUP_OPEN_SECONDS = 40;
/** When the box is clicked, in seconds after the landing page loaded. */
const BACKUP_CLICK_SECONDS = [8, 16, 26];
/** Times one browser may meet the check again on a yard's pages. Its pass
 * lasts longer than a browser is used, so even one is unusual. */
const MAX_EXPIRED = 3;
/** Opens of a yard that may fail in a row in one browser. */
const MAX_FAILED_OPENS = 4;
/** Fresh browsers that may fail before opening any yard in one UTC day before
 * further fresh-boot failures fall back to per-host replacement accounting. */
const MAX_BAD_BOOTS = 3;
/** How long yards wait while Kernel has no room for a browser, and how often it
 * is asked. URG publishes as one run, and the Worker drops a run's progress
 * after five passes in a row without any, each five minutes or more apart. So
 * they give up well before that, and the other URG yards publish. */
const MAX_BUSY_MS = 10 * 60_000;
const BUSY_RETRY_MS = 60_000;
const RELOADS = 3;
const MAX_BODY_CHARS = 4 * 1024 * 1024;
/** Backup browsers one yard may use in a UTC day. A pass uses one, and the
 * slowest yard's full read takes about six. */
const MAX_BACKUP_BROWSERS = 8;
/** Backup opens and reads of one yard that may fail in a UTC day before it
 * stops, so a site that is down cannot spend the other yards' budget. */
const MAX_BACKUP_FAILURES = 4;
/** After this many new browsers the service did not give in a UTC day, no yard
 * asks it again. */
const MAX_BACKUP_REFUSALS = 3;
/** Past this the service is about to end it, so a new one is opened. */
const BACKUP_MAX_AGE_MS = (BACKUP_BROWSER_MINUTES - 3) * 60_000;
/** Unused for longer, the service may already have ended it. */
const BACKUP_REUSE_WITHIN_MS = (BACKUP_BROWSER_IDLE_SECONDS - 30) * 1_000;
const NULL_BODY_STATUS = new Set([204, 205, 304]);
export const OpenedSchema = z.object({
  status: z.number(),
  challenged: z.boolean(),
});
const PageSchema = z.object({
  status: z.number().int().min(200).max(599),
  url: z.string(),
  redirected: z.boolean(),
  headers: z.record(z.string(), z.string()),
  body: z.string(),
});
type Page = z.infer<typeof PageSchema>;

const WAIT_FOR_CHECK = `while (last.challenged && Date.now() < end) await page.waitForTimeout(250);`;

/** Waits like `WAIT_FOR_CHECK`, and clicks Cloudflare's check box. */
const CLICK_CHECK = `const clicks = ${JSON.stringify(BACKUP_CLICK_SECONDS.map((seconds) => seconds * 1_000))};
    const loaded = Date.now();
    while (last.challenged && Date.now() < end) {
      await page.waitForTimeout(250);
      if (!last.challenged || clicks.length === 0 || Date.now() - loaded < clicks[0]) continue;
      clicks.shift();
      const frame = page.frames().find((f) => {
        try { return new URL(f.url()).hostname === "challenges.cloudflare.com"; } catch { return false; }
      });
      const el = frame ? await frame.frameElement().catch(() => null) : null;
      const box = el ? await el.boundingBox().catch(() => null) : null;
      if (box && last.challenged) await page.mouse.click(box.x + 30, box.y + box.height / 2).catch(() => {});
    }`;

/** Loads the landing page until it arrives without the check, and returns the
 * last answer's status and whether that was still the check. */
const openCode = (
  landing: string,
  seconds = OPEN_SECONDS,
  waitForCheck = WAIT_FOR_CHECK,
) => `
  const end = Date.now() + ${seconds * 1_000};
  let last = { status: 0, challenged: true };
  const seen = (r) => {
    if (r.frame() === page.mainFrame() && r.request().isNavigationRequest() && (r.status() < 300 || r.status() >= 400))
      last = { status: r.status(), challenged: r.headers()["cf-mitigated"] !== undefined || (r.status() === 403 && r.headers()["server"] === "cloudflare") };
  };
  page.on("response", seen);
  try {
    await page.goto(${JSON.stringify(landing)}, { waitUntil: "domcontentloaded", timeout: ${OPEN_GOTO_SECONDS * 1_000} });
    ${waitForCheck}
    if (!last.challenged) await page.waitForLoadState("domcontentloaded");
  } finally {
    page.off("response", seen);
  }
  return last;`;

/** Opens a page in a backup browser, whose check clears only with a click. */
export const backupOpenCode = (landing: string) =>
  openCode(landing, BACKUP_OPEN_SECONDS, CLICK_CHECK);

/** Some sites reload themselves just after opening (Ace Iowa), which ends a
 * read. Those reads are repeated on the same page. */
const readCode = (url: string, timeoutMs: number) => `
  for (let reload = 0; ; reload++) {
    try {
      return await page.evaluate(async ([url, timeoutMs, max]) => {
        const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
        const body = await r.text();
        return { status: r.status, url: r.url, redirected: r.redirected,
          headers: Object.fromEntries(r.headers), body: body.slice(0, max + 1) };
      }, ${JSON.stringify([url, timeoutMs, MAX_BODY_CHARS])});
    } catch (error) {
      if (reload === ${RELOADS} || !/context was destroyed|Failed to fetch/.test(String(error))) throw error;
      await page.waitForLoadState("domcontentloaded", { timeout: 30000 });
      await page.waitForTimeout(2000);
    }
  }`;

/** What a backup browser costs that may have been made but was never given to us,
 * so that its last use is unknown. */
const UNSTOPPED_USD = backupBrowserUsd({
  ms: BACKUP_BROWSER_MINUTES * 60_000,
});

/** What a read answers when its landing page did not. A 404 or 410 would say
 * that the page being read is gone. */
const failedLanding = (status: number, landing: string): Page => ({
  status: status === 404 || status === 410 ? 502 : Math.max(200, status),
  url: landing,
  redirected: false,
  headers: {},
  body: "",
});

interface Tab {
  opened: boolean;
  /** Never reset, so a yard that keeps asking cannot be opened page by page. */
  expired: number;
  failedOpens: number;
}

interface Browser {
  readonly id: string;
  /** Deletes it, which ends its billing. Never fails: Kernel also deletes an
   * idle browser by itself. */
  readonly remove: () => Promise<void>;
  readonly rowId: string;
  readonly startedAt: number;
  readonly tabs: Map<string, Tab>;
  /** Serializes landing-page Cloudflare checks across tabs in one browser so
   * concurrent yards do not contend on its single display/solver, and so a bad
   * browser retired by one yard never burns another yard's daily replacement. */
  openTurn: Promise<unknown>;
  lastUsedAt: number;
  /** Until when earlier chunks logged its cost. */
  loggedUntil: number;
  users: number;
  /** True once at least one yard has cleared its landing check in this browser.
   * A browser that fails before opening any yard is treated as a bad fresh boot
   * rather than spending that first yard's per-host daily replacement. */
  openedAnyYard: boolean;
  /** Replaced: deleted once no yard is using it. */
  retired: boolean;
}

/** One yard's backup browser. */
interface Backup {
  readonly browser: BackupYardBrowser;
  readonly rowId: string;
  readonly startedAt: number;
  opened: boolean;
  /** Never reset, like a tab's. */
  expired: number;
  lastUsedAt: number;
  /** Its cost that earlier chunks logged. */
  loggedUsd: number;
}

/** The browsers and each yard's turn, kept by the process across chunks. */
export interface KernelYardState {
  browser: Promise<Browser> | null;
  /** By host. Held while still opening, so that a release sees it. */
  readonly backups: Map<string, Promise<Backup>>;
  readonly yards: Map<string, { turn: Promise<unknown>; endedAt: number }>;
}

export const KernelYardState = {
  create: (): KernelYardState => ({
    browser: null,
    backups: new Map(),
    yards: new Map(),
  }),
  /** Deletes the browsers this process still holds, if any. The Worker asks for
   * this before it destroys the container at the end of a pass. */
  release: async (state: KernelYardState = PROCESS_STATE): Promise<boolean> => {
    const held = state.browser;
    state.browser = null;
    const backups = [...state.backups.values()];
    state.backups.clear();
    const released = await Promise.all([
      held?.then(
        async (browser) => {
          browser.retired = true;
          await browser.remove();
          return true;
        },
        () => false,
      ),
      ...backups.map((opening) =>
        opening.then(
          async ({ browser }) => {
            await browser.remove();
            return true;
          },
          () => false,
        ),
      ),
    ]);
    return released.includes(true);
  },
} as const;

const PROCESS_STATE: KernelYardState = KernelYardState.create();

/** Ledger rows with no duration that record what happened to a yard, or that
 * Kernel had no room ("busy", for every yard). */
const marker = (
  kind:
    | "replaced"
    | "backup"
    | "backup-failed"
    | "backup-refused"
    | "backup-unavailable"
    | "stopped"
    | "busy",
  host: string,
) => `kernel-yards:${kind}:${host}:`;
const BROWSER_ROW = "kernel-yards:browser:";
/** One backup browser. The ledger holds time, so its row lasts as long as its
 * cost would buy of a Kernel browser. */
const backupRow = (host: string) => `kernel-yards:backup-browser:${host}:`;
const BACKUP_REFUSED_ROW = marker("backup-refused", "all");
/** The service has no credit left: no yard asks it again that UTC day. */
const BACKUP_UNAVAILABLE_ROW = marker("backup-unavailable", "all");
const asKernelMs = (usd: number) =>
  Math.ceil((usd / KERNEL_USD_PER_SECOND.headful) * 1_000);
const BUSY_ROW = marker("busy", "all");

const abortReason = (signal: AbortSignal): string => {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.message) return reason.message;
  if (typeof reason === "string" && reason.length > 0) return reason;
  return "aborted while waiting to open";
};

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export function kernelYardReader(
  config: {
    readonly apiKey: string;
    readonly ledger: KernelUsageStore;
    /** Why no browser may be used now, or null. Checked once a chunk and
     * before every new browser. */
    readonly spent: (now: Date) => Promise<string | null>;
    /** Null: a yard that stays on the check gets a new Kernel browser. */
    readonly backup?: OpenBackupYardBrowser | null;
  },
  options: {
    readonly state?: KernelYardState;
    readonly fetch?: Fetch;
    readonly sleep?: (ms: number) => Promise<void>;
    readonly now?: () => number;
    readonly log?: (line: string) => void;
  } = {},
): KernelYardReader {
  const state = options.state ?? PROCESS_STATE;
  const send: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.log(line));
  const sleep =
    options.sleep ??
    ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const { ledger } = config;
  /** Browsers this chunk used, whose rows `settle` closes. */
  const used = new Set<Browser>();
  const usedBackups = new Map<Backup, string>();
  const report = new Map<
    string,
    {
      opened: boolean;
      opens: number;
      pages: number;
      ms: number;
      /** The part of `ms` spent in the backup browser. */
      backupMs: number;
    }
  >();
  let allowed: Promise<string | null> | null = null;

  /** Kernel's own words stay out: they can name a session's address. */
  const refusal = (cause: unknown): unknown =>
    cause instanceof KernelApiError
      ? new KernelYardReaderError(
          cause.operation,
          `Kernel answered HTTP ${cause.status}`,
          cause.status,
        )
      : cause;

  const today = () => {
    const at = new Date(now());
    return Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
  };
  const badBootPrefix = () =>
    `kernel-yards:bad-boot:${new Date(today()).toISOString().slice(0, 10)}:`;
  const mark = async (prefix: string) => {
    const id = prefix + crypto.randomUUID();
    const startedAt = now();
    await ledger.recordStart({
      id,
      source: "urgiis",
      mode: "headful",
      startedAt,
    });
    await ledger.recordEnd(id, startedAt);
  };

  /** When Kernel first and last had no room, since a browser last opened. */
  const busySince = async () => {
    const rows = await ledger.listSince("urgiis", today());
    const opened = Math.max(
      0,
      ...rows
        .filter(
          ({ id, startedAt, endedAt }) =>
            id.startsWith(BROWSER_ROW) && endedAt !== startedAt,
        )
        .map(({ startedAt }) => startedAt),
    );
    const busy = rows
      .filter(
        ({ id, startedAt }) => id.startsWith(BUSY_ROW) && startedAt > opened,
      )
      .map(({ startedAt }) => startedAt);
    return busy.length === 0
      ? null
      : { first: Math.min(...busy), last: Math.max(...busy) };
  };

  /** The yards wait for room, or give up for the day. Unlike a failed read,
   * neither counts against a yard. */
  const noRoom = (host: string, first: number, status: number | null) =>
    now() - first >= MAX_BUSY_MS
      ? new YardReaderStopped(
          host,
          `Kernel had no room for a browser for ${MAX_BUSY_MS / 60_000} minutes`,
        )
      : new ProviderCapacityDeferred({
          provider: "Kernel",
          detail: `It has no room for a browser${status === null ? "" : ` (HTTP ${status})`}.`,
        });

  const create = async (host: string): Promise<Browser> => {
    const refused = await config.spent(new Date(now()));
    if (refused !== null) throw new YardReaderStopped(host, refused);
    const busy = await busySince();
    if (busy !== null && now() - busy.last < BUSY_RETRY_MS)
      throw noRoom(host, busy.first, null);
    const startedAt = now();
    const rowId = BROWSER_ROW + crypto.randomUUID();
    // Written first, so a browser this chunk never closes still counts. A chunk
    // whose reply is lost is counted by the Worker (`KernelPendingChunk`).
    await ledger.recordStart({
      id: rowId,
      source: "urgiis",
      mode: "headful",
      startedAt,
    });
    try {
      const { id } = await KernelSessions.create(config.apiKey, PROFILE, send);
      let removed = false;
      return {
        id,
        remove: () => {
          if (removed) return Promise.resolve();
          removed = true;
          return KernelSessions.stop(config.apiKey, id, send).catch(
            () => undefined,
          );
        },
        rowId,
        startedAt,
        tabs: new Map(),
        openTurn: Promise.resolve(),
        lastUsedAt: now(),
        loggedUntil: startedAt,
        users: 0,
        openedAnyYard: false,
        retired: false,
      };
    } catch (cause) {
      await ledger.recordEnd(rowId, startedAt);
      if (!(cause instanceof KernelApiError)) throw cause;
      if (cause.status === 403)
        throw new YardReaderStopped(
          host,
          "Kernel refuses new browsers, because its own spending cap or plan limit is reached",
        );
      if (cause.status !== 429 && cause.status !== 529) throw refusal(cause);
      await mark(BUSY_ROW);
      throw noRoom(host, busy?.first ?? now(), cause.status);
    }
  };

  const current = async (host: string): Promise<Browser> => {
    if (state.browser !== null) {
      const pending = state.browser;
      const browser = await pending;
      if (
        browser.users > 0 ||
        (now() - browser.lastUsedAt < REUSE_WITHIN_MS &&
          now() - browser.startedAt < MAX_AGE_MS)
      )
        return browser;
      if (state.browser === pending) {
        state.browser = null;
        browser.retired = true;
        await browser.remove();
      }
    }
    const opening = (state.browser ??= create(host));
    try {
      return await opening;
    } catch (cause) {
      if (state.browser === opening) state.browser = null;
      throw cause;
    }
  };

  /** No yard starts another read in this browser. */
  const retire = (browser: Browser) => {
    if (browser.retired) return; // Another yard already did.
    browser.retired = true;
    state.browser = null;
  };

  const countRows = async (prefix: string) =>
    (await ledger.listSince("urgiis", today())).filter(({ id }) =>
      id.startsWith(prefix),
    ).length;
  /** Backup browsers `host` used today. One that was refused has an empty row. */
  const countBackups = async (host: string) =>
    (await ledger.listSince("urgiis", today())).filter(
      ({ id, startedAt, endedAt }) =>
        id.startsWith(backupRow(host)) && endedAt !== startedAt,
    ).length;

  const openBackup = async (
    host: string,
    open: OpenBackupYardBrowser,
  ): Promise<Backup> => {
    const startedAt = now();
    const rowId = backupRow(host) + crypto.randomUUID();
    // Written first, as for Kernel's browsers.
    await ledger.recordStart({
      id: rowId,
      source: "urgiis",
      mode: "headful",
      startedAt,
    });
    try {
      const backup: Backup = {
        browser: await open(),
        rowId,
        startedAt,
        opened: false,
        expired: 0,
        lastUsedAt: now(),
        loggedUsd: 0,
      };
      usedBackups.set(backup, host);
      return backup;
    } catch (cause) {
      const mayBeRunning =
        !(cause instanceof BackupYardBrowserError) || cause.mayBeRunning;
      await ledger.recordEnd(
        rowId,
        mayBeRunning ? startedAt + asKernelMs(UNSTOPPED_USD) : startedAt,
      );
      throw cause;
    }
  };

  /** `host`'s backup browser, opened if this process has none. Null when the
   * service gives none: then Kernel's own rules apply. */
  const backupFor = async (
    host: string,
    open: OpenBackupYardBrowser,
  ): Promise<Backup | null> => {
    const held = await state.backups.get(host)?.catch(() => null);
    if (
      held &&
      now() - held.startedAt < BACKUP_MAX_AGE_MS &&
      now() - held.lastUsedAt < BACKUP_REUSE_WITHIN_MS
    )
      return held;
    if (held) await dropBackup(host, held);
    if (
      (await countRows(BACKUP_UNAVAILABLE_ROW)) > 0 ||
      (await countRows(BACKUP_REFUSED_ROW)) >= MAX_BACKUP_REFUSALS
    )
      return null;
    const refused = await config.spent(new Date(now()));
    if (refused !== null) throw new YardReaderStopped(host, refused);
    if ((await countBackups(host)) >= MAX_BACKUP_BROWSERS)
      throw new YardReaderStopped(
        host,
        `it already used ${MAX_BACKUP_BROWSERS} backup browsers today`,
      );
    const opening = openBackup(host, open);
    state.backups.set(host, opening);
    try {
      return await opening;
    } catch (cause) {
      if (state.backups.get(host) === opening) state.backups.delete(host);
      await mark(
        cause instanceof BackupYardBrowserError && cause.unavailable
          ? BACKUP_UNAVAILABLE_ROW
          : BACKUP_REFUSED_ROW,
      );
      log(
        JSON.stringify({
          event: "kernel_yard_backup_failed",
          host,
          reason:
            cause instanceof BackupYardBrowserError ? cause.message : "unknown",
        }),
      );
      return null;
    }
  };

  const dropBackup = async (host: string, backup: Backup) => {
    state.backups.delete(host);
    if (await backup.browser.remove()) return;
    // It bills until it ends by itself, unused.
    backup.lastUsedAt =
      Math.max(backup.lastUsedAt, now()) + BACKUP_BROWSER_IDLE_SECONDS * 1_000;
    // This chunk may not have used it, and `settle` must still save that cost.
    usedBackups.set(backup, host);
  };

  /** Null: the service gives no browser, so nothing was sent to the yard. */
  const backupPage = async (
    host: string,
    open: OpenBackupYardBrowser,
    url: string,
    landing: string,
    timeoutMs: number,
    signal: AbortSignal,
    onPhase: ((phase: "queued" | "reading") => void) | undefined,
  ): Promise<Page | null> => {
    const startedAt = now();
    const yard = report.get(host);
    /** `work`, or the abort as soon as it comes. */
    const unlessAborted = async <T>(work: Promise<T>): Promise<T> => {
      let onAbort: () => void = () => undefined;
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      });
      try {
        return await Promise.race([work, aborted]);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    };
    /** Sends the yard's later reads today straight here. */
    const moved = async () => {
      if ((await countRows(marker("backup", host))) === 0)
        await mark(marker("backup", host));
    };
    const backup = await unlessAborted(backupFor(host, open)).catch(
      async (cause: unknown) => {
        if (!signal.aborted) throw cause;
        // The browser goes on opening and serves the next read.
        await moved();
        throw new YardReaderDeferred(host, abortReason(signal));
      },
    );
    if (backup === null) return null;
    await moved();
    usedBackups.set(backup, host);
    const stop = async (reason: string) => {
      await mark(marker("stopped", host));
      await dropBackup(host, backup);
      return new YardReaderStopped(host, `${reason} in the backup browser`);
    };
    /** Counts a failure, and stops the yard at its last one. */
    const failed = async () => {
      await mark(marker("backup-failed", host));
      if (
        (await countRows(marker("backup-failed", host))) >= MAX_BACKUP_FAILURES
      )
        throw await stop(`it failed ${MAX_BACKUP_FAILURES} times today`);
    };
    const run = async (code: string, seconds: number) => {
      const result = await unlessAborted(backup.browser.run(code, seconds))
        .then(
          (value) => ({ value }),
          (cause: unknown) => ({ cause }),
        )
        .finally(() => {
          backup.lastUsedAt = now();
        });
      if ("value" in result) return result.value;
      // The next read opens the yard again, which ends whatever the page is
      // still doing. A browser that could not even open it is not kept.
      const opening = !backup.opened;
      backup.opened = false;
      if (signal.aborted) throw result.cause;
      await failed();
      if (opening) await dropBackup(host, backup);
      throw new KernelYardReaderError(
        "backup read",
        "the backup browser could not load the page",
      );
    };
    try {
      onPhase?.("reading");
      for (let reopened = false; ; reopened = true) {
        if (!backup.opened) {
          if (yard) yard.opens++;
          const opened = OpenedSchema.parse(
            await run(backupOpenCode(landing), BACKUP_OPEN_SECONDS + 10),
          );
          if (opened.challenged)
            throw await stop("the Cloudflare check did not clear");
          if (opened.status !== 200) {
            await failed();
            return failedLanding(opened.status, landing);
          }
          backup.opened = true;
          if (yard) yard.opened = true;
        }
        const page = PageSchema.parse(
          await run(readCode(url, timeoutMs), Math.ceil(timeoutMs / 1_000) + 5),
        );
        if (page.headers["cf-mitigated"] === undefined) return page;
        backup.opened = false;
        if (reopened || ++backup.expired > MAX_EXPIRED)
          throw await stop("its pages kept meeting the Cloudflare check");
      }
    } finally {
      if (yard) yard.backupMs += now() - startedAt;
    }
  };

  /** Gives `host` its one new browser of the day, or stops it. A freshly booted
   * browser that failed before opening any yard spends the bounded daily
   * bad-boot allowance instead of `host`'s per-host replacement, unless this
   * very read already replaced a browser and failed immediately on the next.
   * Once the daily bad-boot allowance is spent, fresh-boot failures fall
   * through to `host`'s per-host replacement so the dead browser is retired
   * and queued yards can recover on the replacement. */
  const replace = async (
    stuck: Browser,
    host: string,
    reason: string,
    replacedHere: boolean,
  ) => {
    const rows = await ledger.listSince("urgiis", today());
    if (!stuck.openedAnyYard) {
      if (replacedHere) {
        await mark(marker("stopped", host));
        throw new YardReaderStopped(
          host,
          `${reason}, after it already had one new browser for this read`,
        );
      }
      const prefix = badBootPrefix();
      const badBoots = rows.filter(({ id }) => id.startsWith(prefix)).length;
      if (badBoots < MAX_BAD_BOOTS) {
        await mark(prefix);
        log(
          JSON.stringify({
            event: "kernel_yard_browser_replaced",
            host,
            reason,
            badBoot: true,
            badBoots: badBoots + 1,
          }),
        );
        retire(stuck);
        return;
      }
    }
    if (rows.some(({ id }) => id.startsWith(marker("replaced", host)))) {
      await mark(marker("stopped", host));
      throw new YardReaderStopped(
        host,
        `${reason}, after it already had one new browser today`,
      );
    }
    await mark(marker("replaced", host));
    log(
      JSON.stringify({ event: "kernel_yard_browser_replaced", host, reason }),
    );
    retire(stuck);
  };

  const run = async (
    operation: string,
    browser: Browser,
    host: string,
    code: string,
    seconds: number,
    signal: AbortSignal,
  ): Promise<unknown> => {
    const executed = await KernelSessions.execute(
      config.apiKey,
      browser.id,
      { code, tab: host.replaceAll(".", "-").slice(0, 64), seconds, signal },
      send,
    ).catch((cause: unknown) => {
      throw refusal(cause);
    });
    if (executed === null)
      throw new KernelYardReaderError(
        operation,
        "the browser could not load the page",
      );
    return executed.result;
  };

  /** Runs `fn` inside `browser.openTurn`, releasing the queue even if `signal`
   * aborts while waiting. Aborting before acquiring the turn throws a
   * non-terminal `YardReaderDeferred` because nothing was sent to the yard. */
  const withOpenTurn = async <T>(
    browser: Browser,
    host: string,
    signal: AbortSignal,
    onPhase: ((phase: "queued" | "reading") => void) | undefined,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const wait = browser.openTurn;
    let release: () => void = () => undefined;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    browser.openTurn = wait.then(() => next);
    try {
      onPhase?.("queued");
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new YardReaderDeferred(host, abortReason(signal)));
          return;
        }
        const onAbort = () =>
          reject(new YardReaderDeferred(host, abortReason(signal)));
        signal.addEventListener("abort", onAbort, { once: true });
        void wait.then(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        });
      });
      if (signal.aborted) {
        throw new YardReaderDeferred(host, abortReason(signal));
      }
      return await fn();
    } finally {
      release();
    }
  };

  /** The page, or why this browser cannot read the yard. `retired` means
   * another yard already retired this browser, so this yard retries on the
   * replacement without spending its own daily replacement. `replaced` means
   * this yard replaced the browser itself inside this read. `canMove` is
   * whether a refused yard goes to the backup instead of a new browser. */
  const attempt = async (
    browser: Browser,
    url: string,
    landing: string,
    timeoutMs: number,
    signal: AbortSignal,
    replacedHere: boolean,
    canMove: boolean,
    onPhase: ((phase: "queued" | "reading") => void) | undefined,
  ): Promise<
    | Page
    | { readonly stuck: string }
    | { readonly retired: true }
    | { readonly replaced: true }
  > => {
    const { host } = new URL(url);
    const tab = browser.tabs.get(host) ?? {
      opened: false,
      expired: 0,
      failedOpens: 0,
    };
    browser.tabs.set(host, tab);
    const yard = report.get(host);
    // A yard's pass expires after a while: its page then meets the check
    // again, and one reload clears it.
    for (let reopened = false; ; reopened = true) {
      if (!tab.opened) {
        const openedResult = await withOpenTurn(
          browser,
          host,
          signal,
          onPhase,
          async () => {
            if (browser.retired) return { retired: true as const };
            if (tab.failedOpens >= MAX_FAILED_OPENS) {
              await replace(
                browser,
                host,
                `its makes page failed ${MAX_FAILED_OPENS} times in a row`,
                replacedHere,
              );
              return { replaced: true as const };
            }
            tab.failedOpens++;
            if (yard) yard.opens++;
            onPhase?.("reading");
            const openSignal = AbortSignal.any([
              signal,
              AbortSignal.timeout(timeoutMs),
            ]);
            const opened = OpenedSchema.parse(
              await run(
                "open",
                browser,
                host,
                openCode(landing),
                OPEN_SECONDS + 10,
                openSignal,
              ),
            );
            if (opened.challenged) {
              if (!browser.retired) {
                if (canMove) {
                  // The backup opens after this turn, so the other yards go on.
                  // A browser that never opened a yard may be the reason itself.
                  if (!browser.openedAnyYard) retire(browser);
                  return { stuck: CHECK_STAYED };
                }
                await replace(browser, host, CHECK_STAYED, replacedHere);
                return { replaced: true as const };
              }
              return { retired: true as const };
            }
            if (opened.status !== 200) {
              return { page: failedLanding(opened.status, landing) };
            }
            tab.opened = true;
            tab.failedOpens = 0;
            browser.openedAnyYard = true;
            if (yard) yard.opened = true;
            return { page: null };
          },
        );
        if ("retired" in openedResult) return { retired: true };
        if ("replaced" in openedResult) return { replaced: true };
        if (openedResult.stuck !== undefined)
          return { stuck: openedResult.stuck };
        if (openedResult.page !== null) return openedResult.page;
      }
      onPhase?.("reading");
      const readSignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(timeoutMs),
      ]);
      const page = PageSchema.parse(
        await run(
          "read",
          browser,
          host,
          readCode(url, timeoutMs),
          Math.ceil(timeoutMs / 1_000) + 5,
          readSignal,
        ),
      );
      if (page.headers["cf-mitigated"] === undefined) return page;
      tab.opened = false;
      if (reopened || ++tab.expired > MAX_EXPIRED)
        return { stuck: "its pages kept meeting the Cloudflare check" };
    }
  };

  const readPage = async (
    url: string,
    landing: string,
    timeoutMs: number,
    signal: AbortSignal,
    onPhase: ((phase: "queued" | "reading") => void) | undefined,
  ): Promise<Page> => {
    const { host } = new URL(url);
    const rows = await ledger.listSince("urgiis", today());
    if (rows.some(({ id }) => id.startsWith(marker("stopped", host))))
      throw new YardReaderStopped(host, "it already stopped earlier today");
    // A lost reply also loses whether a yard had stopped, so the yards could
    // otherwise be opened again by every retry.
    if (rows.filter(KernelPendingChunk.isLost).length >= MAX_LOST_CHUNKS)
      throw new YardReaderStopped(
        host,
        `the replies of ${MAX_LOST_CHUNKS} chunks were lost today, and with them what happened to its yards`,
      );
    const refused = await (allowed ??= config.spent(new Date(now())));
    if (refused !== null) throw new YardReaderStopped(host, refused);
    if (signal.aborted) {
      throw new YardReaderDeferred(host, abortReason(signal));
    }
    const { backup } = config;
    const throughBackup = (open: OpenBackupYardBrowser) =>
      backupPage(host, open, url, landing, timeoutMs, signal, onPhase);
    let canMove = Boolean(backup);
    if (
      backup &&
      rows.some(({ id }) => id.startsWith(marker("backup", host)))
    ) {
      const page = await throughBackup(backup);
      if (page !== null) return page;
      canMove = false;
    }
    let replacedHere = false;
    for (;;) {
      const browser = await current(host);
      browser.users++;
      used.add(browser);
      let stuck: string | null = null;
      let moving: string | null = null;
      let retryRetired = false;
      try {
        const page = await attempt(
          browser,
          url,
          landing,
          timeoutMs,
          signal,
          replacedHere,
          canMove,
          onPhase,
        );
        if ("retired" in page) {
          retryRetired = true;
        } else if ("replaced" in page) {
          replacedHere = true;
          retryRetired = true;
        } else if (!("stuck" in page)) {
          return page;
        } else if (canMove) {
          moving = page.stuck;
        } else if (browser.retired) {
          retryRetired = true;
        } else {
          // Retire synchronously before awaiting any ledger write so two
          // expired pages racing outside `openTurn` cannot both spend a
          // replacement marker on the same browser.
          retire(browser);
          stuck = page.stuck;
        }
      } catch (cause) {
        // The tab may be left anywhere, so its next read opens it again.
        const tab = browser.tabs.get(host);
        if (tab) tab.opened = false;
        // Kernel answers 404 or 410 for a browser it no longer has.
        const gone =
          cause instanceof KernelYardReaderError &&
          (cause.status === 404 || cause.status === 410);
        if (!gone) throw cause;
        if (browser.retired) {
          retryRetired = true;
        } else {
          stuck = "Kernel closed its browser";
          retire(browser);
        }
      } finally {
        browser.users--;
        browser.lastUsedAt = now();
        if (browser.retired && browser.users === 0) await browser.remove();
      }
      if (backup && moving !== null) {
        log(
          JSON.stringify({ event: "kernel_yard_backup", host, reason: moving }),
        );
        const page = await throughBackup(backup);
        if (page !== null) return page;
        canMove = false;
        // Kernel's own replacement, unless another yard has replaced it since.
        if (browser.retired && browser.openedAnyYard) {
          retryRetired = true;
        } else {
          retire(browser);
          stuck = moving;
        }
      }
      if (!retryRetired && stuck !== null) {
        await replace(browser, host, stuck, replacedHere);
        replacedHere = true;
        if (browser.retired && browser.users === 0) await browser.remove();
      }
      if (signal.aborted) {
        if (retryRetired) {
          throw new YardReaderDeferred(host, abortReason(signal));
        }
        signal.throwIfAborted();
      }
    }
  };

  return {
    managesReadTimeout: true,
    // The browser opens with the first read, in under a second.
    ready: async () => {},
    read: async (url, landing, { signal, timeoutMs, pacingMs, onPhase }) => {
      const { origin, host } = new URL(url);
      if (new URL(landing).origin !== origin)
        throw new KernelYardReaderError(
          "read",
          "the page and its landing page are on different sites",
        );
      const yard = state.yards.get(host) ?? {
        turn: Promise.resolve(),
        endedAt: 0,
      };
      state.yards.set(host, yard);
      const own = report.get(host) ?? {
        opened: false,
        opens: 0,
        pages: 0,
        ms: 0,
        backupMs: 0,
      };
      report.set(host, own);
      const reading = yard.turn.then(async () => {
        if (signal.aborted) {
          throw new YardReaderDeferred(host, abortReason(signal));
        }
        const rest = yard.endedAt + pacingMs - now();
        if (rest > 0) await sleep(rest);
        if (signal.aborted) {
          throw new YardReaderDeferred(host, abortReason(signal));
        }
        const startedAt = now();
        try {
          const page = await readPage(url, landing, timeoutMs, signal, onPhase);
          own.pages++;
          return page;
        } finally {
          yard.endedAt = now();
          own.ms += yard.endedAt - startedAt;
        }
      });
      yard.turn = reading.catch(() => undefined);
      const page = await reading;
      return {
        status: page.status,
        url: page.url,
        redirected: page.redirected,
        headers: new Headers(page.headers),
        body: NULL_BODY_STATUS.has(page.status)
          ? null
          : new Response(page.body).body,
      };
    },
    settle: async () => {
      const at = now();
      let billedMs = 0;
      for (const browser of used) {
        const { rowId, startedAt } = browser;
        const until = browser.users > 0 ? at : browser.lastUsedAt;
        // Pauses between pages are billed too, so this is the whole time.
        billedMs += Math.max(0, until - browser.loggedUntil);
        browser.loggedUntil = until;
        // Written whole each chunk, so a ledger that lost the row has it again.
        await ledger.recordStart({
          id: rowId,
          source: "urgiis",
          mode: "headful",
          startedAt,
        });
        await ledger.recordEnd(rowId, until + BILLED_TAIL_MS);
      }
      const backupUsd = new Map<string, number>();
      for (const [backup, host] of usedBackups) {
        const { rowId, startedAt } = backup;
        const spent = backupBrowserUsd({ ms: backup.lastUsedAt - startedAt });
        backupUsd.set(
          host,
          (backupUsd.get(host) ?? 0) + spent - backup.loggedUsd,
        );
        backup.loggedUsd = spent;
        await ledger.recordStart({
          id: rowId,
          source: "urgiis",
          mode: "headful",
          startedAt,
        });
        await ledger.recordEnd(rowId, startedAt + asKernelMs(spent));
      }
      const usd = (billedMs / 1_000) * KERNEL_USD_PER_SECOND.headful;
      const total = [...report.values()].reduce(
        (sum, { ms, backupMs }) => sum + ms - backupMs,
        0,
      );
      for (const [host, { opened, opens, pages, ms, backupMs }] of report) {
        const read: KernelYardRead = {
          host,
          // Null: it was already open from an earlier chunk.
          opened: opens === 0 ? null : opened,
          opens,
          pages,
          seconds: Math.round(ms / 1_000),
          // Yards share Kernel's browser, so each carries its part of the cost.
          usd: Number(
            (
              (total === 0 ? 0 : (usd * (ms - backupMs)) / total) +
              (backupUsd.get(host) ?? 0)
            ).toFixed(5),
          ),
        };
        ledger.recordYardRead?.(read);
        log(JSON.stringify({ event: "kernel_yard_chunk", ...read }));
      }
      used.clear();
      usedBackups.clear();
      report.clear();
      allowed = null;
    },
    release: async () => {
      await KernelYardState.release(state);
    },
  };
}
