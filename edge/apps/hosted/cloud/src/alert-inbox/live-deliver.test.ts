import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Option, Redacted, Schema } from "effect";
import { liveDeliveryConfig, sendSingleLiveMessage } from "./live-deliver.ts";
import { decodeRenderAlert, renderInbox } from "./render.ts";

const readConfig = (values: Record<string, string>) =>
  Effect.runPromise(
    liveDeliveryConfig.pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(values))),
    ),
  );

test("liveDeliveryConfig requires ALERT_DELIVERY_MODE=live, NIGHTMAIL_API_KEY, and PARALLEL_UNSUBSCRIBE_SECRET", async () => {
  expect(
    Option.isNone(
      await readConfig({
        ALERT_DELIVERY_MODE: "capture",
        NIGHTMAIL_API_KEY: "nm_live",
        PARALLEL_UNSUBSCRIBE_SECRET: "u".repeat(32),
      }),
    ),
  ).toBe(true);

  expect(
    Option.isNone(
      await readConfig({
        ALERT_DELIVERY_MODE: "live",
        PARALLEL_UNSUBSCRIBE_SECRET: "u".repeat(32),
      }),
    ),
  ).toBe(true);

  const live = await readConfig({
    ALERT_DELIVERY_MODE: "live",
    NIGHTMAIL_API_KEY: "nm_live",
    PARALLEL_UNSUBSCRIBE_SECRET: "u".repeat(32),
  });

  expect(Option.isSome(live)).toBe(true);

  if (Option.isSome(live)) {
    expect(live.value.nightmailFromEmail).toBe("alerts@junkyardindex.com");
    expect(live.value.nightmailBaseUrl).toBe("https://nightmail.dev");
  }
});

test("sendSingleLiveMessage delivers email digests via Nightmail with idempotency key and RFC 8058 unsubscribe", async () => {
  const alert = decodeRenderAlert(
    JSON.stringify({
      searchId: "search-1",
      searchName: "Ford F-150",
      searchUrl: "https://junkyardindex.com/search?q=F-150",
      query: "F-150",
      match: {
        count: 1,
        previewVehicles: [
          {
            id: "v1",
            vin: "1FTFW1ET0DFC00001",
            year: 2013,
            make: "Ford",
            model: "F-150",
            color: "Blue",
            stockNumber: "1001",
            source: "pyp",
            locationCode: "Y1",
            locationName: "Yard One",
            locationCity: "Austin",
            state: "Texas",
            stateAbbr: "TX",
            lat: 30.2,
            lng: -97.7,
            distance: null,
            row: "12",
            space: "4",
            section: "",
            imageUrl: null,
            detailsUrl: "https://parts.example.invalid/v1",
            partsUrl: "",
            pricesUrl: "",
            availableDate: "2026-12-18",
          },
        ],
      },
    }),
  );

  const [item] = renderInbox("email", [{ id: "intent-1", payload: alert }], [], "group-abc", {
    origin: "https://junkyardindex.com",
    unsubscribeKey: "u".repeat(32),
    accountId: "user-1",
  });

  if (!item || item.channel !== "email") throw new Error("Expected rendered email message.");

  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];

  const transport: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });

      return new Response(
        JSON.stringify({ id: "email_digest", status: "queued", simulated: false }),
        {
          status: 202,
          headers: { "content-type": "application/json" },
        },
      );
    },
    { preconnect: fetch.preconnect },
  );

  await Effect.runPromise(
    sendSingleLiveMessage(
      { email: "buyer@example.invalid", discord_id: null },
      item,
      {
        nightmailApiKey: Redacted.make("nm_alerts_key"),
        nightmailFromEmail: "alerts@junkyardindex.com",
        nightmailBaseUrl: "https://nightmail.dev",
        unsubscribeSecret: Redacted.make("u".repeat(32)),
        discordBotToken: Redacted.make(""),
      },
      transport,
    ),
  );

  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe("https://nightmail.dev/v1/emails/send");
  expect(calls[0]?.init?.headers).toEqual({
    authorization: "Bearer nm_alerts_key",
    "content-type": "application/json",
    "idempotency-key": "group-abc",
  });

  const Payload = Schema.Struct({
    from: Schema.String,
    to: Schema.Array(Schema.String),
    replyTo: Schema.Array(Schema.String),
    kind: Schema.Literal("transactional"),
    subject: Schema.String,
    unsubscribe: Schema.Struct({ url: Schema.String }),
  });

  const body = Schema.decodeUnknownSync(Schema.fromJsonString(Payload))(
    String(calls[0]?.init?.body),
  );

  expect(body.from).toBe("Junkyard Index <alerts@junkyardindex.com>");
  expect(body.to).toEqual(["buyer@example.invalid"]);
  expect(body.replyTo).toEqual(["support@reply.junkyardindex.com"]);
  expect(body.kind).toBe("transactional");
  expect(body.subject).toBe("Daily saved search update: 1 new vehicle");
  expect(body.unsubscribe.url).toMatch(
    /^https:\/\/junkyardindex\.com\/api\/unsubscribe\?id=search-1&token=[0-9a-f]{64}$/u,
  );
  expect(JSON.parse(String(calls[0]?.init?.body))).not.toHaveProperty("headers");
});
