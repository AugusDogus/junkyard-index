import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { BrowserProfiles } from "./browser-profiles";
import { IngestionProxy } from "./ingestion-proxy";
import {
  HUMAN_PACING_MAX_MS,
  HUMAN_PACING_MIN_MS,
  RequestPacing,
} from "./request-pacing";
import { VinplusRequestHeaders } from "./vinplus-request-headers";
import { VINPLUS_API } from "./vinplus-configuration";

const BLOCKED_USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64; rv:157.0) Gecko/20100101 Firefox/157.0",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
] as const;

function seededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe("BrowserProfiles", () => {
  test("generates coherent late-2026 Chrome, Edge, Safari, and Firefox profiles with matching Client Hints", () => {
    const rng = seededRng(20261224);
    const families = new Set<string>();
    const platforms = new Set<string>();

    for (let i = 0; i < 200; i += 1) {
      const profile = BrowserProfiles.generate(rng);
      families.add(profile.family);
      platforms.add(profile.platform);

      expect(BrowserProfiles.isValidUserAgent(profile.userAgent)).toBe(true);
      for (const blocked of BLOCKED_USER_AGENTS) {
        expect(profile.userAgent).not.toBe(blocked);
      }
      // No stale 2025 Chrome majors (134-140).
      expect(profile.userAgent).not.toMatch(/Chrome\/1(?:3\d|40)\./);

      const docHeaders = BrowserProfiles.documentHeaders(profile, {
        referer: "https://example.com/",
      });
      const apiHeaders = BrowserProfiles.apiHeaders(profile, {
        origin: "https://vinplus.texnrewards.com",
        referer: "https://vinplus.texnrewards.com/parts/ryans",
      });

      expect(docHeaders["Sec-Fetch-Dest"]).toBe("document");
      expect(docHeaders["Sec-Fetch-Mode"]).toBe("navigate");
      expect(docHeaders["Sec-Fetch-Site"]).toBe("same-origin");
      expect(apiHeaders["Sec-Fetch-Dest"]).toBe("empty");
      expect(apiHeaders["Sec-Fetch-Mode"]).toBe("cors");
      expect(apiHeaders["Sec-Fetch-Site"]).toBe("cross-site");

      if (profile.family === "chrome" || profile.family === "edge") {
        const expectedMajor = String(profile.major);
        const expectedBrand =
          profile.family === "edge" ? "Microsoft Edge" : "Google Chrome";
        const expectedPlatform = `"${profile.platform}"`;

        for (const headers of [docHeaders, apiHeaders]) {
          expect(headers["Sec-CH-UA"]).toContain(
            `"${expectedBrand}";v="${expectedMajor}"`,
          );
          expect(headers["Sec-CH-UA"]).toContain(
            `"Chromium";v="${expectedMajor}"`,
          );
          expect(headers["Sec-CH-UA-Mobile"]).toBe("?0");
          expect(headers["Sec-CH-UA-Platform"]).toBe(expectedPlatform);
        }
        expect(profile.userAgent).toContain(`Chrome/${expectedMajor}.0.0.0`);
        if (profile.family === "edge") {
          expect(profile.userAgent).toContain(`Edg/${expectedMajor}.0.0.0`);
        }
      } else {
        for (const headers of [docHeaders, apiHeaders]) {
          expect(headers["Sec-CH-UA"]).toBeUndefined();
          expect(headers["Sec-CH-UA-Mobile"]).toBeUndefined();
          expect(headers["Sec-CH-UA-Platform"]).toBeUndefined();
        }
      }
    }

    expect(families).toEqual(new Set(["chrome", "edge", "safari", "firefox"]));
    expect(platforms).toEqual(new Set(["Windows", "macOS", "Linux"]));
  });

  test("holds one coherent profile and sticky session ID within a chunk and rotates across chunks", () => {
    const rawEvomi =
      "http://evomiuser:pass1234_country-US@core-residential.evomi.com:1000";

    const chunk1 = BrowserProfiles.withSession(
      () => {
        const h1 = VinplusRequestHeaders.forUrl(
          VINPLUS_API + "/searchVehicleHttp",
          "https://vinplus.texnrewards.com/parts/ryans",
        );
        const h2 = VinplusRequestHeaders.forUrl(
          VINPLUS_API + "/api/vehicle-groups",
          "https://vinplus.texnrewards.com/parts/ryans",
        );
        const p1 = IngestionProxy.stickyFromEnv({
          INGESTION_PROXY_URL: rawEvomi,
        });
        const p2 = IngestionProxy.stickyFromEnv({
          INGESTION_PROXY_URL: rawEvomi,
        });
        return { h1, h2, p1, p2, sid: BrowserProfiles.currentSessionId() };
      },
      BrowserProfiles.createSession(() => 0.1),
    );

    expect(chunk1.h1).toEqual(chunk1.h2);
    expect(chunk1.p1).toBe(chunk1.p2);
    expect(chunk1.sid).toMatch(/^[a-z0-9]{8}$/);
    expect(chunk1.p1).toContain(`pass1234_country-US_session-${chunk1.sid}@`);

    const chunk2 = BrowserProfiles.withSession(
      () => ({
        h: VinplusRequestHeaders.forUrl(
          VINPLUS_API + "/searchVehicleHttp",
          "https://vinplus.texnrewards.com/parts/ryans",
        ),
        p: IngestionProxy.stickyFromEnv({ INGESTION_PROXY_URL: rawEvomi }),
        sid: BrowserProfiles.currentSessionId(),
      }),
      BrowserProfiles.createSession(() => 0.65),
    );

    expect(chunk2.sid).not.toBe(chunk1.sid);
    expect(chunk2.p).not.toBe(chunk1.p1);
    expect(chunk2.h["User-Agent"]).not.toBe(chunk1.h1["User-Agent"]);
    expect(chunk1.h1["Sec-CH-UA"]).toBeDefined();
    expect(chunk2.h["Sec-CH-UA"]).toBeUndefined();
  });
});

