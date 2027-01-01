import { z } from "zod";
import { protectedCrawlHosts } from "./crawl-origin-guard";

/**
 * A Browser Use cloud browser behind its own US residential proxy, for a yard
 * whose Cloudflare check did not clear in Kernel (docs/runbooks/kernel-yard-reader.md).
 * It keeps the service's own identity: no user agent is set.
 */
export interface BackupYardBrowser {
  /** Runs Playwright `code` with `page` in scope, as Kernel's execute does. The
   * first run also connects to the browser. */
  readonly run: (code: string, seconds: number) => Promise<unknown>;
  /** Stops it, which ends its billing. Never fails: false when the service did
   * not confirm, and then it ends after `BACKUP_BROWSER_MINUTES`. */
  readonly remove: () => Promise<boolean>;
}

/** Answers as soon as the service has made the browser, so that it can be
 * stopped from then on. */
export type OpenBackupYardBrowser = () => Promise<BackupYardBrowser>;

/** Longer than a pass (about seven minutes), after which the Worker has every
 * browser stopped. */
export const BACKUP_BROWSER_MINUTES = 20;

/** What one browser and its proxy traffic cost, rounded up: $0.06 an hour and
 * $5 a GB. Opening a yard moved 4 to 6.2 MB, most of it the landing page
 * (measured December 31, 2026). */
export const backupBrowserUsd = (use: {
  readonly ms: number;
  readonly opens: number;
  readonly pageBytes: number;
}): number =>
  (use.ms / 3_600_000) * 0.06 + ((use.opens * 6.5e6 + use.pageBytes) / 1e9) * 5;

const API = "https://api.browser-use.com/api/v4/browsers";
const CREATE_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 20_000;
/** Two tries fit in the eight seconds the Worker gives a release. */
const STOP_TIMEOUT_MS = 3_500;
const CreatedSchema = z.object({ id: z.string(), cdpUrl: z.string() });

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

export const browserUseBackup =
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
    const headers = {
      "X-Browser-Use-API-Key": apiKey,
      "Content-Type": "application/json",
    };
    const response = await send(API, {
      method: "POST",
      headers,
      // Without `proxyCountryCode` it uses a US residential proxy.
      body: JSON.stringify({ timeout: BACKUP_BROWSER_MINUTES }),
      signal: AbortSignal.timeout(CREATE_TIMEOUT_MS),
    }).catch(() => null);
    if (response === null)
      throw new BackupYardBrowserError(
        "Browser Use did not answer the request for a new browser.",
        true,
      );
    if (!response.ok) {
      await response.body?.cancel();
      throw new BackupYardBrowserError(
        `Browser Use answered HTTP ${response.status} to a new browser.`,
        response.status >= 500,
        response.status === 402,
      );
    }
    const created = CreatedSchema.safeParse(
      await response.json().catch(() => null),
    );
    if (!created.success)
      throw new BackupYardBrowserError(
        "Browser Use's answer did not describe a browser.",
        true,
      );
    const { id, cdpUrl } = created.data;
    let connection: Promise<Connection> | null = null;

    const stop = async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const stopped = await send(`${API}/${encodeURIComponent(id)}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ action: "stop" }),
          signal: AbortSignal.timeout(STOP_TIMEOUT_MS),
        }).catch(() => null);
        await stopped?.body?.cancel();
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
