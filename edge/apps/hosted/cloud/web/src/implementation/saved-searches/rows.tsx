import { IntentDrafts } from "@junkyard-index/marketing/intent-drafts";
import { FullTrial } from "@junkyard-index/marketing/pricing-plans";
import { recordBuyerEvent } from "@junkyard-index/marketing/record-buyer-event";
import { Checkbox } from "@junkyard-index/marketing/ui/checkbox";
import { Link } from "@tanstack/react-router";
import {
  ALERT_TARGET_REQUIRED_MESSAGE,
  hasSavedSearchAlertTarget,
  SavedSearchCommand,
  type SavedSearchRow,
  savedSearchCriteria,
  savedSearchUrl,
} from "@junkyard-index/search/saved-search";
import { alertVinGroups } from "@junkyard-index/search/vin-pattern";
import { SearchUrl } from "@junkyard-index/search/url";
import { Result, Schema } from "effect";
import { LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  formatArrivalWindowLabel,
  formatFacetLabel,
  formatYardTypesLabel,
} from "../search/locked-filters.ts";
import { formatQuickSaveFailure } from "../search/quick-save-alert-card.tsx";
import type { Candidate, SavedSearchClient } from "./client.ts";
import { suggestSavedSearchName } from "./editor.tsx";

const decodeSavedSearchCommand = Schema.decodeUnknownResult(SavedSearchCommand);

export type QuickStartPrepared =
  | {
      readonly ok: true;
      readonly command: Extract<typeof SavedSearchCommand.Type, { readonly action: "create" }>;
    }
  | { readonly ok: false; readonly message: string };

export function prepareQuickStartSavedSearch(input: {
  readonly query: string;
  readonly tier: Candidate["tier"];
  readonly emailAlertsEnabled: boolean;
  readonly discordAlertsEnabled: boolean;
  readonly discordReady: boolean;
}): QuickStartPrepared {
  const trimmed = input.query.trim();

  if (!trimmed) {
    return {
      ok: false,
      message: "Enter a vehicle, make, model, or VIN first so we know what to track.",
    };
  }

  const criteria = savedSearchCriteria({ query: trimmed });

  if (criteria.filters.vinPattern && !alertVinGroups(criteria.filters.vinPattern)) {
    return {
      ok: false,
      message: "Enter a complete 17-position VIN pattern or use keywords.",
    };
  }

  if (new TextEncoder().encode(criteria.query).length > 512) {
    return {
      ok: false,
      message: "Enter a shorter vehicle name, make/model, or VIN (under 512 characters).",
    };
  }

  const name = suggestSavedSearchName({ query: trimmed }) || trimmed.slice(0, 80);
  const full = input.tier === "full";
  const email = full && input.emailAlertsEnabled;
  const discord = full && input.discordReady && input.discordAlertsEnabled;

  const decoded = decodeSavedSearchCommand({
    action: "create",
    name,
    query: criteria.query,
    filters: criteria.filters,
    emailAlertsEnabled: email,
    discordAlertsEnabled: discord,
  });

  if (Result.isFailure(decoded) || decoded.success.action !== "create") {
    return {
      ok: false,
      message:
        "Use plain keywords like year, make, model, or a 17-character VIN (without brackets, wildcards, or unmatched quotes).",
    };
  }

  return { ok: true, command: decoded.success };
}

const paid = (model: Candidate) => model.tier === "full" || model.tier === "lite";
const canOpen = (model: Candidate) => model.tier === "free" || paid(model);

const canCreate = (model: Candidate) =>
  paid(model) || (model.tier === "free" && model.searches.length === 0);

function emptyCardCopy(tier: Candidate["tier"]): string {
  switch (tier) {
    case "full":
      return "Enter the vehicle you are watching below to save a search and turn on daily email or Discord arrival alerts.";
    case "lite":
      return "Enter a vehicle below to save your first search and revisit it anytime.";
    default:
      return "Free accounts include 1 saved search (no alerts). Save a vehicle below to revisit it anytime, or start a 7\u2011day free trial for unlimited saved searches and daily arrival alerts.";
  }
}

type StarterSubmitState =
  | { readonly kind: "idle" }
  | { readonly kind: "saving" }
  | { readonly kind: "verifying" }
  | { readonly kind: "failed"; readonly message: string; readonly expiredSession?: boolean };

