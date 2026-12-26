import { IntentDrafts } from "@junkyard-index/marketing/intent-drafts";
import { recordBuyerEvent } from "@junkyard-index/marketing/record-buyer-event";
import { Checkbox } from "@junkyard-index/marketing/ui/checkbox";
import {
  ALERT_TARGET_REQUIRED_MESSAGE,
  hasSavedSearchAlertTarget,
  resolveSavedSearchCriteria,
  savedSearchCriteria,
  savedSearchCriteriaKey,
} from "@junkyard-index/search/saved-search";
import type { SearchUrl } from "@junkyard-index/search/url";
import { alertVinGroups } from "@junkyard-index/search/vin-pattern";
import { LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Candidate, SavedSearchClient, SavedSearchFailure } from "../saved-searches/client.ts";
import { suggestSavedSearchName } from "../saved-searches/editor.tsx";
import type { BuyerPage } from "./guest-page.ts";

const MAX_QUICK_SAVE_NAME_LENGTH = 80;

export function shouldShowQuickSaveAlertCard(input: {
  readonly viewer: BuyerPage["viewer"] | undefined;
  readonly savedTier: Candidate["tier"] | null;
  readonly savedCount: number | null;
  readonly hasAlertTarget: boolean;
  readonly missingLocation: boolean;
  readonly resultCount: number | null;
  readonly dismissed: boolean;
  readonly hasSubscriptionNotice: boolean;
  readonly hasSavedReceipt: boolean;
  readonly saveDialogOpen: boolean;
  readonly alreadySaved: boolean;
}): boolean {
  if (
    input.viewer !== "full" ||
    input.savedTier !== "full" ||
    !input.hasAlertTarget ||
    input.missingLocation ||
    input.resultCount === null ||
    input.resultCount <= 0 ||
    input.dismissed ||
    input.saveDialogOpen ||
    input.hasSavedReceipt ||
    input.alreadySaved
  ) {
    return false;
  }

  return input.hasSubscriptionNotice || input.savedCount === 0;
}

export function quickSaveName(search: SearchUrl): string {
  const suggested = suggestSavedSearchName(search);

  if (suggested) return suggested;

  const fallback = [
    ...(search.facets?.trims ?? []).slice(0, 1),
    ...(search.facets?.engines ?? []).slice(0, 1),
    ...(search.facets?.transmissions ?? []).slice(0, 1),
    ...(search.facets?.drivetrains ?? []).slice(0, 1),
    ...(search.facets?.sources ?? []).slice(0, 1),
  ]
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();

  if (!fallback) return "Saved vehicle search";

  return fallback.length <= MAX_QUICK_SAVE_NAME_LENGTH
    ? fallback
    : fallback.slice(0, MAX_QUICK_SAVE_NAME_LENGTH).trim();
}

export function quickSaveAlertCopy(input: {
  readonly name: string;
  readonly email: boolean;
  readonly discord: boolean;
}) {
  const alertsOn = input.email || input.discord;

  if (!alertsOn) {
    return {
      heading: `Save "${input.name}"?`,
      description:
        "Alerts are off. Tick a channel below for daily arrival alerts, or save this search without alerts.",
      submitLabel: "Save this search",
    };
  }

  const description =
    input.email && input.discord
      ? "We check tracked yards every day and send daily email and Discord alerts when a matching vehicle arrives."
      : input.email
        ? "We check tracked yards every day and send one daily email when a matching vehicle arrives."
        : "We check tracked yards every day and send daily Discord alerts when a matching vehicle arrives.";

  return {
    heading: `Save "${input.name}" and get daily arrival alerts?`,
    description,
    submitLabel: "Save this and alert me",
  };
}

export interface QuickSaveFailure {
  readonly savedStatus: "not_saved" | "unconfirmed";
  readonly message: string;
}

