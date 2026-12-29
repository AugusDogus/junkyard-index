import { Option, Schema } from "effect";

const ConnectEnabled = Schema.Struct({
  enabled: Schema.Boolean,
});

const ValidWebhookSecret = Schema.String.check(Schema.isPattern(/^whsec_.+$/u));

/**
 * Ensures production deploys cannot enable Stripe Connect without a valid Connect webhook
 * signing secret in `JUNKYARD_BOUNTY_CONNECT_WEBHOOK_SECRET`. Never echoes secret values.
 */
export function assertProductionBountyConnectWebhookSecret(
  env: Readonly<Record<string, string | undefined>>,
): void {
  const rawConnect = env.JUNKYARD_BOUNTY_STRIPE_CONNECT?.trim();

  if (!rawConnect) return;

  const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(ConnectEnabled))(rawConnect);

  if (Option.isNone(decoded)) {
    throw new Error(
      "Refusing production deploy: JUNKYARD_BOUNTY_STRIPE_CONNECT must be valid JSON with a boolean `enabled` field.",
    );
  }

  if (!decoded.value.enabled) return;

  const rawWebhookSecret = env.JUNKYARD_BOUNTY_CONNECT_WEBHOOK_SECRET?.trim() ?? "";

  if (!Schema.is(ValidWebhookSecret)(rawWebhookSecret)) {
    throw new Error(
      "Refusing production deploy: JUNKYARD_BOUNTY_CONNECT_WEBHOOK_SECRET must be set to a valid `whsec_...` Stripe Connect webhook signing secret whenever JUNKYARD_BOUNTY_STRIPE_CONNECT has `enabled: true`.",
    );
  }
}