function EmptySavedSearchStarter({
  model,
  client,
  checkoutSuccess,
}: {
  readonly model: Candidate;
  readonly client: SavedSearchClient;
  readonly checkoutSuccess: boolean;
}) {
  const [query, setQuery] = useState("");
  const [email, setEmail] = useState(() => model.tier === "full");
  const [discord, setDiscord] = useState(() => model.tier === "full" && model.discordReady);
  const [submitState, setSubmitState] = useState<StarterSubmitState>({ kind: "idle" });
  const inputRef = useRef<HTMLInputElement>(null);
  const submittingRef = useRef(false);
  const emailTouchedRef = useRef(false);
  const discordTouchedRef = useRef(false);

  useEffect(() => {
    const preHydrationValue = inputRef.current?.value;

    if (preHydrationValue) setQuery(preHydrationValue);
  }, []);

  useEffect(() => {
    if (model.tier !== "full") {
      setEmail(false);
      setDiscord(false);

      return;
    }

    if (!emailTouchedRef.current) setEmail(true);

    if (!model.discordReady) {
      setDiscord(false);
    } else if (!discordTouchedRef.current) {
      setDiscord(true);
    }
  }, [model.discordReady, model.tier]);

  useEffect(() => {
    if (submitState.kind !== "verifying" || client.refreshing) return;

    submittingRef.current = false;
    setSubmitState({
      kind: "failed",
      message: "We did not find this search in your saved searches. Try saving again.",
    });
  }, [client.refreshing, submitState.kind]);

  const busy = submitState.kind === "saving" || submitState.kind === "verifying";
  const effectiveDiscord = model.tier === "full" && model.discordReady && discord;

  const submitLabel =
    model.tier === "full" && (email || effectiveDiscord) ? "Save & turn on alerts" : "Save search";

  const heading = checkoutSuccess
    ? model.tier === "full"
      ? "Set up your first arrival alert"
      : "Create your first saved search"
    : "No saved searches yet";

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (submittingRef.current || busy || client.busy) return;

    const rawFormQuery = new FormData(event.currentTarget).get("q");
    const submittedQuery = Schema.is(Schema.String)(rawFormQuery) ? rawFormQuery : query;

    if (submittedQuery !== query) setQuery(submittedQuery);

    const prepared = prepareQuickStartSavedSearch({
      query: submittedQuery,
      tier: model.tier,
      emailAlertsEnabled: email,
      discordAlertsEnabled: effectiveDiscord,
      discordReady: model.discordReady,
    });

    if (!prepared.ok) {
      setSubmitState({ kind: "failed", message: prepared.message });

      return;
    }

    submittingRef.current = true;
    setSubmitState({ kind: "saving" });
    let keepLocked = false;

    try {
      const savedId = await client.change(prepared.command);

      if (savedId) {
        keepLocked = true;
        IntentDrafts.clearSavedSearch();
        IntentDrafts.clearPendingReturn();

        if (model.tier !== "unconfirmed") {
          recordBuyerEvent({
            event: "saved_search_created",
            properties: {
              tier: model.tier,
              has_query: true,
              has_filters: Object.keys(prepared.command.filters).length > 0,
              email_alerts_enabled: prepared.command.emailAlertsEnabled ?? false,
              discord_alerts_enabled: prepared.command.discordAlertsEnabled ?? false,
              source: "settings_starter",
            },
          });
        }

        // Stay in the saving state until client.change()'s refresh replaces this empty starter.
        return;
      }

      const failure = client.lastFailure();
      recordBuyerEvent({
        event: "saved_search_failed",
        properties: {
          tier: model.tier,
          status: failure?.status ?? 0,
        },
      });

      if (!failure || failure.kind !== "refused") {
        keepLocked = true;
        client.refresh();
        setSubmitState({ kind: "verifying" });

        return;
      }

      if (failure.status === 403) client.refresh();

      setSubmitState({
        kind: "failed",
        message: formatQuickSaveFailure(failure).message,
        expiredSession: failure.status === 401,
      });
    } finally {
      if (!keepLocked) submittingRef.current = false;
    }
  }

  return (
    <div className="saved-empty-card">
      <h3>{heading}</h3>
      <p>{emptyCardCopy(model.tier)}</p>
      <form
        className="saved-empty-form"
        action="/search"
        noValidate
        onSubmit={(event) => void handleSubmit(event)}
      >
        <label htmlFor="saved-empty-query">Vehicle, make, model, or VIN</label>
        <div className="saved-empty-input-row">
          <input
            ref={inputRef}
            id="saved-empty-query"
            name="q"
            type="text"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="e.g., 2006 Honda Civic or Ford F-150"
            value={query}
            readOnly={busy}
            aria-invalid={submitState.kind === "failed" || undefined}
            aria-describedby={
              submitState.kind === "failed" ? "saved-empty-error" : "saved-empty-scope"
            }
            onChange={(event) => {
              setQuery(event.target.value);

              if (submitState.kind === "failed") setSubmitState({ kind: "idle" });
            }}
          />
          <button type="submit" disabled={busy || client.busy} aria-busy={busy}>
            {busy && <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />}
            <span>{submitLabel}</span>
            {busy && (
              <span className="sr-only">
                {submitState.kind === "verifying" ? "Checking saved searches" : "Saving search"}
              </span>
            )}
          </button>
        </div>
        {model.tier === "full" && (
          <div className="saved-empty-alerts">
            <label htmlFor="saved-empty-email-alerts" className="cursor-pointer select-none">
              <Checkbox
                id="saved-empty-email-alerts"
                checked={email}
                disabled={busy}
                onCheckedChange={(checked) => {
                  emailTouchedRef.current = true;
                  setEmail(checked === true);
                }}
              />
              <span>Daily email alerts</span>
            </label>
            <label
              htmlFor="saved-empty-discord-alerts"
              className={model.discordReady ? "cursor-pointer select-none" : "select-none"}
            >
              <Checkbox
                id="saved-empty-discord-alerts"
                checked={effectiveDiscord}
                disabled={busy || !model.discordReady}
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
                    (<a href="/settings/notifications">connect Discord</a>)
                  </>
                )}
              </span>
            </label>
          </div>
        )}
        <p id="saved-empty-scope" className="saved-empty-scope">
          Tracks nationwide self-service yards by default. Edit anytime to add a ZIP radius or yard
          filters.
        </p>
        {submitState.kind === "verifying" && (
          <p role="status">
            We could not confirm whether this search was saved. Checking your saved searches now.
          </p>
        )}
        {submitState.kind === "failed" && (
          <p id="saved-empty-error" role="alert">
            {submitState.message}
            {submitState.expiredSession && (
              <>
                {" "}
                <a href="/auth/sign-in?returnTo=%2Fsettings%2Fsearches">Sign in</a>
              </>
            )}
          </p>
        )}
      </form>
      <div className="saved-empty-actions">
        {model.tier === "free" && (
          <a
            href="/subscribe?tier=full&interval=annual"
            className="saved-btn-secondary"
            data-pricing-source="search_upgrade"
            data-pricing-location="upgrade_card"
            data-pricing-tier="full"
          >
            {"Start 7\u2011day free trial"}
          </a>
        )}
        <a href="/search?focus=search" className="saved-btn-secondary">
          Browse with filters
        </a>
      </div>
    </div>
  );
}