export function formatQuickSaveFailure(failure: SavedSearchFailure | null): QuickSaveFailure {
  if (!failure || failure.kind !== "refused") {
    return {
      savedStatus: "unconfirmed",
      message:
        "We could not confirm whether this search was saved. Check Saved searches before trying again.",
    };
  }

  if (failure.status === 401) {
    return {
      savedStatus: "not_saved",
      message: "This search was not saved because your session expired. Sign in and try again.",
    };
  }

  const detail = failure.message.trim();

  if (!detail) {
    return {
      savedStatus: "not_saved",
      message: "This search was not saved. Please try again.",
    };
  }

  return {
    savedStatus: "not_saved",
    message: /not saved/iu.test(detail) ? detail : `This search was not saved. ${detail}`,
  };
}

export type QuickSaveResult = {
  readonly id: string;
  readonly name: string;
  readonly emailAlertsEnabled: boolean;
  readonly discordAlertsEnabled: boolean;
};

type SaveState =
  | { readonly kind: "idle" }
  | { readonly kind: "saving" }
  | {
      readonly kind: "failed";
      readonly savedStatus: "not_saved" | "unconfirmed";
      readonly message: string;
    };

export type QuickSaveCardSource = "checkout_return" | "first_save";

export function claimQuickSaveCardShown(
  seenCriteriaKeys: Set<string>,
  criteriaKey: string,
  input: {
    readonly hasSavedResult: boolean;
    readonly documentVisible: boolean;
    readonly intersecting: boolean;
  },
): boolean {
  if (input.hasSavedResult || !input.documentVisible || !input.intersecting) return false;

  if (seenCriteriaKeys.has(criteriaKey)) return false;

  seenCriteriaKeys.add(criteriaKey);

  return true;
}

