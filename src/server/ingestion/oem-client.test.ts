import { expect, test } from "bun:test";
import { Effect } from "effect";
import { readOemPage } from "./oem-client";
import { OEM_MAKES, OEM_ORIGIN } from "./oem-html";
import {
  ProviderChunkClock,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";

const gate: ProviderRequestGate = (request) => request;
test("OEM rejects foreign requests before network and never retries an HTTP denial", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = Object.assign(
    async () => {
      calls++;
      return new Response("denied", {
        status: 403,
        headers: { "Content-Type": "text/html" },
      });
    },
    { preconnect: original.preconnect },
  );
  try {
    const foreign = await Effect.runPromiseExit(
      readOemPage("https://foreign.example/parts/makes/", gate),
    );
    expect(foreign._tag).toBe("Failure");
    expect(calls).toBe(0);
    const denied = await Effect.runPromiseExit(readOemPage(OEM_MAKES, gate));
    expect(denied._tag).toBe("Failure");
    expect(calls).toBe(1);
  } finally {
    globalThis.fetch = original;
  }
});

test("OEM defers HTTP 429 and 503 with Retry-After instead of failing the run", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async () =>
      new Response("rate limited", {
        status: 429,
        headers: { "Content-Type": "text/html", "Retry-After": "600" },
      }),
    { preconnect: original.preconnect },
  );
  try {
    const outcome = await Effect.runPromise(
      Effect.either(readOemPage(OEM_MAKES, gate)),
    );
    expect(outcome._tag).toBe("Left");
    if (outcome._tag !== "Left") throw new Error("Expected deferral");
    expect(outcome.left).toBeInstanceOf(ProviderRefusedDeferred);
    const deferral = ProviderChunkClock.deferralOf(outcome.left);
    expect(ProviderChunkClock.cooldownOf(deferral!)?.retryAfterMs).toBe(
      600_000,
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("OEM sends a same-origin Referer header for URG /parts/ pages", async () => {
  const original = globalThis.fetch;
  const referers: Array<string | null> = [];
  globalThis.fetch = Object.assign(
    async (_input: string | URL | Request, init?: RequestInit) => {
      referers.push(new Headers(init?.headers).get("referer"));
      return new Response("<html><body>ok</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    },
    { preconnect: original.preconnect },
  );
  try {
    const body = await Effect.runPromise(readOemPage(OEM_MAKES, gate));
    expect(body).toContain("ok");
    expect(referers).toEqual([OEM_ORIGIN + "/"]);
  } finally {
    globalThis.fetch = original;
  }
});
