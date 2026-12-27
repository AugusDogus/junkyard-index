import { Schema } from "effect";
import { expect, test } from "bun:test";
import { betterAuth } from "better-auth/minimal";
import { memoryAdapter } from "better-auth/adapters/memory";
import { AuthPage } from "@junkyard-index/hosted-cloud-web/auth-page";
import { credentialOptions } from "./credential-options.ts";

test("issues a credential session only after the current terms and records a single-use reset", async () => {
  const origin = "https://fixture.example.invalid";
  const email = "account@example.invalid";
  const memory = { user: [], session: [], account: [], verification: [] };
  const resetUrls: URL[] = [];

  const auth = betterAuth({
    baseURL: origin,
    database: memoryAdapter(memory),
    secret: crypto.randomUUID() + crypto.randomUUID(),
    logger: { disabled: true },
    ...credentialOptions({
      discord: { clientId: "fixture", clientSecret: "fixture" },
      recordDiscord: async () => {
        throw new Error("Unexpected Discord account");
      },
      sendReset: async (address, url) => {
        expect(address).toBe(email);
        resetUrls.push(new URL(url));
      },
    }),
  });

  const post = (route: string, body: Record<string, string>) =>
    auth.handler(
      new Request(origin + "/api/auth/" + route, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify(body),
      }),
    );

  const details = { email, name: "Fixture", password: crypto.randomUUID() };

  expect((await post("sign-up/email", details)).status).toBe(400);
  expect((await post("sign-up/email", { ...details, termsVersion: "expired" })).status).toBe(400);
  expect(memory.user).toHaveLength(0);
  const signedUp = await post("sign-up/email", { ...details, termsVersion: AuthPage.termsVersion });

  expect(signedUp.status).toBe(200);
  expect(signedUp.headers.get("set-cookie")).toContain("__Secure-better-auth.session_token");

  const accepted = Schema.decodeUnknownSync(
    Schema.Struct({
      terms_version: Schema.String,
      terms_accepted_at: Schema.Date,
      email_verified: Schema.Boolean,
    }),
  )(memory.user[0]);

  expect(accepted.terms_version).toBe(AuthPage.termsVersion);
  expect(accepted.email_verified).toBe(false);
  expect(
    (await post("request-password-reset", { email, redirectTo: "/auth/reset-password" })).status,
  ).toBe(200);
  expect(resetUrls).toHaveLength(1);
  const callback = resetUrls[0];

  expect(callback?.origin).toBe(origin);

  if (!callback) throw new Error("Missing password reset link");
  const redirect = await auth.handler(new Request(callback));
  const token = new URL(redirect.headers.get("location") ?? "", origin).searchParams.get("token");

  expect(token).toBeTruthy();

  if (!token) throw new Error("Missing reset token");
  const password = crypto.randomUUID();

  expect((await post("reset-password", { token, newPassword: password })).status).toBe(200);
  expect((await post("reset-password", { token, newPassword: password })).status).toBe(400);
  expect((await post("sign-in/email", { email, password: details.password })).status).toBe(401);
  const signedIn = await post("sign-in/email", { email, password });
  expect(signedIn.status).toBe(200);

  const sessionCookie = signedIn.headers.get("set-cookie")?.split(";")[0] ?? "";
  expect(sessionCookie).toContain("__Secure-better-auth.session_token=");

  const renamed = await auth.handler(
    new Request(origin + "/api/auth/update-user", {
      method: "POST",
      headers: { "content-type": "application/json", origin, cookie: sessionCookie },
      body: JSON.stringify({ name: "Alex Driver" }),
    }),
  );

  expect(renamed.status).toBe(200);
  expect(
    Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String }))(memory.user[0]).name,
  ).toBe("Alex Driver");
});
