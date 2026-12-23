import { expect, test } from "bun:test";
import {
  Cause,
  Effect,
  Either,
  Exit,
  Fiber,
  Option,
  TestClock,
  TestContext,
} from "effect";
import type { BrowserSessionLifecycle } from "./document-transport";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
} from "./provider-chunk-clock";
import {
  acquireVanderHaagsSession,
  applyVanderHaagsUserAgent,
  readVanderHaagsDocument,
  VanderHaagsSessionError,
  type VanderHaagsFetchOutcome,
} from "./vanderhaags-browser-session";

test("the session presents a Windows Chrome identity, which the site's WAF still serves", async () => {
  // December 9, 2026: the site answered HTTP 403 to every Linux Chrome user
  // agent (curl and browsers alike) and 200 to Windows and Mac Chrome.
  const sent: { method: string; params: unknown }[] = [];
  await applyVanderHaagsUserAgent({
    send: async (method, params) => {
      sent.push({ method, params });
      return {};
    },
  });
  expect(sent).toEqual([
    {
      method: "Network.setUserAgentOverride",
      params: {
        userAgent: expect.stringContaining("(Windows NT 10.0; Win64; x64)"),
        platform: "Win32",
      },
    },
  ]);
  expect(JSON.stringify(sent)).not.toContain("Linux");
});

test("a failed browser step names the step and its cause instead of an unknown error", async () => {
  const sessions: BrowserSessionLifecycle = {
    provider: "kernel",
    lease: Effect.void,
    create: async () => ({ id: "s1", wsEndpoint: "ws://127.0.0.1:9/" }),
    stop: async () => undefined,
  };
  const exit = await Effect.runPromiseExit(
    Effect.scoped(acquireVanderHaagsSession(sessions)),
  );
  const failure = Exit.isFailure(exit)
    ? Option.getOrUndefined(Cause.failureOption(exit.cause))
    : undefined;
  expect(failure).toBeInstanceOf(VanderHaagsSessionError);
  expect(String(failure)).toContain("connect to the remote browser");
  expect(String(failure)).not.toContain("unknown error");
});

function runReadWithTestClock(
  outcomes: readonly VanderHaagsFetchOutcome[],
  path = "/detailview.php?part=26012269",
) {
  let calls = 0;
  return Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* readVanderHaagsDocument(path, async () => {
        const next = outcomes[Math.min(calls, outcomes.length - 1)];
        calls++;
        return (
          next ?? { ok: false, status: 500, reason: "unexpected empty outcome" }
        );
      }).pipe(Effect.either, Effect.fork);
      for (let i = 0; i < 6; i++) yield* TestClock.adjust("5 seconds");
      const result = yield* Fiber.join(fiber);
      return { result, calls };
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
}

test("readVanderHaagsDocument retries transient HTTP 5xx and succeeds on recovery", async () => {
  const { result, calls } = await runReadWithTestClock([
    {
      ok: false,
      status: 500,
      reason:
        "Vander Haags inventory returned HTTP 500 or an unexpected response type",
    },
    { ok: true, html: "<html>recovered</html>" },
  ]);
  expect(calls).toBe(2);
  expect(Either.isRight(result)).toBe(true);
  if (Either.isRight(result))
    expect(result.right).toBe("<html>recovered</html>");
});

test("readVanderHaagsDocument defers as ProviderNotReadyDeferred when HTTP 5xx persists", async () => {
  const { result, calls } = await runReadWithTestClock([
    {
      ok: false,
      status: 500,
      reason:
        "Vander Haags inventory returned HTTP 500 or an unexpected response type",
    },
  ]);
  expect(calls).toBe(3);
  expect(Either.isLeft(result)).toBe(true);
  if (Either.isLeft(result)) {
    expect(result.left).toBeInstanceOf(ProviderNotReadyDeferred);
    expect(ProviderChunkClock.isDeferral(result.left)).toBe(true);
    expect(result.left.message).toContain("HTTP 500");
  }
});

test("readVanderHaagsDocument fails immediately with VanderHaagsSessionError on non-5xx", async () => {
  const { result, calls } = await runReadWithTestClock([
    {
      ok: false,
      status: 404,
      reason:
        "Vander Haags inventory returned HTTP 404 or an unexpected response type",
    },
  ]);
  expect(calls).toBe(1);
  expect(Either.isLeft(result)).toBe(true);
  if (Either.isLeft(result)) {
    expect(result.left).toBeInstanceOf(VanderHaagsSessionError);
    expect(ProviderChunkClock.isDeferral(result.left)).toBe(false);
  }
});
