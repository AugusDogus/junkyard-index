import { expect, test } from "bun:test";
import { betterAuth } from "better-auth/minimal";
import { memoryAdapter } from "better-auth/adapters/memory";
import { Schema } from "effect";
import { AuthPage } from "@junkyard-index/hosted-cloud-web/auth-page";
import { credentialOptions } from "./credential-options.ts";

test("Discord signups require current terms and later sign-ins keep the account email", async () => {
  const origin = "https://fixture.example.invalid";
  const memory = { user: [], session: [], account: [], verification: [] };
  const discordId = "424242424242424242";
  const recorded: string[] = [];

  const auth = betterAuth({
    baseURL: origin,
    secret: crypto.randomUUID() + crypto.randomUUID(),
    database: memoryAdapter(memory),
    logger: { disabled: true },
    ...credentialOptions({
      discord: { clientId: "fixture", clientSecret: "fixture" },
      recordDiscord: async (_id, discord) => {
        recorded.push(discord);
      },
      sendReset: async () => {
        throw new Error("Unexpected reset delivery");
      },
    }),
  });

  // Replace the two provider network calls on this instance. Better Auth
  // still creates, verifies and consumes its own state and callback cookies.
  const discord = (await auth.$context).socialProviders.find(
    (provider) => provider.id === "discord",
  );

  if (!discord) throw new Error("Missing fixture Discord provider");
  discord.validateAuthorizationCode = async () => ({ accessToken: "fixture" });
  discord.getUserInfo = async () => ({
    user: memory.user.length
      ? { name: "Renamed", email: "moved@example.invalid", emailVerified: true }
      : { name: "Fixture", email: "discord@example.invalid", emailVerified: true },
    data: { id: discordId },
  });

  for (const [signup, version, creates] of [
    [false, AuthPage.termsVersion, false],
    [true, "expired", false],
    [true, AuthPage.termsVersion, true],
    // The returning user has since changed their Discord name and email.
    [false, AuthPage.termsVersion, true],
  ] as const) {
    const start = await auth.handler(
      new Request(origin + "/api/auth/sign-in/social", {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({
          provider: "discord",
          requestSignUp: signup,
          disableRedirect: true,
          callbackURL: "/search",
          additionalData: { termsVersion: version },
        }),
      }),
    );

    const payload = Schema.decodeUnknownSync(Schema.Struct({ url: Schema.String }))(
      await start.json(),
    );

    const authorize = new URL(payload.url);
    const callback = new URL(authorize.searchParams.get("redirect_uri") ?? "");
    callback.searchParams.set("code", "fixture");
    callback.searchParams.set("state", authorize.searchParams.get("state") ?? "");

    const cookie = start.headers
      .getSetCookie()
      .map((entry) => entry.split(";")[0])
      .join("; ");

    const result = await auth.handler(new Request(callback, { headers: { cookie } }));

    if (signup && !creates) {
      expect(result.status).toBe(400);
      expect(await result.text()).toContain("You must accept the current Terms of Service.");
      expect(memory.user).toHaveLength(0);
      continue;
    }

    expect(result.status).toBe(302);
    expect(new URL(result.headers.get("location") ?? "", origin).pathname).toBe(
      creates ? "/search" : "/api/auth/error",
    );
    expect(memory.user.length).toBe(creates ? 1 : 0);
  }

  expect(recorded).toEqual([discordId]);

  const user = Schema.decodeUnknownSync(
    Schema.Struct({
      name: Schema.String,
      email: Schema.String,
      email_verified: Schema.Boolean,
      terms_version: Schema.String,
      terms_accepted_at: Schema.Date,
    }),
  )(memory.user[0]);

  expect(user.name).toBe("Renamed");
  expect(user.email).toBe("discord@example.invalid");
  expect(user.email_verified).toBe(true);
  expect(user.terms_version).toBe(AuthPage.termsVersion);
});
