import { FullTrial } from "@junkyard-index/marketing/pricing-plans";
import type { BuyerPage } from "./guest-page.ts";
import type { SaveOutcome } from "./save-search.ts";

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
  readonly resultCount?: number | null | undefined;
}): FirstSavePrompt | null {
  const suppressForThinOrZero =
    input.isThinOrZeroResults &&
    !(
      input.viewer === "full" &&
      input.resultCount !== undefined &&
      input.resultCount !== null &&
      input.resultCount > 0
    );

  if (
    input.savedCount !== 0 ||
    input.dismissed ||
    input.hasSubscriptionNotice ||
    input.hasSavedReceipt ||
    input.saveDialogOpen ||
    suppressForThinOrZero
  ) {
    return null;
  }

  if (!input.query.trim() && input.activeFilterCount === 0) return null;

  switch (input.viewer) {
    case "free":
      return {
        tier: "free",
        heading: "Save this search for free",
        description: `Your Free account includes 1 saved search to jump back to these filters in one click. ${FullTrial.planName} adds unlimited searches and daily arrival alerts.`,
        ctaLabel: "Save this search",
      };
    case "full":
      return {
        tier: "full",
        heading: "Save this search for daily arrival alerts",
        description: `You have ${FullTrial.planLabel}: unlimited saved searches and email or Discord alerts when new matches arrive.`,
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
        "Free accounts save 1 search without alerts. Start a 7\u2011day free trial (for first\u2011time subscribers) for daily email or Discord arrival alerts.",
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
    description: `Revisit these filters anytime from Saved searches. Get ${FullTrial.planLabel} for daily arrival alerts.`,
    editHref: "/settings/searches",
    editLabel: "Manage saved searches",
  };
}

export interface SaveOutcomeNotice {
  readonly heading: string;
  readonly description: string;
  /** Without a link, trying again is what helps. */
  readonly link: {
    readonly href: string;
    readonly label: string;
    readonly primary?: boolean | undefined;
  } | null;
  readonly upgrade?: {
    readonly label: string;
    readonly returnTo: string;
  } | null;
}

export function shouldSuppressThinAlert(input: {
  readonly showQuickSaveCard: boolean;
  readonly subscriptionNotice: boolean;
  readonly hasPostSaveNotice: boolean;
  readonly hasGuestSaveNotice: boolean;
  readonly hasFirstSavePrompt: boolean;
  readonly hasLockedFilters: boolean;
}): boolean {
  return (
    input.showQuickSaveCard ||
    input.subscriptionNotice ||
    input.hasPostSaveNotice ||
    input.hasGuestSaveNotice ||
    input.hasFirstSavePrompt ||
    input.hasLockedFilters
  );
}

/** What to tell someone whose search saved itself after they signed in. */
export function buildSaveOutcomeNotice(outcome: SaveOutcome): SaveOutcomeNotice {
  switch (outcome.outcome) {
    case "saved": {
      const edit = `/saved-searches/${outcome.id}/edit`;
      const where = "Find it under Saved above, where you can also rename it.";

      if (outcome.tier === "full") {
        return {
          heading: `Saved "${outcome.name}"`,
          description: `${where} Alerts are off until you turn them on.`,
          link: { href: `${edit}?focus=alerts`, label: "Turn on alerts", primary: true },
        };
      }

      if (outcome.tier === "free") {
        return {
          heading: `Saved "${outcome.name}"`,
          description: `${where} Start a ${FullTrial.SEVEN_DAY} free trial (for ${FullTrial.FIRST_TIME} subscribers) for daily email or Discord arrival alerts.`,
          link: { href: edit, label: "Rename" },
          upgrade: {
            label: "Turn on arrival alerts",
            returnTo: `${edit}?focus=alerts`,
          },
        };
      }

      return {
        heading: `Saved "${outcome.name}"`,
        description: `${where} Email and Discord alerts come with ${FullTrial.planLabel}.`,
        link: { href: edit, label: "Rename" },
      };
    }

    case "already_saved":
      return {
        heading: `You already saved this search as "${outcome.name}"`,
        description: "Nothing was added. Find it under Saved above.",
        link: { href: `/saved-searches/${outcome.id}/edit`, label: "Edit" },
      };
    case "limit":
      return {
        heading: "This search was not saved",
        description: "Free accounts include 1 saved search, and yours is in use. It is unchanged.",
        link: { href: "/settings/searches", label: "Manage saved searches" },
      };
    case "failed":
      return outcome.status === 0
        ? {
            heading: "We could not confirm that this search was saved",
            description: "No answer came back. Trying again will not save it twice.",
            link: null,
          }
        : {
            heading: "This search was not saved",
            description: outcome.status === 401 ? "You are not signed in." : outcome.message,
            link: null,
          };
  }
}
