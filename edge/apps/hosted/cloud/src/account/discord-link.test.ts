import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { AuthPage } from "@junkyard-index/hosted-cloud-web/auth-page";
import { DiscordLink } from "@junkyard-index/hosted-cloud-web/discord-link";
import { ConfigProvider, Effect, ManagedRuntime, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { createAlertPreferences } from "../migrations/alert-preferences.ts";
import { createAuth } from "../migrations/auth.ts";
import { addSavedSearchAlertPause } from "../migrations/saved-search-alert-pause.ts";
import { handleLiveAuthRequest, type LiveAuthConfig } from "./auth-handler.ts";
import { savedSearchDiscordReady } from "./saved-searches/store.ts";
import { sessionIdentity } from "./session.ts";
import { mutateAccountSettings, readAccountSettings } from "./settings-service.ts";

const origin = "https://junkyardindex.com";
const settingsPage = "/settings/notifications";
const secret = Redacted.make(crypto.randomUUID() + crypto.randomUUID());
const db = ManagedRuntime.make(PgliteClient.layer());
let networkFetch: typeof globalThis.fetch | null = null;

const config: LiveAuthConfig = {
  previewMode: false,
  secret,
  discordClientId: "fixture",
  discordClientSecret: Redacted.make("fixture"),
  nightmailApiKey: Redacted.make(""),
  nightmailFromEmail: "alerts@example.invalid",
  nightmailBaseUrl: "https://mail.example.invalid",
};

const discordUser = { id: "424242424242424242", email: "gamer@example.invalid", verified: true };
let profile = discordUser;
let directMessages: string[] = [];

const discordApi = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);

  const path = decodeURIComponent(url.pathname);

  if (url.origin !== "https://discord.com") throw new Error("Unexpected request to " + url.href);

  if (path === "/api/oauth2/token")
    return Response.json({
      access_token: "fixture",
      token_type: "Bearer",
      expires_in: 604800,
      scope: "identify email",
    });

  if (path === "/api/users/@me")
    return Response.json({
      ...profile,
      username: "gamer",
      global_name: "Gamer",
      discriminator: "0",
      avatar: null,
    });

  if (path === "/api/v10/users/@me/channels") {
    directMessages.push(String(init?.body));

    return Response.json({ id: "dm-channel" });
  }

  if (path === "/api/v10/channels/dm-channel/messages") return Response.json({ id: "m" });

  throw new Error("Unexpected Discord request to " + path);
};

const auth = (request: Request) => db.runPromise(handleLiveAuthRequest(request, config));

type AuthBody = Readonly<Record<string, string | boolean | Readonly<Record<string, string>>>>;

const post = (path: string, body: AuthBody, cookie = "") =>
  auth(
    new Request(origin + path, {
      method: "POST",
      headers: { "content-type": "application/json", origin, cookie },
      body: JSON.stringify(body),
    }),
  );

const cookies = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((entry) => entry.split(";")[0])
    .join("; ");

const sessionEmail = async (cookie: string) =>
  (await db.runPromise(sessionIdentity(cookie, secret)))?.email ?? null;

async function signUp(email: string) {
  const password = crypto.randomUUID();

  const response = await post("/api/auth/sign-up/email", {
    email,
    password,
    name: "Driver",
    termsVersion: AuthPage.termsVersion,
  });

  expect(response.status).toBe(200);

  return { cookie: cookies(response), password };
}

// Follows the browser from the start request through Discord's redirect back.
async function throughDiscord(
  start: Response,
  cookie: string,
  answer: Record<string, string> = { code: "fixture" },
) {
  expect(start.status).toBe(200);

  const { url } = Schema.decodeUnknownSync(Schema.Struct({ url: Schema.String }))(
    await start.json(),
  );

  const authorize = new URL(url);
  const callback = new URL(authorize.searchParams.get("redirect_uri") ?? "");

  expect(callback.href).toBe(origin + "/api/auth/callback/discord");
  callback.searchParams.set("state", authorize.searchParams.get("state") ?? "");

  for (const [key, value] of Object.entries(answer)) callback.searchParams.set(key, value);

  const response = await auth(
    new Request(callback, { headers: { cookie: [cookie, cookies(start)].join("; ") } }),
  );

  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("location") ?? "", origin);

  return {
    path: location.pathname,
    search: location.search,
    signedInAs: cookies(response).includes("session_token=")
      ? await sessionEmail(cookies(response))
      : null,
  };
}

const connect = async (cookie: string, answer?: Record<string, string>) =>
  throughDiscord(await post(DiscordLink.endpoint, DiscordLink.request, cookie), cookie, answer);

const discordSignIn = async (extra: AuthBody = {}) =>
  throughDiscord(
    await post("/api/auth/sign-in/social", {
      provider: "discord",
      callbackURL: "/search",
      ...extra,
    }),
    "",
  );

const links = () =>
  db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      return yield* sql`SELECT u.email, u.email_verified, u.discord_id, a.account_id, a.scope FROM auth."user" u
        LEFT JOIN auth.account a ON a.user_id = u.id AND a.provider_id = 'discord' ORDER BY u.email`;
    }),
  );

const botConfig = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ DISCORD_CLIENT_ID: "fixture", DISCORD_BOT_TOKEN: "fixture" }),
);

beforeAll(
  () =>
    db.runPromise(
      createAuth.pipe(
        Effect.andThen(createAlertPreferences),
        Effect.andThen(addSavedSearchAlertPause),
      ),
    ),
  30000,
);

