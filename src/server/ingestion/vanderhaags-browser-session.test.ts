import { expect, test } from "bun:test";
import { Cause, Effect, Exit, Option } from "effect";
import type { BrowserSessionLifecycle } from "./document-transport";
import {
  acquireVanderHaagsSession,
  applyVanderHaagsUserAgent,
  VanderHaagsSessionError,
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
