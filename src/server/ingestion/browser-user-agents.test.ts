import { describe, expect, test } from "bun:test";
import { BrowserUserAgents } from "./browser-user-agents";
import { VinplusRequestHeaders } from "./vinplus-request-headers";
import { VINPLUS_API } from "./vinplus-configuration";

const BLOCKED_LEGACY_USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64; rv:157.0) Gecko/20100101 Firefox/157.0",
] as const;

describe("BrowserUserAgents", () => {
  test("provides a diverse pool of current desktop browser UAs excluding historically blocked strings", () => {
    expect(BrowserUserAgents.pool.length).toBeGreaterThanOrEqual(16);
    expect(new Set(BrowserUserAgents.pool).size).toBe(
      BrowserUserAgents.pool.length,
    );

    for (const blocked of BLOCKED_LEGACY_USER_AGENTS) {
      expect(BrowserUserAgents.isFromPool(blocked)).toBe(false);
    }

    expect(BrowserUserAgents.pool.some((ua) => ua.includes("Chrome/"))).toBe(
      true,
    );
    expect(BrowserUserAgents.pool.some((ua) => ua.includes("Edg/"))).toBe(true);
    expect(BrowserUserAgents.pool.some((ua) => ua.includes("Firefox/"))).toBe(
      true,
    );
    expect(
      BrowserUserAgents.pool.some(
        (ua) => ua.includes("Version/") && ua.includes("Safari/"),
      ),
    ).toBe(true);
    expect(
      BrowserUserAgents.pool.some((ua) => ua.includes("Windows NT")),
    ).toBe(true);
    expect(
      BrowserUserAgents.pool.some((ua) => ua.includes("Macintosh")),
    ).toBe(true);
    expect(BrowserUserAgents.pool.some((ua) => ua.includes("Linux"))).toBe(
      true,
    );
  });

  test("rotates User-Agent values across consecutive requests without immediate repeats", () => {
    const sample = Array.from({ length: BrowserUserAgents.pool.length }, () =>
      BrowserUserAgents.next(),
    );
    expect(new Set(sample).size).toBe(BrowserUserAgents.pool.length);
    for (let i = 1; i < sample.length; i += 1) {
      expect(sample[i]).not.toBe(sample[i - 1]);
    }
  });
});

describe("VinplusRequestHeaders", () => {
  test("rotates pooled browser User-Agents on VinPlus API requests and omits headers for other origins", () => {
    const first = VinplusRequestHeaders.forUrl(
      VINPLUS_API + "/searchVehicleHttp",
      "https://vinplus.texnrewards.com/parts/ryans",
    );
    const second = VinplusRequestHeaders.forUrl(
      VINPLUS_API + "/searchVehicleHttp",
      "https://vinplus.texnrewards.com/parts/ryans",
    );

    expect(BrowserUserAgents.isFromPool(first["User-Agent"])).toBe(true);
    expect(BrowserUserAgents.isFromPool(second["User-Agent"])).toBe(true);
    expect(first["User-Agent"]).not.toBe(second["User-Agent"]);
    expect(first.Origin).toBe("https://vinplus.texnrewards.com");
    expect(first.Referer).toBe("https://vinplus.texnrewards.com/parts/ryans");
    expect(first.Accept).toBe("application/json, text/plain, */*");

    expect(
      VinplusRequestHeaders.forUrl(
        "https://example.com/inventory",
        "https://vinplus.texnrewards.com/parts/ryans",
      ),
    ).toEqual({});
  });
});
