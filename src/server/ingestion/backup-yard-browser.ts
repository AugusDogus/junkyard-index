import { z } from "zod";
import { protectedCrawlHosts } from "./crawl-origin-guard";

/**
 * A Browser Use cloud browser behind its own US residential proxy, for a yard
 * whose Cloudflare check did not clear in Kernel (docs/runbooks/kernel-yard-reader.md).
 * It keeps the service's own identity: no user agent is set.
 */
export interface BackupYardBrowser {
  /** Runs Playwright `code` with `page` in scope, as Kernel's execute does. */
  readonly run: (code: string, seconds: number) => Promise<unknown>;
  /** Stops it, which ends its billing. Never fails: an unstopped browser ends
   * by itself after `BACKUP_BROWSER_MINUTES`. */
  readonly remove: () => Promise<void>;
}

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
const REQUEST_TIMEOUT_MS = 30_000;
const CreatedSchema = z.object({ id: z.string(), cdpUrl: z.string() });

/** Its message never holds the service's own text, which can name a session. */
export class BackupYardBrowserError extends Error {
  override readonly name = "BackupYardBrowserError";
}

type Page = import("playwright-core").Page;
type PageScript = (page: Page) => Promise<unknown>;
const AsyncFunction: new (argument: string, code: string) => PageScript =
  Object.getPrototypeOf(async () => undefined).constructor;

export const browserUseBackup =
  (apiKey: string): OpenBackupYardBrowser =>
  async () => {
    // Kernel's browsers carry a fence for these hosts; this one has none.
    if (protectedCrawlHosts().size > 0)
      throw new BackupYardBrowserError(
        "The backup browser is not used while a crawl fence is enrolled.",
      );
    const headers = {
      "X-Browser-Use-API-Key": apiKey,
      "Content-Type": "application/json",
    };
    const response = await fetch(API, {
      method: "POST",
      headers,
      // Without `proxyCountryCode` it uses a US residential proxy.
      body: JSON.stringify({ timeout: BACKUP_BROWSER_MINUTES }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new BackupYardBrowserError(
        `Browser Use answered HTTP ${response.status} to a new browser.`,
      );
    }
    const created = CreatedSchema.parse(await response.json());
    const stop = async () => {
      const stopped = await fetch(`${API}/${encodeURIComponent(created.id)}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ action: "stop" }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }).catch(() => null);
      await stopped?.body?.cancel();
    };
    try {
      const { chromium } = await import("playwright-core");
      const connected = await chromium.connectOverCDP(created.cdpUrl, {
        timeout: REQUEST_TIMEOUT_MS,
      });
      const context = connected.contexts()[0] ?? (await connected.newContext());
      const page = context.pages()[0] ?? (await context.newPage());
      return {
        run: async (code, seconds) => {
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
          await connected.close().catch(() => undefined);
          await stop();
        },
      };
    } catch {
      await stop();
      // Playwright's error holds the session's address.
      throw new BackupYardBrowserError(
        "The backup browser opened, but could not be connected to.",
      );
    }
  };