describe("IngestionProxy.withStickySession", () => {
  test("preserves existing _country-US suffix, replaces prior session tokens, and leaves non-Evomi URLs untouched", () => {
    const evomiWithCountry =
      "http://u1:pwSecret_country-US@core-residential.evomi.com:1000";
    const sticky = IngestionProxy.withStickySession(
      evomiWithCountry,
      "ab12cd34",
    );
    expect(sticky).toBe(
      "http://u1:pwSecret_country-US_session-ab12cd34@core-residential.evomi.com:1000/",
    );

    const replaced = IngestionProxy.withStickySession(sticky, "zz99yy88");
    expect(replaced).toBe(
      "http://u1:pwSecret_country-US_session-zz99yy88@core-residential.evomi.com:1000/",
    );

    const otherProxy = "http://u1:pwSecret@proxy.other-provider.net:8080";
    expect(IngestionProxy.withStickySession(otherProxy, "ab12cd34")).toBe(
      otherProxy,
    );

    expect(
      IngestionProxy.withStickySession(undefined, "ab12cd34"),
    ).toBeUndefined();
    expect(IngestionProxy.withStickySession(evomiWithCountry, undefined)).toBe(
      evomiWithCountry,
    );
  });

  test("redacts sticky Evomi credentials and base password from error messages", () => {
    const sticky = IngestionProxy.withStickySession(
      "http://evomiuser:superSecret99_country-US@core-residential.evomi.com:1000",
      "deadbeef",
    );
    const err = new Error(
      `tunnel error via ${sticky} (password superSecret99_country-US)`,
    );
    const redacted = IngestionProxy.redactError(err, sticky);
    expect(redacted).toBeInstanceOf(Error);
    if (redacted instanceof Error) {
      expect(redacted.message).not.toContain("superSecret99");
      expect(redacted.message).not.toContain("deadbeef");
      expect(redacted.message).not.toContain("evomiuser");
    }
  });
});

describe("RequestPacing", () => {
  test("clamps jitterDelayMs strictly within configured [minMs, maxMs] bounds", () => {
    const samples = [-1, 0, 0.25, 0.5, 0.75, 0.99999, 1, 2, Number.NaN];
    for (const sample of samples) {
      const ms = RequestPacing.jitterDelayMs(
        HUMAN_PACING_MIN_MS,
        HUMAN_PACING_MAX_MS,
        () => sample,
      );
      expect(ms).toBeGreaterThanOrEqual(HUMAN_PACING_MIN_MS);
      expect(ms).toBeLessThanOrEqual(HUMAN_PACING_MAX_MS);
    }
    expect(RequestPacing.jitterDelayMs(1_200, 2_800, () => 0)).toBe(1_200);
    expect(RequestPacing.jitterDelayMs(1_200, 2_800, () => 0.5)).toBe(2_000);
    expect(RequestPacing.jitterDelayMs(1_200, 2_800, () => 1)).toBe(2_800);
  });

  test("jitteredGate honors injectable RNG and runs request cleanly", async () => {
    let calls = 0;
    const gate = RequestPacing.jitteredGate({
      minMs: 1,
      maxMs: 5,
      serialize: true,
      random: () => {
        calls += 1;
        return 0.5;
      },
    });
    const out = await Effect.runPromise(gate(Effect.succeed("ok")));
    expect(out).toBe("ok");
    expect(calls).toBe(1);
  });
});
