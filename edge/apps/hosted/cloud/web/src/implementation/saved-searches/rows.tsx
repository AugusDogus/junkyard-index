import { Checkbox } from "@junkyard-index/marketing/ui/checkbox";
import { Link } from "@tanstack/react-router";
import { type SavedSearchRow, savedSearchUrl } from "@junkyard-index/search/saved-search";
import { SearchUrl } from "@junkyard-index/search/url";
import type { Candidate, SavedSearchClient } from "./client.ts";

const paid = (model: Candidate) => model.tier === "full" || model.tier === "lite";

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
        {!paid(model) && <a href="/pricing">Upgrade to Lite to reopen these searches</a>}
        {model.searches.map((row) => (
          <div key={row.id}>
            {paid(model) ? <a href={href(row)}>{row.name}</a> : <span>{row.name}</span>}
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
          paid(model) && <a href="/search?saveSearch=1">New search</a>
        )}
      </div>
      {!model.searches.length &&
        (paid(model) ? (
          <div className="saved-empty-card">
            <h3>No saved searches yet</h3>
            <p>
              {model.tier === "full"
                ? "Save a search to revisit your filters and turn on email or Discord alerts when matching vehicles arrive."
                : "Save a search when you want to revisit the same vehicle and filters later."}
            </p>
            <div className="saved-empty-actions">
              <a href="/search?saveSearch=1" className="saved-btn-primary">
                Create a search
              </a>
            </div>
          </div>
        ) : (
          <div className="saved-empty-card">
            <h3>No saved searches yet</h3>
            <p>
              Full includes a 7-day free trial for first-time subscribers to save unlimited searches
              and get email or Discord alerts when new matches hit a yard, or choose Lite ($3/mo)
              for saved searches and every result.
            </p>
            <div className="saved-empty-actions">
              <a
                href="/pricing"
                className="saved-btn-secondary"
                data-pricing-source="search_upgrade"
                data-pricing-location="upgrade_card"
                data-pricing-tier="lite"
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
                Start 7-day free trial
              </a>
            </div>
          </div>
        ))}
      {!paid(model) && model.searches.length > 0 && (
        <p>
          Upgrade to Lite to reopen your saved searches, or start a 7-day free trial on Full for
          alerts. <a href="/pricing">Compare plans</a>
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
            ...(filter.sources ?? []),
            ...(filter.yardTypes ?? []),
            filter.arrivalWindow,
            filter.near && `Within ${filter.near.radiusMiles} miles`,
          ]
            .filter(Boolean)
            .join(", ") || "All vehicles";

        return (
          <article aria-label={row.name} key={row.id}>
            <h3>
              {paid(model) ? (
                <a aria-label={"Open saved search " + row.name} href={href(row)}>
                  {row.name}
                </a>
              ) : (
                row.name
              )}
            </h3>
            <p>{criteria}</p>
            <div className="saved-actions">
              {paid(model) && (
                <details>
                  <summary>Alerts for {row.name}</summary>
                  {(["email", "discord"] as const).map((channel) => {
                    const checked =
                      channel === "email" ? row.emailAlertsEnabled : row.discordAlertsEnabled;

                    const blocked =
                      !checked &&
                      (model.tier !== "full" || (channel === "discord" && !model.discordReady));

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
                  {model.tier !== "full" && (
                    <a
                      href={
                        "/pricing?returnTo=" +
                        encodeURIComponent(`/saved-searches/${row.id}/edit?focus=alerts`)
                      }
                    >
                      Get alerts with Full
                    </a>
                  )}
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
