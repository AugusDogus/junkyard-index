import { z } from "zod";
import { protectedCrawlHosts } from "./crawl-origin-guard";

/**
 * A TinyFish cloud browser behind its own US proxy, for a yard whose Cloudflare
 * check did not clear in Kernel (docs/runbooks/kernel-yard-reader.md). It keeps
 * the service's own identity: no user agent is set.
 */
export interface BackupYardBrowser {
  /** Runs Playwright `code` with `page` in scope, as Kernel's execute does. The
   * first run also connects to the browser. */
  readonly run: (code: string, seconds: number) => Promise<unknown>;
  /** Stops it, which ends its billing. Never fails: false when the service did
   * not confirm, and then it ends once unused for
   * `BACKUP_BROWSER_IDLE_SECONDS`. */
  readonly remove: () => Promise<boolean>;
}

/** Answers as soon as the service has made the browser, so that it can be
 * stopped from then on. */
export type OpenBackupYardBrowser = () => Promise<BackupYardBrowser>;

/** The longest the service's free tier keeps a browser. Longer than a pass
 * (about seven minutes), after which the Worker has every browser stopped. */
export const BACKUP_BROWSER_MINUTES = 15;

/** The service ends a browser left unused this long, and bills until then. */
export const BACKUP_BROWSER_IDLE_SECONDS = 300;

/** What one browser costs: $0.002 a minute, its proxy traffic included. */
export const backupBrowserUsd = (use: { readonly ms: number }): number =>
  (use.ms / 60_000) * 0.002;

const API = "https://api.browser.tinyfish.ai";
const CREATE_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 20_000;
/** Two tries fit in the eight seconds the Worker gives a release. */
const STOP_TIMEOUT_MS = 3_500;
const CreatedSchema = z.object({
  session_id: z.string().min(1),
  cdp_url: z.string().min(1),
});

/** Its message never holds the service's own text, which can name a session. */
export class BackupYardBrowserError extends Error {
  override readonly name = "BackupYardBrowserError";
  constructor(
    message: string,
    /** The service may have made a browser that nobody can stop. */
    readonly mayBeRunning: boolean,
    /** The account has no credit left, so asking again today is no use. */
    readonly unavailable = false,
  ) {
    super(message);
  }
}

type Page = import("playwright-core").Page;
type PageScript = (page: Page) => Promise<unknown>;
const AsyncFunction: new (argument: string, code: string) => PageScript =
  Object.getPrototypeOf(async () => undefined).constructor;

type Send = (url: string, init: RequestInit) => Promise<Response>;
interface Connection {
  readonly page: Page;
  readonly close: () => Promise<void>;
}

const connectPage = async (cdpUrl: string): Promise<Connection> => {
  const { chromium } = await import("playwright-core");
  const connected = await chromium.connectOverCDP(cdpUrl, {
    timeout: CONNECT_TIMEOUT_MS,
  });
  const context = connected.contexts()[0] ?? (await connected.newContext());
  return {
    page: context.pages()[0] ?? (await context.newPage()),
    close: () => connected.close(),
  };
};

export const tinyfishBackup =
  (
    apiKey: string,
    options: {
      readonly fetch?: Send;
      readonly connect?: (cdpUrl: string) => Promise<Connection>;
    } = {},
  ): OpenBackupYardBrowser =>
  async () => {
    const send: Send = options.fetch ?? ((url, init) => fetch(url, init));
    const connect = options.connect ?? connectPage;
    // Kernel's browsers carry a fence for these hosts; this one has none.
    if (protectedCrawlHosts().size > 0)
      throw new BackupYardBrowserError(
        "The backup browser is not used while a crawl fence is enrolled.",
        false,
      );
    const response = await send(API, {
      method: "POST",
      headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
      // Without `proxy_config` it uses the service's own US proxy.
      body: JSON.stringify({ timeout_seconds: BACKUP_BROWSER_IDLE_SECONDS }),
      signal: AbortSignal.timeout(CREATE_TIMEOUT_MS),
    }).catch(() => null);
    if (response === null)
      throw new BackupYardBrowserError(
        "TinyFish did not answer the request for a new browser.",
        true,
      );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new BackupYardBrowserError(
        `TinyFish answered HTTP ${response.status} to a new browser.`,
        response.status >= 500,
        response.status === 402,
      );
    }
    const created = CreatedSchema.safeParse(
      await response.json().catch(() => null),
    );
    if (!created.success)
      throw new BackupYardBrowserError(
        "TinyFish's answer did not describe a browser.",
        true,
      );
    const { session_id: sessionId, cdp_url: cdpUrl } = created.data;
    let connection: Promise<Connection> | null = null;

    const stop = async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const stopped = await send(`${API}/${encodeURIComponent(sessionId)}`, {
          method: "DELETE",
          headers: { "X-API-Key": apiKey },
          signal: AbortSignal.timeout(STOP_TIMEOUT_MS),
        }).catch(() => null);
        await stopped?.body?.cancel().catch(() => undefined);
        if (stopped?.ok || stopped?.status === 404) return true;
      }
      return false;
    };

    return {
      run: async (code, seconds) => {
        connection ??= connect(cdpUrl);
        const { page } = await connection.catch(() => {
          // Playwright's error holds the session's address.
          throw new BackupYardBrowserError(
            "The backup browser could not be connected to.",
            true,
          );
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            new AsyncFunction("page", code)(page),
            new Promise((_, reject) => {
              timer = setTimeout(
                () =>
                  reject(
                    new BackupYardBrowserError(
                      `The page did not answer in ${seconds} seconds.`,
                      true,
                    ),
                  ),
                seconds * 1_000,
              );
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      },
      remove: async () => {
        // Not awaited: closing a frozen browser takes 30 seconds, and stopping
        // it is what ends the billing.
        void connection?.then(({ close }) => close()).catch(() => undefined);
        return stop();
      },
    };
  };
