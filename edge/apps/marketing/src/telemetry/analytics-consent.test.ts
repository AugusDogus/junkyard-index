import { describe, expect, test } from "bun:test";
import { ACCOUNT_HINT_COOKIE, encodeAccountHint } from "../components/header-account.ts";
import { isQaAnalyticsSession } from "./analytics-consent.ts";
import {
  clearPendingDiscordSignup,
  holdPendingDiscordSignup,
  peekPendingDiscordSignup,
} from "./record-buyer-event.ts";

function makeMemoryStorage() {
  const map = new Map<string, string>();

  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

describe("isQaAnalyticsSession", () => {
  test("returns false for normal browser sessions", () => {
    const storage = makeMemoryStorage();

    expect(
      isQaAnalyticsSession({
        webdriver: false,
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
        search: "?q=Honda+Civic",
        cookie: `${ACCOUNT_HINT_COOKIE}=${encodeAccountHint({ email: "buyer@gmail.com", name: "Buyer", image: null })}`,
        storage,
      }),
    ).toBe(false);
  });

  test("filters webdriver, headless UAs, internal QA accounts, and jyi_qa=1 sessions", () => {
    expect(isQaAnalyticsSession({ webdriver: true, userAgent: "Mozilla/5.0", storage: null })).toBe(
      true,
    );

    expect(
      isQaAnalyticsSession({
        webdriver: false,
        userAgent: "Mozilla/5.0 HeadlessChrome/130.0.0.0",
        storage: null,
      }),
    ).toBe(true);

    expect(
      isQaAnalyticsSession({
        webdriver: false,
        userAgent: "Mozilla/5.0",
        cookie: `${ACCOUNT_HINT_COOKIE}=${encodeAccountHint({ email: "qa@junkyardindex.com", name: "QA", image: null })}`,
        storage: null,
      }),
    ).toBe(true);

    const storage = makeMemoryStorage();

    expect(
      isQaAnalyticsSession({
        webdriver: false,
        userAgent: "Mozilla/5.0",
        search: "?jyi_qa=1",
        storage,
      }),
    ).toBe(true);

    expect(
      isQaAnalyticsSession({
        webdriver: false,
        userAgent: "Mozilla/5.0",
        search: "",
        storage,
      }),
    ).toBe(true);
  });
});

describe("pending Discord signup storage", () => {
  test("round-trips without PII, expires after 15 minutes, and clears cleanly", () => {
    const storage = makeMemoryStorage();
    const now = 1_700_000_000_000;

    expect(
      holdPendingDiscordSignup({ hasTrialIntent: true, source: "auth_page" }, now, () => storage),
    ).toBe(true);

    expect(peekPendingDiscordSignup(now + 60_000, () => storage)).toEqual({
      hasTrialIntent: true,
      source: "auth_page",
      at: now,
    });

    clearPendingDiscordSignup(() => storage);
    expect(peekPendingDiscordSignup(now + 60_000, () => storage)).toBeNull();

    holdPendingDiscordSignup({ hasTrialIntent: false, source: "inline_modal" }, now, () => storage);
    expect(peekPendingDiscordSignup(now + 16 * 60 * 1000, () => storage)).toBeNull();
  });
});
