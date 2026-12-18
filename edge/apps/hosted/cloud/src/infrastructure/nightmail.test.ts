import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Redacted } from "effect";
import {
  DEFAULT_NIGHTMAIL_BASE_URL,
  extractUnsubscribeUrl,
  nightmailBaseUrlConfig,
  sendNightmailEmail,
} from "./nightmail.ts";

test("extractUnsubscribeUrl parses RFC 8058 HTTPS angle-bracket headers", () => {
  expect(
    extractUnsubscribeUrl({
      "List-Unsubscribe": "<https://junkyardindex.com/api/unsubscribe?id=s1&token=abc>",
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    }),
  ).toBe("https://junkyardindex.com/api/unsubscribe?id=s1&token=abc");

  expect(
    extractUnsubscribeUrl({ "List-Unsubscribe": "<http://insecure.example/u>" }),
  ).toBeUndefined();
  expect(extractUnsubscribeUrl({})).toBeUndefined();
});

test("nightmailBaseUrlConfig defaults to nightmail.dev and normalizes valid custom HTTPS URLs", async () => {
  const read = (values: Record<string, string>) =>
    Effect.runPromise(
      nightmailBaseUrlConfig.pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(values))),
      ),
    );

  expect(await read({})).toBe(DEFAULT_NIGHTMAIL_BASE_URL);
  expect(await read({ NIGHTMAIL_BASE_URL: "https://mail.example.com///" })).toBe(
    "https://mail.example.com",
  );
  expect(await read({ NIGHTMAIL_BASE_URL: "http://insecure.example" })).toBe(
    DEFAULT_NIGHTMAIL_BASE_URL,
  );
});

test("sendNightmailEmail sends transactional payload with bearer auth, idempotency key, replyTo, and unsubscribe", async () => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];

  const transport: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });

      return new Response(JSON.stringify({ id: "email_123", status: "queued", simulated: false }), {
        status: 202,
        headers: { "content-type": "application/json" },
      });
    },
    { preconnect: fetch.preconnect },
  );

  await Effect.runPromise(
    sendNightmailEmail(
      {
        apiKey: Redacted.make("nm_test_secret"),
        from: "Junkyard Index <alerts@junkyardindex.com>",
        to: ["driver@example.invalid"],
        replyTo: ["support@reply.junkyardindex.com"],
        subject: "Daily saved search update: 2 new vehicles",
        text: "Two new vehicles found.",
        html: "<p>Two new vehicles found.</p>",
        unsubscribeUrl: "https://junkyardindex.com/api/unsubscribe?id=s1&token=tok",
        idempotencyKey: "group-2026-12-18",
      },
      transport,
    ),
  );

  expect(calls).toHaveLength(1);
  const [call] = calls;
  expect(call?.url).toBe("https://nightmail.dev/v1/emails/send");
  expect(call?.init?.method).toBe("POST");
  expect(call?.init?.headers).toEqual({
    authorization: "Bearer nm_test_secret",
    "content-type": "application/json",
    "idempotency-key": "group-2026-12-18",
  });

  const body: unknown = JSON.parse(String(call?.init?.body));
  expect(body).toEqual({
    from: "Junkyard Index <alerts@junkyardindex.com>",
    to: ["driver@example.invalid"],
    replyTo: ["support@reply.junkyardindex.com"],
    kind: "transactional",
    subject: "Daily saved search update: 2 new vehicles",
    text: "Two new vehicles found.",
    html: "<p>Two new vehicles found.</p>",
    unsubscribe: { url: "https://junkyardindex.com/api/unsubscribe?id=s1&token=tok" },
  });
});

test("sendNightmailEmail surfaces Nightmail error code and requestId on non-2xx responses", async () => {
  const transport: typeof fetch = Object.assign(
    async () =>
      new Response(
        JSON.stringify({
          error: {
            code: "RECIPIENT_INELIGIBLE",
            message: "Recipient is suppressed.",
            requestId: "req_abc123",
          },
        }),
        { status: 422, headers: { "content-type": "application/json" } },
      ),
    { preconnect: fetch.preconnect },
  );

  const outcome = await Effect.runPromise(
    sendNightmailEmail(
      {
        apiKey: Redacted.make("nm_test_secret"),
        from: "Junkyard Index <alerts@junkyardindex.com>",
        to: ["bounced@example.invalid"],
        subject: "Test",
        text: "Test",
        html: "<p>Test</p>",
      },
      transport,
    ).pipe(Effect.flip),
  );

  expect(outcome._tag).toBe("NightmailError");
  expect(outcome.message).toBe(
    "Nightmail returned HTTP 422(RECIPIENT_INELIGIBLE): Recipient is suppressed. [requestId=req_abc123]",
  );
});
