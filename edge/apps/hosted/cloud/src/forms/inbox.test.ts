import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Option, Redacted } from "effect";
import { liveFormMailConfig } from "./inbox.ts";

const readConfig = (values: Record<string, string>) =>
  Effect.runPromise(
    liveFormMailConfig.pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(values))),
    ),
  );

test("liveFormMailConfig is disabled without production writes or NIGHTMAIL_API_KEY and defaults to augie@junkyardindex.com", async () => {
  expect(Option.isNone(await readConfig({ NIGHTMAIL_API_KEY: "nm_key" }))).toBe(true);
  expect(Option.isNone(await readConfig({ JUNKYARD_PRODUCTION_WRITES: "true" }))).toBe(true);

  const live = await readConfig({
    JUNKYARD_PRODUCTION_WRITES: "true",
    NIGHTMAIL_API_KEY: "nm_live_key",
  });

  expect(Option.isSome(live)).toBe(true);

  if (Option.isSome(live)) {
    expect(Redacted.value(live.value.nightmailApiKey)).toBe("nm_live_key");
    expect(live.value.fromEmail).toBe("support@junkyardindex.com");
    expect(live.value.contactEmail).toBe("augie@junkyardindex.com");
    expect(live.value.contactEmail).not.toContain("whisp.chat");
    expect(live.value.baseUrl).toBe("https://nightmail.dev");
  }
});
