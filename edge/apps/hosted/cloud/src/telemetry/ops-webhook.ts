import { createHmac } from "node:crypto";
import type { ContactField } from "@junkyard-index/crawlers/engine/public";
import { Config, Effect, Option, Redacted, Schema } from "effect";

export type OpsWebhookInput =
  | {
      readonly event: "worker.error";
      readonly key: string;
      readonly data: {
        readonly operation: string;
        readonly kind: string;
        readonly release: string;
      };
    }
  | {
      readonly event: "ingestion.source_exhausted";
      readonly key: string;
      readonly data: {
        readonly source: string;
        readonly day: string;
        readonly status: "held" | "rejected";
        readonly failedAttempts: number;
        readonly error: string;
      };
    }
  | {
      readonly event: "ingestion.yard_drop_preserved";
      readonly key: string;
      readonly data: {
        readonly source: string;
        readonly yard: string;
        readonly day: string;
        readonly priorAccepted: number;
        readonly observedCount: number;
        readonly dropPercent: number;
        readonly heldDays: number;
        readonly confirmationDaysRequired: number;
        readonly remainingDaysToConfirm: number;
        readonly reason: string;
      };
    }
  | {
      readonly event: "ingestion.yards_unread";
      readonly key: string;
      readonly data: {
        readonly source: string;
        readonly day: string;
        /** The whole message in one or two sentences. */
        readonly summary: string;
        readonly total: number;
        readonly unread: ReadonlyArray<{
          readonly yard: string;
          readonly cause: string;
          readonly lastRead: string;
          readonly missed: number;
        }>;
        readonly back: readonly string[];
      };
    }
  | {
      readonly event: "ingestion.yard_contact_changed";
      readonly key: string;
      readonly data: {
        readonly source: string;
        readonly day: string;
        /** The whole message, with our values and theirs. */
        readonly summary: string;
        readonly yards: ReadonlyArray<{
          readonly yard: string;
          readonly name: string;
          readonly changes: ReadonlyArray<{
            readonly field: ContactField;
            readonly ours: string;
            readonly theirs: string;
          }>;
        }>;
      };
    }
  | {
      readonly event: "ingestion.cron_failed";
      readonly key: string;
      readonly data: {
        readonly day: string;
        readonly error: string;
      };
    }
  | {
      readonly event: "ingestion.systemic_outage";
      readonly key: string;
      readonly data: {
        readonly day: string;
        readonly errorHash: string;
        readonly normalizedError: string;
        readonly count: number;
        readonly windowMinutes: number;
        readonly sampleSources: readonly string[];
      };
    }
  | {
      readonly event: "ingestion.save_misplaced";
      readonly key: string;
      readonly data: {
        readonly day: string;
        readonly source: string;
        readonly problem: string;
      };
    }
  | {
      readonly event: "alerts.delivery_failed";
      readonly key: string;
      readonly data: {
        readonly channel: "email" | "discord";
        readonly failedCount: number;
        readonly at: string;
      };
    }
  | {
      readonly event: "form.yard_request";
      readonly key: string;
      readonly data: {
        readonly requestId: string;
        readonly yardName: string;
        readonly website: string | null;
      };
    }
  | {
      readonly event: "form.contact";
      readonly key: string;
      readonly data: {
        readonly name: string;
      };
    }
  | {
      readonly event: "form.pro_waitlist";
      readonly key: string;
      readonly data: {
        readonly requestId: string;
        readonly role: string;
        readonly targetPrice: string;
        readonly topFeature: string;
      };
    }
  | {
      readonly event: "form.part_pull_request";
      readonly key: string;
      readonly data: {
        readonly requestId: string;
        readonly vehicleSummary: string;
        readonly destinationZip: string;
        readonly budgetRange: string;
      };
    }
  | {
      readonly event: "form.puller_signup";
      readonly key: string;
      readonly data: {
        readonly requestId: string;
        readonly metroArea: string;
        readonly homeZip: string;
        readonly canShip: boolean;
      };
    }
  | {
      readonly event: "bounty.event";
      readonly key: string;
      readonly data: {
        readonly action: string;
        readonly bountyId: string;
        readonly status: string;
      };
    }
  | {
      readonly event: "bounty.connect_unready";
      readonly key: string;
      readonly data: {
        readonly source: "onboarding" | "readiness_check";
        readonly reasons: readonly string[];
      };
    }
  | {
      readonly event: "billing.stripe_alert";
      readonly key: string;
      readonly data: {
        readonly summary: string;
        readonly eventId: string;
        readonly eventType: string;
        readonly objectId: string;
        readonly customerId: string | null;
        readonly chargeId: string | null;
        readonly paymentIntentId: string | null;
        readonly amountCents: number | null;
        readonly currency: string | null;
        readonly status: string | null;
        readonly reason: string | null;
      };
    }
  | {
      readonly event: "mail.inbound";
      readonly key: string;
      readonly data: {
        readonly messageId: string;
        readonly threadId: string;
        readonly to: string;
        readonly subject: string;
      };
    };

const WebhookUrl = Schema.String.check(Schema.isPattern(/^https:\/\/[^\s/$.?#].[^\s]*$/u));

export const OPS_WEBHOOK_SIGNATURE_HEADER = "x-jyi-signature";

export function signOpsWebhookBody(body: string, secret: string): string {
  return "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
}

const opsWebhookConfig = Effect.gen(function* () {
  const rawUrl = yield* Config.option(Config.Redacted("JUNKYARD_OPS_WEBHOOK_URL"));
  const rawSecret = yield* Config.option(Config.Redacted("JUNKYARD_OPS_WEBHOOK_SECRET"));

  if (Option.isNone(rawUrl) || Option.isNone(rawSecret)) return Option.none();

  const url = Redacted.value(rawUrl.value).trim();
  const secret = Redacted.value(rawSecret.value).trim();

  if (!url || !secret) return Option.none();

  const validated = Schema.decodeUnknownOption(WebhookUrl)(url);

  if (Option.isNone(validated)) return Option.none();

  return Option.some({ url: validated.value, secret });
});

export const sendOpsWebhook = (
  input: OpsWebhookInput,
  transport: typeof fetch = fetch,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const config = yield* opsWebhookConfig;

    if (Option.isNone(config)) return false;

    const payload = JSON.stringify({
      id: crypto.randomUUID(),
      event: input.event,
      key: input.key,
      timestamp: new Date().toISOString(),
      data: input.data,
    });

    const signature = signOpsWebhookBody(payload, config.value.secret);

    const ok = yield* Effect.tryPromise({
      try: async () => {
        const response = await transport(config.value.url, {
          method: "POST",
          redirect: "manual",
          signal: AbortSignal.timeout(2500),
          headers: {
            "content-type": "application/json",
            [OPS_WEBHOOK_SIGNATURE_HEADER]: signature,
          },
          body: payload,
        });

        await response.arrayBuffer();

        return response.ok;
      },
      catch: (cause) => cause,
    });

    if (!ok) {
      yield* Effect.logWarning("Ops webhook returned non-2xx status", {
        event: input.event,
        key: input.key,
      });
    }

    return ok;
  }).pipe(
    Effect.catchCause(() =>
      Effect.logWarning("Ops webhook delivery failed", { event: input.event, key: input.key }).pipe(
        Effect.as(false),
      ),
    ),
  );

export const emitOpsWebhook = (input: OpsWebhookInput, transport: typeof fetch = fetch) =>
  sendOpsWebhook(input, transport).pipe(Effect.asVoid);
