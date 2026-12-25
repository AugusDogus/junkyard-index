import { afterEach, expect, test } from "bun:test";
import { Effect } from "effect";
import {
  CrawlTraffic,
  crawlTraffic,
  crawlYardForOrigin,
} from "./crawl-traffic";
import {
  ProviderChunkClock,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import { ProviderFailure } from "./provider-failure";
import {
  deferralForBodyStall,
  deferralForRefusal,
  deferralForTimeout,
  SHARED_REFUSALS,
} from "./provider-refusal-test-support";
import { readVinplusControl } from "./vinplus-client";
import { VINPLUS_API, VINPLUS_TENANTS } from "./vinplus-configuration";
import type { VinplusControl } from "./vinplus-parser";
import { expectVinplusRequestHeaders } from "./vinplus-request-headers.test-support";
import { BrowserProfiles } from "./browser-profiles";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const hiddenTenant = VINPLUS_TENANTS.find(
  (candidate) => candidate.hiddenSearch,
);
const tenant = VINPLUS_TENANTS.find((candidate) => !candidate.hiddenSearch);
if (!tenant || !hiddenTenant) throw new Error("Missing VinPlus tenants");
const search: VinplusControl = {
  url: VINPLUS_API + "/searchVehicleHttp",
  mime: "application/json",
  body: JSON.stringify({ yard: tenant.yardId }),
  yard: tenant.yard.code,
};
const ungated = <A, E, R>(request: Effect.Effect<A, E, R>) => request;

// Dec 1 12:36 and 15:36: lone afternoon retries ran at full pace into the
// VinPlus API's rate window (about 700 requests an hour) and failed on HTTP
// 429, each burning a daily attempt. A refusal now defers the chunk for long
// enough that the window rolls, inside the same attempt.
test.each(SHARED_REFUSALS)(
  "VinPlus $label defers through the shared refusal path with the rate-window cooldown",
  async (refusal) => {
    const { deferral, requests, released } = await deferralForRefusal(
      readVinplusControl(search, ungated),
      refusal,
    );
    expect(deferral).toBeInstanceOf(ProviderRefusedDeferred);
    if (!(deferral instanceof ProviderRefusedDeferred)) return;
    expect(deferral.failure).toBeInstanceOf(ProviderFailure);
    expect(deferral.failure.fault).toEqual(refusal.fault);
    expect(ProviderChunkClock.cooldownOf(deferral)).toEqual({
      delayMs: 10 * 60_000,
      doubling: true,
      limitMs: 60 * 60_000,
      retryAfterMs: refusal.fault.retryAfterMs ?? 0,
    });
    // No in-place retry sends a second request into the window.
    expect(requests).toBe(1);
    expect(released).toBe(true);
  },
);

test("a VinPlus control that does not answer in 20 s defers through the shared timeout path", async () => {
  const { deferral, requests, aborted } = await deferralForTimeout(
    readVinplusControl(search, ungated),
    20_000,
  );
  expect(deferral).toBeInstanceOf(ProviderRefusedDeferred);
  expect(deferral?.message).toContain("timed out");
  expect(requests).toBe(1);
  expect(aborted).toBe(true);
});

// The fetch's own timer also aborts the body, so it must not fire before the
// control deadline: a body that stalls past 20 s defers like a header timeout.
test("a VinPlus control whose body stalls past 20 s defers through the shared timeout path", async () => {
  const { deferral, error } = await deferralForBodyStall(
    readVinplusControl(search, ungated),
    "application/json",
  );
  expect(error).toBeInstanceOf(ProviderRefusedDeferred);
  expect(deferral?.message).toContain("within 20 s (timed out)");
  expect(deferral && ProviderChunkClock.cooldownOf(deferral)).toEqual({
    delayMs: 10 * 60_000,
    doubling: true,
    limitMs: 60 * 60_000,
    retryAfterMs: 0,
  });
});

test("a VinPlus search keeps its POST body, headers, manual redirects and publishing yard", async () => {
  const seen: { init?: RequestInit; yard?: string }[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      seen.push({ init, yard: crawlYardForOrigin(url.origin) });
      return new Response('{"ok":true}', {
        headers: { "content-type": "application/json" },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  const body = await crawlTraffic.run(new CrawlTraffic(), () =>
    Effect.runPromise(readVinplusControl(search, ungated)),
  );
  expect(body).toBe('{"ok":true}');
  expect(seen).toHaveLength(1);
  const init = seen[0]?.init;
  expect(init?.method).toBe("POST");
  expect(init?.body).toBe(search.body);
  expect(init?.redirect).toBe("manual");
  const headers = new Headers(init?.headers);
  expect(headers.get("content-type")).toBe("application/json");
  expectVinplusRequestHeaders(search.url, init, tenant.yard.websiteUrl);
  expect(seen[0]?.yard).toBe(tenant.yard.code);
});

// Dec 11 from 07:00 UTC the API answered the first search from our Firefox
// User-Agent with HTTP 429; the public app's Chrome headers were answered.
test("VinPlus API controls send the public app's headers and the tenant page keeps its own", async () => {
  const seen: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      seen.push({ url, init });
      return new Response(url.startsWith(VINPLUS_API) ? "{}" : "<html>", {
        headers: {
          "content-type": url.startsWith(VINPLUS_API)
            ? "application/json"
            : "text/html",
        },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  const controls: VinplusControl[] = [
    search,
    {
      url: VINPLUS_API + "/api/yard-info/" + tenant.yardId,
      mime: "application/json",
      body: null,
      yard: tenant.yard.code,
    },
    {
      url: VINPLUS_API + "/api/vehicle-groups",
      mime: "application/json",
      body: null,
    },
    {
      url: tenant.yard.websiteUrl,
      mime: "text/html",
      body: null,
      yard: tenant.yard.code,
    },
  ];
  for (const control of controls)
    await Effect.runPromise(readVinplusControl(control, ungated));
  const [searchCall, configCall, menuCall, pageCall] = seen;
  expectVinplusRequestHeaders(
    VINPLUS_API + "/searchVehicleHttp",
    searchCall?.init,
    tenant.yard.websiteUrl,
  );
  expectVinplusRequestHeaders(
    configCall?.url ?? "",
    configCall?.init,
    tenant.yard.websiteUrl,
  );
  expectVinplusRequestHeaders(
    menuCall?.url ?? "",
    menuCall?.init,
    "https://vinplus.texnrewards.com/",
  );
  const page = new Headers(pageCall?.init?.headers);
  expect(BrowserProfiles.isValidUserAgent(page.get("user-agent"))).toBe(true);
  expect(page.get("origin")).toBeNull();
  expect(page.get("referer")).toBeNull();
});

test("VinPlus hiddenSearch tenants omit Origin and Referer to avoid embed domain 403", async () => {
  const seen: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      seen.push({ url, init });
      return new Response("{}", {
        headers: { "content-type": "application/json" },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  await Effect.runPromise(
    readVinplusControl(
      {
        url: VINPLUS_API + "/searchVehicleHttp",
        mime: "application/json",
        body: JSON.stringify({ yard_id: hiddenTenant.yardId }),
        yard: hiddenTenant.yard.code,
      },
      ungated,
    ),
  );
  const headers = new Headers(seen[0]?.init?.headers);
  expect(BrowserProfiles.isValidUserAgent(headers.get("user-agent"))).toBe(
    true,
  );
  expect(headers.get("origin")).toBeNull();
  expect(headers.get("referer")).toBeNull();
});