beforeEach(async () => {
  profile = discordUser;
  directMessages = [];
  const currentFetch = globalThis.fetch;
  networkFetch = currentFetch;
  globalThis.fetch = Object.assign(discordApi, { preconnect: currentFetch.preconnect });
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM auth."user"`;
    }),
  );
});

afterEach(() => {
  if (networkFetch) {
    globalThis.fetch = networkFetch;
    networkFetch = null;
  }
});

afterAll(async () => {
  if (networkFetch) {
    globalThis.fetch = networkFetch;
    networkFetch = null;
  }

  await db.dispose();
});

test("connecting Discord links it to the signed-in password user and makes alerts usable", async () => {
  const { cookie, password } = await signUp("driver@example.invalid");

  expect(await connect(cookie)).toEqual({ path: settingsPage, search: "", signedInAs: null });
  expect(await sessionEmail(cookie)).toBe("driver@example.invalid");
  expect(await links()).toEqual([
    {
      email: "driver@example.invalid",
      email_verified: false,
      discord_id: discordUser.id,
      account_id: discordUser.id,
      scope: "identify,email",
    },
  ]);

  const settings = await db.runPromise(
    readAccountSettings(cookie, secret).pipe(Effect.provide(botConfig)),
  );

  expect(settings).toMatchObject({
    ok: true,
    state: { discord: { linked: true, discordId: discordUser.id, appInstalled: false } },
  });

  const act = (kind: "verify_discord" | "disconnect_discord") =>
    db.runPromise(mutateAccountSettings(cookie, secret, { kind }).pipe(Effect.provide(botConfig)));

  const user = settings.ok ? settings.state.user.id : "";

  expect(await act("verify_discord")).toMatchObject({
    ok: true,
    state: { discord: { linked: true, appInstalled: true } },
  });
  expect(directMessages).toEqual([JSON.stringify({ recipient_id: discordUser.id })]);
  expect(await db.runPromise(savedSearchDiscordReady(user))).toBe(true);

  // Alert mail and password sign-in use the account email, not Discord's.
  expect(await discordSignIn()).toEqual({
    path: "/search",
    search: "",
    signedInAs: "driver@example.invalid",
  });
  expect(await links()).toMatchObject([{ email: "driver@example.invalid", email_verified: false }]);
  expect(
    (await post("/api/auth/sign-in/email", { email: "driver@example.invalid", password })).status,
  ).toBe(200);

  // Alerts paused by a failed payment must not bring Discord back after this.
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO alerts.saved_search(id,user_id,name,query,filters,
        email_alerts_paused_for_billing,discord_alerts_paused_for_billing)
        VALUES('paused',${user},'Paused','civic','{}',true,true)`;
    }),
  );

  expect(await act("disconnect_discord")).toMatchObject({
    ok: true,
    state: { discord: { appInstalled: false } },
  });
  expect(await db.runPromise(savedSearchDiscordReady(user))).toBe(false);
  expect(
    await db.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        return yield* sql`SELECT email_alerts_paused_for_billing AS email, discord_alerts_paused_for_billing AS discord
          FROM alerts.saved_search`;
      }),
    ),
  ).toEqual([{ email: true, discord: false }]);
});

test("a Discord account linked to someone else is refused without moving it or switching users", async () => {
  const owner = await discordSignIn({
    requestSignUp: true,
    additionalData: { termsVersion: AuthPage.termsVersion },
  });

  expect(owner.signedInAs).toBe(discordUser.email);
  const { cookie } = await signUp("driver@example.invalid");
  const before = await links();
  const refused = await connect(cookie);

  expect(refused).toMatchObject({ path: settingsPage, signedInAs: null });
  expect(DiscordLink.failure(refused.search)).toContain(
    "already linked to a different Junkyard Index account",
  );
  expect(await sessionEmail(cookie)).toBe("driver@example.invalid");
  expect(await links()).toEqual(before);
  expect(before).toMatchObject([
    { email: "driver@example.invalid", discord_id: null, account_id: null },
    { email: discordUser.email, discord_id: discordUser.id, account_id: discordUser.id },
  ]);
});

test("a cancelled, unverified or signed-out request links nothing", async () => {
  const { cookie } = await signUp("driver@example.invalid");
  const cancelled = await connect(cookie, { error: "access_denied" });

  expect(cancelled).toMatchObject({ path: settingsPage, signedInAs: null });
  expect(DiscordLink.failure(cancelled.search)).toContain("cancelled");

  profile = { ...discordUser, verified: false };
  const unverified = await connect(cookie);

  expect(unverified).toMatchObject({ path: settingsPage, signedInAs: null });
  expect(DiscordLink.failure(unverified.search)).toContain("verified on Discord");
  expect((await post(DiscordLink.endpoint, DiscordLink.request)).status).toBe(401);
  expect(await sessionEmail(cookie)).toBe("driver@example.invalid");
  expect(await links()).toMatchObject([{ discord_id: null, account_id: null }]);
});

test("signing in with Discord still does not link an unverified password account", async () => {
  await signUp(discordUser.email);

  expect(await discordSignIn()).toEqual({
    path: "/api/auth/error",
    search: "?error=account_not_linked",
    signedInAs: null,
  });
  expect(await links()).toMatchObject([{ discord_id: null, account_id: null }]);
});
