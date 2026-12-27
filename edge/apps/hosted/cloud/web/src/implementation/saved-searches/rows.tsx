import { FullTrial } from "@junkyard-index/marketing/pricing-plans";
import { Checkbox } from "@junkyard-index/marketing/ui/checkbox";
import { Link } from "@tanstack/react-router";
import {
  ALERT_TARGET_REQUIRED_MESSAGE,
  hasSavedSearchAlertTarget,
  type SavedSearchRow,
  savedSearchUrl,
} from "@junkyard-index/search/saved-search";
import { SearchUrl } from "@junkyard-index/search/url";
import {
  formatArrivalWindowLabel,
  formatFacetLabel,
  formatYardTypesLabel,
} from "../search/locked-filters.ts";
import type { Candidate, SavedSearchClient } from "./client.ts";

const paid = (model: Candidate) => model.tier === "full" || model.tier === "lite";
const canOpen = (model: Candidate) => model.tier === "free" || paid(model);

const canCreate = (model: Candidate) =>
  paid(model) || (model.tier === "free" && model.searches.length === 0);

function emptyCardCopy(tier: Candidate["tier"]): string {
  switch (tier) {
    case "full":
      return "Save a search to revisit your filters and turn on email or Discord alerts when matching vehicles arrive.";
    case "lite":
      return "Save a search when you want to revisit the same vehicle and filters later.";
    default:
      return "Free accounts include 1 saved search (no alerts). Save a search to revisit your vehicle anytime, or start a 7\u2011day free trial for unlimited saved searches and daily arrival alerts.";
  }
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
}: {
  model: Candidate;
  client: SavedSearchClient;
  fromSearch?: boolean;
}) {
  return (
    <section className="saved-rows" aria-label="Saved searches">
      <div className="saved-actions">
        <h2>Saved searches{fromSearch ? " (" + model.searches.length + ")" : ""}</h2>
        {fromSearch ? (
          <Link to="/settings/searches" preload="intent">
            Manage
          </Link>
        ) : (
          canCreate(model) && <a href="/search?focus=search">New search</a>
        )}
      </div>
      {!model.searches.length &&
        (canCreate(model) ? (
          <div className="saved-empty-card">
            <h3>No saved searches yet</h3>
            <p>{emptyCardCopy(model.tier)}</p>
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
              <a href="/search?focus=search" className="saved-btn-primary">
                Create a search
              </a>
            </div>
          </div>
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
      {client.error && <p role="alert">{client.error}</p>}
    </section>
  );
}