const href = (row: SavedSearchRow) =>
  SearchUrl.format("/search", savedSearchUrl(row.query, row.filters));

export function SavedDropdown({ model }: { model: Candidate }) {
  if (!model.searches.length) return null;

  return (
    <details className="saved-dropdown">
      <summary aria-label={`Open ${model.searches.length} saved searches`}>
        Saved ({model.searches.length})
      </summary>
      <div>
        <strong>Saved searches</strong>
        {!canOpen(model) && <a href="/pricing">Compare plans to manage saved searches</a>}
        {model.searches.map((row) => (
          <div key={row.id}>
            {canOpen(model) ? <a href={href(row)}>{row.name}</a> : <span>{row.name}</span>}
            <small>
              {row.filters.expression || row.query || row.filters.vinPattern || "All vehicles"}
            </small>
          </div>
        ))}
        <Link to="/settings/searches" preload="intent">
          Manage saved searches
        </Link>
      </div>
    </details>
  );
}

export function SavedRows({
  model,
  client,
  fromSearch = false,
  checkoutSuccess = false,
}: {
  model: Candidate;
  client: SavedSearchClient;
  fromSearch?: boolean;
  checkoutSuccess?: boolean;
}) {
  const showInlineStarter = !model.searches.length && canCreate(model) && !fromSearch;

  return (
    <section className="saved-rows" aria-label="Saved searches">
      <div className="saved-actions">
        <h2>Saved searches{fromSearch ? " (" + model.searches.length + ")" : ""}</h2>
        {fromSearch ? (
          <Link to="/settings/searches" preload="intent">
            Manage
          </Link>
        ) : (
          canCreate(model) && !showInlineStarter && <a href="/search?focus=search">New search</a>
        )}
      </div>
      {!model.searches.length &&
        (showInlineStarter ? (
          <EmptySavedSearchStarter
            model={model}
            client={client}
            checkoutSuccess={checkoutSuccess}
          />
        ) : (
          <div className="saved-empty-card">
            <h3>No saved searches yet</h3>
            <p>
              {`${FullTrial.planName} includes a 7\u2011day free trial for first\u2011time subscribers to save unlimited searches and get email or Discord alerts when new matches hit a yard.`}
            </p>
            <div className="saved-empty-actions">
              <a
                href="/pricing"
                className="saved-btn-secondary"
                data-pricing-source="search_upgrade"
                data-pricing-location="upgrade_card"
                data-pricing-tier="full"
              >
                Compare plans
              </a>
              <a
                href="/subscribe?tier=full&interval=annual"
                className="saved-btn-primary"
                data-pricing-source="search_upgrade"
                data-pricing-location="upgrade_card"
                data-pricing-tier="full"
              >
                {"Start 7\u2011day free trial"}
              </a>
            </div>
          </div>
        ))}
      {model.tier === "free" && model.searches.length === 1 && (
        <p>
          Using 1 of 1 free saved search. Get {FullTrial.planLabel} for unlimited saved searches and
          daily email or Discord arrival alerts.{" "}
          <a href="/subscribe?tier=full&interval=annual">Turn on alerts</a>
        </p>
      )}
      {model.tier === "free" && model.searches.length > 1 && (
        <p>
          Your existing saved searches are safe. Free accounts include 1 saved search, so delete
          searches or get {FullTrial.planLabel} to add more and turn on arrival alerts.{" "}
          <a href="/subscribe?tier=full&interval=annual">Get {FullTrial.planLabel}</a>
        </p>
      )}
      {model.tier === "unconfirmed" && model.searches.length > 0 && (
        <p>
          Plan status could not be confirmed. Refresh to manage alerts or{" "}
          <a href="/pricing">compare plans</a>.
        </p>
      )}
      {model.searches.map((row) => {
        const filter = row.filters;

        const criteria =
          [
            filter.expression || row.query || filter.vinPattern,
            [filter.minYear, filter.maxYear].filter(Boolean).join(" to "),
            ...(filter.makes ?? []),
            ...(filter.colors ?? []),
            ...(filter.states ?? []),
            ...(filter.salvageYards ?? []),
            ...(filter.sources?.length ? [formatFacetLabel("sources", filter.sources)] : []),
            formatYardTypesLabel(filter.yardTypes ?? []),
            filter.arrivalWindow ? formatArrivalWindowLabel(filter.arrivalWindow) : null,
            filter.near && `Within ${filter.near.radiusMiles} miles`,
          ]
            .filter(Boolean)
            .join(", ") || "All vehicles";

        const turnOnAlertsHref =
          "/subscribe?tier=full&interval=annual&returnTo=" +
          encodeURIComponent(`/saved-searches/${row.id}/edit?focus=alerts`);

        return (
          <article aria-label={row.name} key={row.id}>
            <h3>
              {canOpen(model) ? (
                <a aria-label={"Open saved search " + row.name} href={href(row)}>
                  {row.name}
                </a>
              ) : (
                row.name
              )}
            </h3>
            <p>{criteria}</p>
            <div className="saved-actions">
              {model.tier === "free" && (
                <a
                  href={turnOnAlertsHref}
                  data-pricing-source="search_upgrade"
                  data-pricing-location="upgrade_card"
                  data-pricing-tier="full"
                >
                  Turn on alerts
                </a>
              )}
              {paid(model) && (
                <details>
                  <summary>Alerts for {row.name}</summary>
                  {(() => {
                    const canAlert = hasSavedSearchAlertTarget(row.query, row.filters);

                    return (
                      <>
                        {model.tier === "full" && !canAlert && (
                          <p>{ALERT_TARGET_REQUIRED_MESSAGE}</p>
                        )}
                        {(["email", "discord"] as const).map((channel) => {
                          const checked =
                            channel === "email" ? row.emailAlertsEnabled : row.discordAlertsEnabled;

                          const blocked =
                            !checked &&
                            (model.tier !== "full" ||
                              !canAlert ||
                              (channel === "discord" && !model.discordReady));

                          const checkboxId = `saved-${row.id}-${channel}`;

                          return (
                            <label
                              key={channel}
                              htmlFor={checkboxId}
                              className="cursor-pointer select-none"
                            >
                              <Checkbox
                                id={checkboxId}
                                checked={checked}
                                disabled={client.busy || blocked}
                                onCheckedChange={() =>
                                  void client.change({
                                    action: "alerts",
                                    id: row.id,
                                    channel,
                                    enabled: !checked,
                                  })
                                }
                              />
                              <span>
                                {channel === "email" ? "Email" : "Discord"} alerts for {row.name}
                              </span>
                            </label>
                          );
                        })}
                      </>
                    );
                  })()}
                  {model.tier !== "full" && <a href={turnOnAlertsHref}>Turn on alerts</a>}
                  {fromSearch && (
                    <Link to="/settings/searches" preload="intent">
                      Manage alert settings
                    </Link>
                  )}
                </details>
              )}
              <Link
                aria-label={"Edit saved search " + row.name}
                to="/saved-searches/$id/edit"
                params={{ id: row.id }}
                search={fromSearch ? { from: "search" } : {}}
                preload="intent"
              >
                Edit
              </Link>
            </div>
          </article>
        );
      })}
      {client.error && !showInlineStarter && <p role="alert">{client.error}</p>}
    </section>
  );
}
