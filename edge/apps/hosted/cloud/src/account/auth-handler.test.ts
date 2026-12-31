import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Option, Redacted } from "effect";
import { liveAuthConfig, resolveAuthOrigins, sendPasswordResetEmail } from "./auth-handler.ts";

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

  if (Option.isSome(production)) {
    expect(production.value.previewMode).toBe(false);
    expect(production.value.nightmailFromEmail).toBe("alerts@junkyardindex.com");
  }
});

test("sendPasswordResetEmail sends via Nightmail and skips when API key is empty", async () => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];

  const transport: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });

      return new Response(
        JSON.stringify({ id: "email_reset", status: "queued", simulated: false }),
        {
          status: 202,
          headers: { "content-type": "application/json" },
        },
      );
    },
    { preconnect: fetch.preconnect },
  );

  await sendPasswordResetEmail(
    Redacted.make(""),
    "alerts@junkyardindex.com",
    "driver@example.invalid",
    "https://junkyardindex.com/auth/reset-password?token=abc",
    undefined,
    transport,
  );
  expect(calls).toHaveLength(0);

  await sendPasswordResetEmail(
    Redacted.make("nm_reset_key"),
    "alerts@junkyardindex.com",
    "driver@example.invalid",
    "https://junkyardindex.com/auth/reset-password?token=abc",
    undefined,
    transport,
  );

  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe("https://nightmail.dev/v1/emails/send");
  const payload = JSON.parse(String(calls[0]?.init?.body));

  expect(payload).toMatchObject({
    from: "Junkyard Index <alerts@junkyardindex.com>",
    to: ["driver@example.invalid"],
    replyTo: ["support@junkyardindex.com"],
    kind: "transactional",
    subject: "Reset your password",
    text: "Reset your Junkyard Index password using this link:\n\nhttps://junkyardindex.com/auth/reset-password?token=abc",
  });
  expect(payload.html).toContain("https://junkyardindex.com/icon.png");
  expect(payload.html).toContain("Reset your password");
  expect(payload.html).toContain("Reset password");
  expect(payload.html).toContain("https://junkyardindex.com/auth/reset-password?token=abc");
  expect(payload.html).toContain("This link will expire in 1 hour.");
  expect(payload.html).not.toContain("\u2014");
  expect(Buffer.byteLength(payload.html, "utf8")).toBeLessThan(102_400);

  await sendPasswordResetEmail(
    Redacted.make("nm_reset_key"),
    "alerts@junkyardindex.com",
    "driver@example.invalid",
    `https://junkyardindex.com/auth/reset-password?token="><script>alert('x')</script>&a=1`,
    undefined,
    transport,
  );

  const escapedPayload = JSON.parse(String(calls[1]?.init?.body));
  expect(escapedPayload.html).not.toContain("<script>");
  expect(escapedPayload.html).toContain(
    "&quot;&gt;&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;",
  );
});
