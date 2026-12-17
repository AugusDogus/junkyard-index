import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Option } from "effect";
import { liveAuthConfig, resolveAuthOrigins } from "./auth-handler.ts";

const readConfig = (values: Record<string, string>) =>
  Effect.runPromise(
    liveAuthConfig.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(values)))),
  );

test("resolveAuthOrigins pins production and accepts only valid workers.dev origins on previews", () => {
  expect(resolveAuthOrigins("https://junkyardindex.com/api/auth/ok", false)).toEqual({
    baseURL: "https://junkyardindex.com",
    currentURL: "https://junkyardindex.com",
    trustedOrigins: ["https://junkyardindex.com", "https://www.junkyardindex.com"],
  });

  const previewOrigin = "https://junkyard-index-rewrite-marketing-pr-961.augusdogus.workers.dev";
  expect(resolveAuthOrigins(`${previewOrigin}/api/auth/sign-in/email`, true)).toEqual({
    baseURL: previewOrigin,
    currentURL: previewOrigin,
    trustedOrigins: [previewOrigin],
  });

  for (const untrusted of [
    "https://junkyardindex.com/api/auth/ok",
    "https://evil.example/api/auth/ok",
    "http://junkyard-index-rewrite-marketing-pr-961.augusdogus.workers.dev/api/auth/ok",
    "https://junkyard-index-rewrite-marketing-pr-961.augusdogus.workers.dev:8443/api/auth/ok",
  ]) {
    expect(resolveAuthOrigins(untrusted, true)).toBeNull();
  }
});

test("liveAuthConfig enables preview mode only when JUNKYARD_PREVIEW_WRITES is set without production writes", async () => {
  const base = {
    PARALLEL_AUTH_SECRET: "a".repeat(32),
    DISCORD_CLIENT_ID: "discord-client-id",
    DISCORD_CLIENT_SECRET: "discord-client-secret",
  };

  expect(Option.isNone(await readConfig(base))).toBe(true);

  const preview = await readConfig({ ...base, JUNKYARD_PREVIEW_WRITES: "true" });
  expect(Option.isSome(preview)).toBe(true);

  if (Option.isSome(preview)) expect(preview.value.previewMode).toBe(true);

  const production = await readConfig({
    ...base,
    JUNKYARD_PRODUCTION_WRITES: "true",
    JUNKYARD_PREVIEW_WRITES: "true",
  });

  expect(Option.isSome(production)).toBe(true);

  if (Option.isSome(production)) expect(production.value.previewMode).toBe(false);
});