export function QuickSaveAlertCard({
  search,
  source = "first_save",
  seenShownKeys,
  model,
  client,
  savedResult,
  onSaved,
  onEditFirst,
  onDismiss,
}: {
  readonly search: SearchUrl;
  readonly source?: QuickSaveCardSource;
  readonly seenShownKeys?: Set<string>;
  readonly model: Candidate;
  readonly client: SavedSearchClient;
  readonly savedResult: QuickSaveResult | null;
  readonly onSaved: (result: QuickSaveResult) => void;
  readonly onEditFirst: () => void;
  readonly onDismiss: () => void;
}) {
  const criteria = savedSearchCriteria(search);
  const criteriaKey = savedSearchCriteriaKey(criteria.query, criteria.filters);
  const hasQuery = criteria.query.trim().length > 0;
  const hasFilters = Object.keys(criteria.filters).length > 0;
  const name = quickSaveName(search);
  const [email, setEmail] = useState(true);
  const [discord, setDiscord] = useState(() => model.discordReady);
  const [state, setState] = useState<SaveState>({ kind: "idle" });
  const cardRef = useRef<HTMLElement>(null);
  const localSeenShownKeysRef = useRef<Set<string>>(new Set());
  const activeSeenShownKeys = seenShownKeys ?? localSeenShownKeysRef.current;
  const submittingRef = useRef(false);
  const discordTouchedRef = useRef(false);

  useEffect(() => {
    setState({ kind: "idle" });
    submittingRef.current = false;
  }, [criteriaKey]);

  useEffect(() => {
    if (!model.discordReady) {
      setDiscord(false);
    } else if (!discordTouchedRef.current) {
      setDiscord(true);
    }
  }, [model.discordReady]);

  useEffect(() => {
    if (savedResult !== null || activeSeenShownKeys.has(criteriaKey)) return;

    let intersecting = typeof IntersectionObserver === "undefined";

    function emitIfVisible() {
      if (
        !claimQuickSaveCardShown(activeSeenShownKeys, criteriaKey, {
          hasSavedResult: false,
          documentVisible: document.visibilityState !== "hidden",
          intersecting,
        })
      ) {
        return false;
      }

      recordBuyerEvent({
        event: "quick_save_card_shown",
        properties: {
          source,
          has_query: hasQuery,
          has_filters: hasFilters,
          discord_ready: model.discordReady,
        },
      });

      return true;
    }

    const onVisibilityChange = () => {
      if (emitIfVisible()) cleanup();
    };

    let observer: IntersectionObserver | null = null;

    function cleanup() {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      observer?.disconnect();
      observer = null;
    }

    document.addEventListener("visibilitychange", onVisibilityChange);

    if (typeof IntersectionObserver !== "undefined" && cardRef.current) {
      observer = new IntersectionObserver((entries) => {
        intersecting = entries.some((entry) => entry.isIntersecting);

        if (intersecting && emitIfVisible()) cleanup();
      });
      observer.observe(cardRef.current);
    } else if (emitIfVisible()) {
      cleanup();
    }

    return cleanup;
  }, [
    activeSeenShownKeys,
    criteriaKey,
    hasFilters,
    hasQuery,
    model.discordReady,
    savedResult,
    source,
  ]);

  if (savedResult) {
    const alertsOn = savedResult.emailAlertsEnabled || savedResult.discordAlertsEnabled;

    const description =
      savedResult.emailAlertsEnabled && savedResult.discordAlertsEnabled
        ? "Daily email and Discord arrival alerts are on for this search."
        : savedResult.emailAlertsEnabled
          ? "Daily email arrival alerts are on for this search."
          : savedResult.discordAlertsEnabled
            ? "Daily Discord arrival alerts are on for this search."
            : "Arrival alerts are off for this search. Edit it anytime to turn on daily alerts.";

    return (
      <aside
        role="status"
        aria-label="Saved search confirmation"
        className="guest-quick-save bg-card text-card-foreground mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3.5 text-sm shadow-xs"
      >
        <div className="flex flex-col gap-0.5">
          <p className="font-semibold text-foreground">{`Saved "${savedResult.name}"`}</p>
          <p className="text-muted-foreground text-xs leading-relaxed">{description}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={onDismiss} className="guest-btn-ghost">
            Dismiss
          </button>
          <a
            href={`/saved-searches/${savedResult.id}/edit?focus=alerts`}
            className="guest-btn-primary"
          >
            {alertsOn ? "Manage alerts" : "Turn on alerts"}
          </a>
        </div>
      </aside>
    );
  }

  const saving = state.kind === "saving";
  const effectiveDiscord = model.discordReady && discord;
  const copy = quickSaveAlertCopy({ name, email, discord: effectiveDiscord });

  async function save() {
    if (submittingRef.current || saving || client.busy) return;

    const resolved = resolveSavedSearchCriteria(search);

    if (!resolved.ok) {
      setState({
        kind: "failed",
        savedStatus: "not_saved",
        message: `This search was not saved. ${resolved.message}`,
      });

      return;
    }

    if (resolved.filters.vinPattern && !alertVinGroups(resolved.filters.vinPattern)) {
      setState({
        kind: "failed",
        savedStatus: "not_saved",
        message:
          "This search was not saved. Enter a complete 17-position VIN pattern or use keywords.",
      });

      return;
    }

    if (
      (email || effectiveDiscord) &&
      !hasSavedSearchAlertTarget(resolved.query, resolved.filters)
    ) {
      setState({
        kind: "failed",
        savedStatus: "not_saved",
        message: `This search was not saved. ${ALERT_TARGET_REQUIRED_MESSAGE}`,
      });

      return;
    }

    submittingRef.current = true;
    setState({ kind: "saving" });

    try {
      const savedId = await client.change({
        action: "create",
        name,
        query: resolved.query,
        filters: resolved.filters,
        emailAlertsEnabled: email,
        discordAlertsEnabled: effectiveDiscord,
      });

      if (savedId) {
        IntentDrafts.clearSavedSearch();
        IntentDrafts.clearPendingReturn();
        recordBuyerEvent({
          event: "saved_search_created",
          properties: {
            tier: "full",
            has_query: resolved.query.trim().length > 0,
            has_filters: Object.keys(resolved.filters).length > 0,
            email_alerts_enabled: email,
            discord_alerts_enabled: effectiveDiscord,
          },
        });
        setState({ kind: "idle" });
        onSaved({
          id: savedId,
          name,
          emailAlertsEnabled: email,
          discordAlertsEnabled: effectiveDiscord,
        });

        return;
      }

      const failure = client.lastFailure();
      recordBuyerEvent({
        event: "saved_search_failed",
        properties: {
          tier: "full",
          status: failure?.status ?? 0,
        },
      });
      setState({
        kind: "failed",
        ...formatQuickSaveFailure(failure),
      });
    } finally {
      submittingRef.current = false;
    }
  }

  return (
    <aside
      ref={cardRef}
      aria-label="Save this search for daily arrival alerts"
      className="guest-quick-save bg-card text-card-foreground mb-4 flex flex-col gap-3 rounded-xl border px-4 py-3.5 text-sm shadow-xs"
    >
      <div className="flex flex-col gap-1">
        <p className="font-semibold text-foreground">{copy.heading}</p>
        <p className="text-muted-foreground text-xs leading-relaxed">{copy.description}</p>
      </div>
      {state.kind === "failed" && (
        <p
          role="alert"
          className="border-destructive/30 bg-destructive/10 text-destructive rounded-lg border px-3 py-2 text-xs font-medium"
        >
          {state.message}
          {state.savedStatus === "unconfirmed" && (
            <>
              {" "}
              <a href="/settings/searches" className="underline underline-offset-4">
                Open Saved searches
              </a>
            </>
          )}
        </p>
      )}
      <div className="flex flex-col gap-3 border-t pt-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
          <label
            htmlFor="quick-save-email-alerts"
            className="inline-flex cursor-pointer items-center gap-2 font-medium text-foreground select-none"
          >
            <Checkbox
              id="quick-save-email-alerts"
              checked={email}
              disabled={saving}
              onCheckedChange={(checked) => setEmail(checked === true)}
            />
            <span>Daily email alerts</span>
          </label>
          <label
            htmlFor="quick-save-discord-alerts"
            className={
              "inline-flex items-center gap-2 select-none " +
              (model.discordReady
                ? "cursor-pointer font-medium text-foreground"
                : "text-muted-foreground")
            }
          >
            <Checkbox
              id="quick-save-discord-alerts"
              checked={effectiveDiscord}
              disabled={saving || !model.discordReady}
              onCheckedChange={(checked) => {
                discordTouchedRef.current = true;
                setDiscord(checked === true);
              }}
            />
            <span>
              Discord alerts
              {!model.discordReady && (
                <>
                  {" "}
                  (
                  <a
                    href="/settings/notifications"
                    className="underline underline-offset-4 hover:text-foreground"
                  >
                    connect Discord
                  </a>
                  )
                </>
              )}
            </span>
          </label>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:ml-auto sm:flex sm:flex-wrap sm:items-center">
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              recordBuyerEvent({
                event: "quick_save_card_dismissed",
                properties: {
                  source,
                  had_failure: state.kind === "failed",
                },
              });
              onDismiss();
            }}
            className="guest-btn-ghost order-2 sm:order-1"
          >
            Dismiss
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              recordBuyerEvent({
                event: "quick_save_card_edit_clicked",
                properties: {
                  source,
                },
              });
              onEditFirst();
            }}
            className="order-3 sm:order-2"
          >
            Edit first
          </button>
          <button
            type="button"
            disabled={saving || client.busy}
            aria-busy={saving}
            onClick={() => void save()}
            className="guest-btn-primary order-1 col-span-2 w-full sm:order-3 sm:w-auto"
          >
            {saving && <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />}
            <span>{copy.submitLabel}</span>
            {saving && <span className="sr-only">Saving search</span>}
          </button>
        </div>
      </div>
    </aside>
  );
}
