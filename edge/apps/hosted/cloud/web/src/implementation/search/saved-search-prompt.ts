import type { BuyerPage } from "./guest-page.ts";

type SavedSearchPromptTier = "free" | "lite" | "full";

export interface FirstSavePrompt {
  readonly tier: SavedSearchPromptTier;
  readonly heading: string;
  readonly description: string;
  readonly ctaLabel: string;
}

export interface SavedSearchReceipt {
  readonly id: string;
  readonly name: string;
  readonly tier: SavedSearchPromptTier;
  readonly emailAlertsEnabled: boolean;
  readonly discordAlertsEnabled: boolean;
}

export type PostSaveNotice =
  | {
      readonly kind: "free_upgrade_alerts";
      readonly heading: string;
      readonly description: string;
      readonly manageHref: string;
      readonly alertsReturnTo: string;
      readonly upgradeLabel: string;
    }
  | {
      readonly kind: "saved_confirmed";
      readonly heading: string;
      readonly description: string;
      readonly editHref: string;
      readonly editLabel: string;
    };

export function resolveFirstSavePrompt(input: {
  readonly viewer: BuyerPage["viewer"] | undefined;
  readonly savedCount: number | null;
  readonly query: string;
  readonly activeFilterCount: number;
  readonly dismissed: boolean;
  readonly hasSubscriptionNotice: boolean;
  readonly hasSavedReceipt: boolean;
  readonly saveDialogOpen: boolean;
  readonly isThinOrZeroResults: boolean;
}): FirstSavePrompt | null {
  if (
    input.savedCount !== 0 ||
    input.dismissed ||
    input.hasSubscriptionNotice ||
    input.hasSavedReceipt ||
    input.saveDialogOpen ||
    input.isThinOrZeroResults
  ) {
    return null;
  }

  if (!input.query.trim() && input.activeFilterCount === 0) return null;

  switch (input.viewer) {
    case "free":
      return {
        tier: "free",
        heading: "Save this search for free",
        description:
          "Your Free account includes 1 saved search to jump back to these filters in one click. Full adds unlimited searches and daily arrival alerts.",
        ctaLabel: "Save this search",
      };
    case "full":
      return {
        tier: "full",
        heading: "Save this search for daily arrival alerts",
        description:
          "Your Full plan includes unlimited saved searches and email or Discord alerts when new matches arrive.",
        ctaLabel: "Save this search",
      };
    case "lite":
      return {
        tier: "lite",
        heading: "Save this search to keep your filters",
        description:
          "Your Lite plan includes unlimited saved searches so you can jump back to these filters in one click.",
        ctaLabel: "Save this search",
      };
    default:
      return null;
  }
}

export function buildPostSaveNotice(receipt: SavedSearchReceipt): PostSaveNotice {
  const heading = `Saved "${receipt.name}"`;

  if (receipt.tier === "free") {
    return {
      kind: "free_upgrade_alerts",
      heading,
      description:
        "Free accounts save 1 search without alerts. Start a 7-day free trial on Full (for first-time subscribers) for daily email or Discord arrival alerts.",
      manageHref: "/settings/searches",
      alertsReturnTo: `/saved-searches/${receipt.id}/edit?focus=alerts`,
      upgradeLabel: "Turn on arrival alerts",
    };
  }

  if (receipt.tier === "full") {
    const alertsOn = receipt.emailAlertsEnabled || receipt.discordAlertsEnabled;

    const description =
      receipt.emailAlertsEnabled && receipt.discordAlertsEnabled
        ? "Daily email and Discord arrival alerts are active for this search."
        : receipt.emailAlertsEnabled
          ? "Daily email arrival alerts are active for this search."
          : receipt.discordAlertsEnabled
            ? "Daily Discord arrival alerts are active for this search."
            : "Arrival alerts are off for this search. Edit it anytime to turn on email or Discord alerts.";

    return {
      kind: "saved_confirmed",
      heading,
      description,
      editHref: `/saved-searches/${receipt.id}/edit?focus=alerts`,
      editLabel: alertsOn ? "Manage alerts" : "Turn on alerts",
    };
  }

  return {
    kind: "saved_confirmed",
    heading,
    description:
      "Revisit these filters anytime from Saved searches. Upgrade to Full for daily arrival alerts.",
    editHref: "/settings/searches",
    editLabel: "Manage saved searches",
  };
}
