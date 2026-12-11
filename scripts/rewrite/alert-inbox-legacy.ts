// Run in the dependency-installed pinned behavior checkout with synthetic
// fixture credentials. Example from the project root on Linux:
// unshare -Urn sh -c 'ip link set lo up && exec bun scripts/rewrite/alert-inbox-legacy.ts "$@"' sh PROJECTION NEW_GOLDEN PINNED_CHECKOUT
import { DefaultRestOptions } from "@discordjs/rest";
import { networkInterfaces } from "node:os";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { z } from "zod";
import {
  emailContent,
  emailSemantics,
  revision,
  sample,
  sha256,
} from "./alert-inbox-evidence";

async function capture() {
  if (
    Object.values(networkInterfaces()).some((addresses) =>
      addresses?.some((a) => !a.internal),
    )
  )
    throw Error(
      "Legacy alert serialization requires a loopback-only network namespace.",
    );
  const [projected, file, refDir] = process.argv.slice(2);
  if (!projected || !file || !refDir)
    throw Error("Pass projection, unused output, pinned reference directory.");
  const ref = resolve(refDir);
  if (
    execFileSync("git", ["-C", ref, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim() !== revision
  )
    throw Error("Wrong reference revision.");
  execFileSync("git", [
    "-C",
    ref,
    "diff",
    "--quiet",
    "HEAD",
    "--",
    "src",
    "package.json",
    "bun.lock",
    "tsconfig.json",
  ]);
  const data = await Bun.file(projected).bytes();
  const projectedInput = sample.parse(
    JSON.parse(new TextDecoder().decode(data)),
  );
  const sent: z.infer<typeof emailContent>[] = [];
  const discordWire: unknown[] = [];
  const channelId = "100000000000000001";
  const sink = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (
        req.method === "POST" &&
        req.headers.get("authorization") === "Bot fixture-bot"
      ) {
        if (path === "/api/v10/users/@me/channels") {
          z.object({ recipient_id: z.literal("fixture-discord") })
            .strict()
            .parse(await req.json());
          return Response.json({ id: channelId });
        }
        if (path === "/api/v10/channels/" + channelId + "/messages") {
          const message = z
            .object({
              embeds: z.array(z.unknown()),
              nonce: z.string().regex(/^[0-9a-f]{25}$/u),
              enforce_nonce: z.literal(true),
            })
            .strict()
            .parse(await req.json());
          discordWire.push(message);
          return Response.json({ id: "100000000000000002" });
        }
      }
      if (
        req.method !== "POST" ||
        new URL(req.url).pathname !== "/emails" ||
        req.headers.get("authorization") !== "Bearer re_fixture"
      )
        return new Response(null, { status: 403 });
      const payload = z
        .object({
          to: z.union([
            z.literal("fixture@example.invalid"),
            z.tuple([z.literal("fixture@example.invalid")]),
          ]),
          from: z.literal("Junkyard Index <from@example.invalid>"),
          ...emailContent.shape,
        })
        .strict()
        .parse(await req.json());
      const { subject, html, text, headers } = payload;
      sent.push({ subject, html, text, headers });
      return Response.json({ id: "fixture" });
    },
  });
  try {
    Object.assign(process.env, {
      SKIP_ENV_VALIDATION: "1",
      DISCORD_BOT_TOKEN: "fixture-bot",
      RESEND_API_KEY: "re_fixture",
      RESEND_BASE_URL: sink.url.origin,
      RESEND_FROM_EMAIL: "from@example.invalid",
      NEXT_PUBLIC_APP_URL: "https://test-inbox.invalid",
      UNSUBSCRIBE_SECRET: "junkyard-test-inbox-fixture",
      TZ: "UTC",
      SENTRY_DSN: "",
      NEXT_PUBLIC_SENTRY_DSN: "",
    });
    const { sendEmailDigest }: typeof import("../../src/lib/email") =
      await import(join(ref, "src/lib/email.ts"));
    // The pinned sender constructs its REST client at import time.
    Object.assign(DefaultRestOptions, { api: sink.url.origin + "/api" });
    const { sendDiscordAlerts }: typeof import("../../src/lib/discord") =
      await import(join(ref, "src/lib/discord.ts"));
    const { HiddenSources }: typeof import("../../src/lib/hidden-source") =
      await import(join(ref, "src/lib/hidden-source.ts"));
    const {
      deliverDurableAlertIntentBatch,
    }: typeof import("../../src/server/alerts/durable-alert-delivery") =
      await import(join(ref, "src/server/alerts/durable-alert-delivery.ts"));
    const {
      parseNotificationIntentPayload,
    }: typeof import("../../src/server/alerts/notification-intent-payload") =
      await import(
        join(ref, "src/server/alerts/notification-intent-payload.ts")
      );
    const cases = [];
    for (const entry of projectedInput.cases) {
      const hidden = HiddenSources.of(entry.hiddenSources);
      const userId = "test-inbox-recipient",
        email = "fixture@example.invalid";
      const claim = entry.intents.map(({ id, payload }) => ({
        id,
        payload: JSON.stringify(payload),
        publicationSequence: 2,
        searchMatchVersion: 1,
        channelConfigVersion: 1,
        channel: entry.channel,
        userId,
        savedSearchId: payload.searchId,
        deliveryGroupId: entry.groupId,
        claimToken: "fixture",
        status: "sending",
        attempts: 1,
        runId: null,
        alertCheckId: "fixture-check",
        nextAttemptAt: null,
        lastError: null,
        createdAt: new Date(0),
        deliveredAt: null,
        cancelledAt: null,
        claimedAt: new Date(0),
      }));
      const messages: unknown[] = [];
      let delivered = 0;
      const unexpected = () => {
        throw Error("Unexpected legacy intent outcome.");
      };
      await deliverDurableAlertIntentBatch({
        alertsEnabled: async () => true,
        claimEmailGroup: async () => (entry.channel === "email" ? claim : []),
        claimDiscordGroup: async () =>
          entry.channel === "discord" ? claim : [],
        loadTargets: async (ids) =>
          ids.map((searchId) => ({
            searchId,
            userId,
            email,
            discordId: "fixture-discord",
            discordAppInstalled: true,
            searchMatchVersion: 1,
            emailConfigVersion: 1,
            discordConfigVersion: 1,
            emailAlertsEnabled: true,
            discordAlertsEnabled: true,
            emailStartSequence: 0,
            discordStartSequence: 0,
          })),
        parsePayload: parseNotificationIntentPayload,
        reportInvalidPayload: unexpected,
        hasAlertEntitlement: async () => true,
        sendEmailDigest: async (recipient, digest, options) => {
          const result = await sendEmailDigest(recipient, digest, {
            ...options,
            hiddenSources: hidden,
          });
          const content = sent.shift();
          if (!result.success || !content || sent.length)
            throw Error("Missing loopback email.");
          messages.push({
            channel: "email",
            groupId: options.idempotencyKey,
            message: emailSemantics(content),
          });
          return result;
        },
        sendDiscordAlerts: async (recipient, alerts, options) => {
          const result = await sendDiscordAlerts(recipient, alerts, {
            ...options,
            hiddenSources: hidden,
          });
          if (!result.success || discordWire.length !== alerts.length)
            throw Error("Incomplete loopback Discord delivery.");
          for (const alert of alerts) {
            messages.push({
              channel: "discord",
              groupId: options.idempotencyKey,
              searchId: alert.searchId,
              message: discordWire.shift(),
            });
          }
          return result;
        },
        markDelivered: async (intents) => {
          delivered += intents.length;
        },
        retryIntents: unexpected,
        cancelIntents: unexpected,
      });
      if (delivered !== claim.length)
        throw Error("Incomplete legacy delivery.");
      cases.push({ groupId: entry.groupId, messages });
    }
    const result = {
      version: 1,
      reference: revision,
      rawSha256: projectedInput.rawSha256,
      projectionSha256: sha256(data),
      cases,
    };
    await writeFile(file, JSON.stringify(result), { mode: 0o600, flag: "wx" });
    console.log(
      JSON.stringify({
        cases: cases.length,
        messages: cases.reduce((n, c) => n + c.messages.length, 0),
        realSends: 0,
      }),
    );
  } finally {
    await sink.stop(true);
  }
}

await capture().catch(() => {
  console.error(
    "Legacy capture failed. Use a loopback-only namespace with lo up, a clean dependency-installed pinned checkout, the projected archive and a new output path.",
  );
  process.exitCode = 1;
});
