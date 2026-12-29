import { expect, test } from "bun:test";
import { assertProductionBountyConnectWebhookSecret } from "./bounty-connect-deploy-guard.ts";

test("allows production deploy when Stripe Connect is unset or disabled", () => {
  expect(() => assertProductionBountyConnectWebhookSecret({})).not.toThrow();

  expect(() =>
    assertProductionBountyConnectWebhookSecret({
      JUNKYARD_BOUNTY_STRIPE_CONNECT: JSON.stringify({
        secretKey: "sk_live_example",
        webhookSecret: "whsec_platform",
        enabled: false,
      }),
    }),
  ).not.toThrow();
});

test("rejects production deploy when Stripe Connect is enabled without a valid JUNKYARD_BOUNTY_CONNECT_WEBHOOK_SECRET", () => {
  const enabledConnect = JSON.stringify({
    secretKey: "sk_live_secret_must_not_appear",
    webhookSecret: "whsec_platform_must_not_appear",
    enabled: true,
  });

  expect(() =>
    assertProductionBountyConnectWebhookSecret({
      JUNKYARD_BOUNTY_STRIPE_CONNECT: enabledConnect,
    }),
  ).toThrow("JUNKYARD_BOUNTY_CONNECT_WEBHOOK_SECRET");

  try {
    assertProductionBountyConnectWebhookSecret({
      JUNKYARD_BOUNTY_STRIPE_CONNECT: enabledConnect,
      JUNKYARD_BOUNTY_CONNECT_WEBHOOK_SECRET: "bad_secret_value_12345",
    });
    throw new Error("Expected invalid webhook secret to throw");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    expect(message).toContain("JUNKYARD_BOUNTY_CONNECT_WEBHOOK_SECRET");
    expect(message).not.toContain("bad_secret_value_12345");
    expect(message).not.toContain("sk_live_secret_must_not_appear");
    expect(message).not.toContain("whsec_platform_must_not_appear");
  }

  expect(() =>
    assertProductionBountyConnectWebhookSecret({
      JUNKYARD_BOUNTY_STRIPE_CONNECT: enabledConnect,
      JUNKYARD_BOUNTY_CONNECT_WEBHOOK_SECRET: "whsec_connect_live_valid_secret",
    }),
  ).not.toThrow();
});
