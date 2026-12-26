import type { IngestionSource } from "@junkyard-index/inventory/source";
import type { HiddenYardRef } from "@junkyard-index/inventory/yard-freshness";
import { combineAlerts, type RenderAlert } from "./render-alert.ts";
import { discordMessage } from "./render-discord.ts";
import { emailMessage, type EmailDeliveryContext } from "./render-email.ts";

export { decodeRenderAlert, type RenderAlert } from "./render-alert.ts";

export type RenderedMessage =
  | { channel: "email"; groupId: string; message: ReturnType<typeof emailMessage> }
  | {
      channel: "discord";
      groupId: string;
      searchId: string;
      message: ReturnType<typeof discordMessage>;
    };

export function renderInbox(
  channel: "email" | "discord",
  intents: readonly { id: string; payload: RenderAlert }[],
  hiddenSources: readonly IngestionSource[],
  groupId: string,
  emailContext?: EmailDeliveryContext,
  hiddenYards: readonly HiddenYardRef[] = [],
): readonly RenderedMessage[] {
  const alerts = combineAlerts(intents);

  if (!alerts.length) return [];

  if (channel === "email")
    return [
      {
        channel,
        groupId,
        message: emailMessage(alerts, hiddenSources, emailContext, hiddenYards),
      },
    ];

  return alerts.map((alert) => ({
    channel,
    groupId,
    searchId: alert.searchId,
    message: discordMessage(alert, hiddenSources, groupId, hiddenYards),
  }));
}
