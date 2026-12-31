import { readFileSync } from "node:fs";
import { PgliteClient } from "@effect/sql-pglite";
import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Option, Redacted } from "effect";
import { createAuth } from "../migrations/auth.ts";
import { createDemandIntake } from "../migrations/demand-intake.ts";
import { createFormInbox } from "../migrations/form-inbox.ts";
import {
  receivePartPullRequest,
  receiveProWaitlist,
  receivePullerApplication,
} from "./demand-inbox.ts";
import { liveFormMailConfig, receiveContact, receiveYard } from "./inbox.ts";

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

test("all owner form emails render through the shared layout with XSS escaping and under 102 KB", async () => {
  const sent: Array<{
    readonly subject: string;
    readonly text: string;
    readonly html: string;
    readonly replyTo?: readonly string[];
  }> = [];

  const transport: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);

      if (url.includes("/v1/emails/send")) {
        sent.push(JSON.parse(String(init?.body)));
      }

      return Response.json({ id: "email_form", status: "queued" }, { status: 202 });
    },
    { preconnect: fetch.preconnect },
  );

  const liveConfig = ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      JUNKYARD_PRODUCTION_WRITES: "true",
      NIGHTMAIL_API_KEY: "nm_form_test",
      NIGHTMAIL_BASE_URL: "https://mail.example.invalid",
    }),
  );

  const xss = `<script>alert("x" & 'y')</script>`;

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* createAuth;
      yield* createFormInbox;
      yield* createDemandIntake;

      yield* receiveContact(
        {
          name: `Alex ${xss}`,
          email: "alex@example.invalid",
          message: `Line 1 ${xss}\nLine 2`,
        },
        transport,
      );

      yield* receiveYard(
        {
          yardName: `Yard ${xss}`,
          website: "https://yard.example.invalid",
          requesterEmail: "req@example.invalid",
        },
        null,
        "rate-yard",
        transport,
      );

      yield* receiveProWaitlist(
        {
          email: "pro@example.invalid",
          role: "parts_flipper",
          targetPrice: "29_mo",
          topFeature: "instant_alerts",
          donorFocus: `Focus ${xss}`,
          sourcePage: "pro",
        },
        null,
        "rate-pro",
        transport,
      );

      yield* receivePartPullRequest(
        {
          requesterName: `Jordan ${xss}`,
          requesterEmail: "jordan@example.invalid",
          vehicleSummary: `2008 Subaru ${xss}`,
          partNeeded: `Headlight ${xss}`,
          destinationZip: "97209",
          budgetRange: "150_350",
          deliveryPreference: "ship_to_me",
          referenceVin: "4S3BL676884200001",
          notes: `Notes ${xss}`,
        },
        null,
        "rate-part",
        transport,
      );

      yield* receivePullerApplication(
        {
          name: `Carlos ${xss}`,
          email: "carlos@example.invalid",
          homeZip: "78745",
          metroArea: `Austin ${xss}`,
          frequentYards: `LKQ ${xss}`,
          canShip: true,
          specialties: `Trucks ${xss}`,
        },
        null,
        "rate-puller",
        transport,
      );
    }).pipe(Effect.provide([PgliteClient.layer({}), liveConfig])),
  );

  expect(sent).toHaveLength(5);

  for (const email of sent) {
    expect(email.html).toContain("<!DOCTYPE html");
    expect(email.html).toContain("https://junkyardindex.com/icon.png");
    expect(email.html).toContain("Junkyard Index");
    expect(email.html).not.toContain("<script>");
    expect(email.html).toContain(
      "&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;",
    );
    expect(email.html).not.toContain("\u2014");
    expect(Buffer.byteLength(email.html, "utf8")).toBeLessThan(102_400);
  }

  expect(sent[0]?.subject).toContain("Contact Form:");
  expect(sent[0]?.text).toContain("Line 2");
  expect(sent[1]?.subject).toContain("Yard Request:");
  expect(sent[2]?.subject).toContain("Pro Waitlist:");
  expect(sent[3]?.subject).toContain("Part Pull Request:");
  expect(sent[4]?.subject).toContain("Local Puller Application:");
});

test("all migrated email senders use @junkyard-index/email and remove legacy hand-written HTML builders", () => {
  const senderPaths = [
    "../account/auth-handler.ts",
    "../alert-inbox/render-email.ts",
    "../bounties/service.ts",
    "../bounties/puller-alerts.ts",
    "../bounties/problems.ts",
    "./inbox.ts",
    "./demand-inbox.ts",
  ];

  for (const relativePath of senderPaths) {
    const source = readFileSync(new URL(relativePath, import.meta.url), "utf8");

    expect(source).toContain("@junkyard-index/email");
    expect(source).not.toContain("<!DOCTYPE html");
    expect(source).not.toContain("function escapeHtml");
    expect(source).not.toContain("const escapeHtml");
    expect(source).not.toContain("<h2>");
    expect(source).not.toContain("<p>");
    expect(source).not.toContain("<p style=");
    expect(source).not.toContain("\u2014");
  }
});
