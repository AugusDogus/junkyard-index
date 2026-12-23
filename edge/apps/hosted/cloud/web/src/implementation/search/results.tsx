import { Bell, CloudOff, ExternalLink, SearchX } from "lucide-react";
import { useEffect, useRef } from "react";
import { Experiments } from "@junkyard-index/marketing/experiments";
import { PartsAffiliate } from "@junkyard-index/marketing/parts-affiliate";
import { recordBuyerEvent } from "@junkyard-index/marketing/record-buyer-event";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { Cause, Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { useExperiments, usePartsAffiliate } from "../experiments.tsx";
import { guestPageAtom, type BuyerPage } from "./guest-page.ts";
import { NearbyBountyPill } from "./nearby-bounty-pill.tsx";
import { PaidCards } from "./paid-cards.tsx";
import type { UpgradeTrigger } from "./upgrade-modal.tsx";
import { VehicleCard } from "./vehicle-card.tsx";

const THIN_RESULT_MAX = 5;
const VIN_PATTERN = /^[A-HJ-NPR-Z0-9]{11,17}$/iu;

function ResultsSkeleton() {
  return (
    <div
      className="guest-cards guest-cards-skeleton"
      aria-busy="true"
      aria-label="Loading vehicles"
    >
      {Array.from({ length: 6 }, (_, index) => (
        <div key={index} className="guest-card">
          <div className="guest-photo">
            <span aria-hidden="true" className="guest-photo-shimmer" />
          </div>
          <div className="guest-card-body">
            <div className="bg-muted h-5 w-3/4 animate-pulse rounded-md" />
            <div className="bg-muted h-3.5 w-1/2 animate-pulse rounded-md" />
            <div className="bg-muted h-24 w-full animate-pulse rounded-md" />
          </div>
        </div>
      ))}
    </div>
  );
}

function vehicleSubjectPhrase(terms: string, makeHint: string | null): string {
  const cleaned = terms.trim();

  if (cleaned) {
    if (VIN_PATTERN.test(cleaned)) return "a matching VIN";

    if (cleaned.length <= 40) return Experiments.indefiniteArticle(cleaned) + " " + cleaned;
  }

  const make = makeHint?.trim();

  if (make && make.length <= 40) return Experiments.indefiniteArticle(make) + " " + make;

  return "a matching vehicle";
}

function InlineAlertBanner({
  surface,
  vehiclePhrase,
  zipCode,
  resultCount,
  signedIn,
  isFull,
  save,
  onUpgrade,
  onAction,
}: {
  readonly surface: "search_zero" | "search_thin";
  readonly vehiclePhrase: string;
  readonly zipCode: string | null;
  readonly resultCount: number;
  readonly signedIn: boolean;
  readonly isFull: boolean;
  readonly save: string;
  readonly onUpgrade?: ((trigger: UpgradeTrigger) => void) | undefined;
  readonly onAction: (action: "start_trial" | "save_search") => void;
}) {
  const locationSuffix = zipCode ? " near " + zipCode : " nearby";

  const heading =
    surface === "search_zero"
      ? "Notify me when " + vehiclePhrase + " arrives" + locationSuffix
      : "Only " +
        resultCount +
        (resultCount === 1 ? " match" : " matches") +
        " right now. Notify me when another arrives" +
        locationSuffix;

  const trialHref = Experiments.trialSignupHref(signedIn);

  return (
    <aside className="guest-inline-alert" aria-label="Vehicle arrival alerts">
      <div className="guest-inline-alert-copy">
        <p className="guest-inline-alert-eyebrow">
          <Bell aria-hidden="true" />
          {isFull ? "Daily arrival alerts" : "7-day free trial on Full"}
        </p>
        <h3>{heading}</h3>
        <p>
          {isFull
            ? "Save this search to get email or Discord alerts the day a new match hits a yard."
            : "Get email or Discord alerts the day a new match hits a yard. 7-day free trial for first-time subscribers."}
        </p>
      </div>
      <div className="guest-inline-alert-actions">
        {isFull ? (
          <a className="guest-btn-primary" href={save} onClick={() => onAction("save_search")}>
            Save search for alerts
          </a>
        ) : (
          <>
            {onUpgrade ? (
              <>
                <button
                  type="button"
                  onClick={() => {
                    onAction("save_search");
                    onUpgrade({ kind: "save_search" });
                  }}
                >
                  Save this search
                </button>
                <button
                  type="button"
                  className="guest-btn-primary"
                  onClick={() => {
                    onAction("start_trial");
                    onUpgrade({ kind: "alert_cta", surface });
                  }}
                >
                  Get arrival alerts
                </button>
              </>
            ) : (
              <>
                <a href={save} onClick={() => onAction("save_search")}>
                  Save this search
                </a>
                <a
                  className="guest-btn-primary"
                  href={trialHref}
                  onClick={() => onAction("start_trial")}
                >
                  Get arrival alerts
                </a>
              </>
            )}
          </>
        )}
      </div>
    </aside>
  );
}

function PartsAffiliateNote({
  campaignId,
  surface,
  vehicleQuery,
}: {
  readonly campaignId: string | null;
  readonly surface: "search_zero" | "search_thin";
  readonly vehicleQuery: string | null;
}) {
  if (!campaignId) return null;

  const link = PartsAffiliate.buildEbayMotorsLink({
    campaignId,
    surface,
    vehicleQuery,
  });

  if (!link) return null;

  const ctaLabel = link.vehicleLabel
    ? "Search eBay Motors for " + link.vehicleLabel + " parts"
    : "Search eBay Motors parts";

  return (
    <p className="guest-affiliate-note">
      Need the part shipped today?{" "}
      <a
        className="guest-link guest-affiliate-link"
        href={link.href}
        target="_blank"
        rel="noopener noreferrer sponsored"
        data-affiliate-partner="ebay_motors"
        data-affiliate-surface={surface}
        data-affiliate-has-vehicle={link.hasVehicleContext ? "true" : "false"}
      >
        {ctaLabel}
        <ExternalLink aria-hidden="true" />
      </a>{" "}
      <span className="guest-affiliate-disclosure">(affiliate link)</span>
    </p>
  );
}

export interface ResolvedSearchPage {
  readonly queryString: string;
  readonly page: BuyerPage;
}

export function resolveDisplayedSearchPage(
  queryString: string,
  result: AsyncResult.AsyncResult<BuyerPage, unknown>,
  initialPage: BuyerPage | null | undefined,
  previous: ResolvedSearchPage | null,
) {
  const nextPrevious = AsyncResult.isSuccess(result)
    ? { queryString, page: result.value }
    : initialPage
      ? { queryString, page: initialPage }
      : previous;

  const resolved = AsyncResult.isSuccess(result)
    ? { queryString, page: result.value }
    : initialPage
      ? { queryString, page: initialPage }
      : AsyncResult.isInitial(result)
        ? nextPrevious
        : null;

  const updating = AsyncResult.isInitial(result) && !initialPage && nextPrevious !== null;

  return { nextPrevious, resolved, updating };
}

export function GuestResults({
  queryString,
  initialPage,
  allYards,
  origin,
  zipCode = null,
  activeFilterCount = 0,
  makeHint = null,
  includeAll,
  includeFullService,
  clear,
  signup,
  save,
  onUpgrade,
}: {
  queryString: string;
  initialPage?: BuyerPage | null;
  allYards: boolean;
  origin: { lat: number; lng: number } | null;
  zipCode?: string | null;
  activeFilterCount?: number;
  makeHint?: string | null;
  includeAll(): void;
  includeFullService(): void;
  clear(): void;
  signup: string;
  save: string;
  onUpgrade?: (trigger: UpgradeTrigger) => void;
}) {
  const atom = guestPageAtom(queryString);
  const result = useAtomValue(atom);
  const retry = useAtomRefresh(atom);
  const experiments = useExperiments();
  const affiliate = usePartsAffiliate();
  const variant = experiments.inline_alert_cta_v1;
  const trialProofVariant = experiments.trial_proof_geo_v1;
  const lastLegacyTracked = useRef("");
  const lastFunnelTracked = useRef("");
  const lastCtaShown = useRef("");

  const lastPageRef = useRef<ResolvedSearchPage | null>(
    initialPage ? { queryString, page: initialPage } : null,
  );

  const terms = new URLSearchParams(queryString).get("q")?.trim() ?? "";

  const {
    nextPrevious,
    resolved: resolvedEntry,
    updating,
  } = resolveDisplayedSearchPage(queryString, result, initialPage, lastPageRef.current);

  lastPageRef.current = nextPrevious;
  const resolvedPage = resolvedEntry?.page ?? null;
  const resolvedQueryString = resolvedEntry?.queryString ?? queryString;

  const settledPage =
    AsyncResult.isSuccess(result) && !result.waiting ? result.value : (initialPage ?? null);

  const reportedCount = settledPage?.nbHits;
  const reportedViewer = settledPage?.viewer;
  const reportedExtraFull = settledPage?.extraFullServiceCount ?? 0;
  const hasLocation = Boolean(origin || zipCode);
  const hasFilters = activeFilterCount > 0;

  useEffect(() => {
    if (!terms || reportedCount === undefined || lastLegacyTracked.current === terms) return;

    lastLegacyTracked.current = terms;
    recordBuyerEvent(
      reportedCount === 0
        ? {
            event: "search_empty",
            properties: {
              query_length: terms.length,
              result_count: 0,
              experiment_id: "inline_alert_cta_v1",
              variant,
            },
          }
        : {
            event: "search_completed",
            properties: {
              query_length: terms.length,
              result_count: reportedCount,
              experiment_id: "inline_alert_cta_v1",
              variant,
            },
          },
    );
  }, [terms, reportedCount, variant]);

  useEffect(() => {
    if (reportedCount === undefined || !reportedViewer) return;

    const funnelKey = `${queryString}:${reportedCount}:${reportedViewer}`;

    if (lastFunnelTracked.current === funnelKey) return;

    lastFunnelTracked.current = funnelKey;

    recordBuyerEvent({
      event: "search_performed",
      properties: {
        query_length: terms.length,
        result_count: reportedCount,
        has_filters: hasFilters,
        has_location: hasLocation,
        viewer: reportedViewer,
        experiment_id: "inline_alert_cta_v1",
        variant,
      },
    });

    if (reportedCount === 0) {
      recordBuyerEvent({
        event: "search_zero_results",
        properties: {
          query_length: terms.length,
          has_filters: hasFilters,
          has_location: hasLocation,
          extra_full_service_count: reportedExtraFull,
          viewer: reportedViewer,
          experiment_id: "inline_alert_cta_v1",
          variant,
        },
      });
    }
  }, [
    queryString,
    terms.length,
    reportedCount,
    reportedViewer,
    reportedExtraFull,
    hasFilters,
    hasLocation,
    variant,
  ]);

  const showZeroAlertCta = reportedCount === 0;

  const showThinAlertCta =
    variant === "contextual_trial" &&
    reportedCount !== undefined &&
    reportedCount > 0 &&
    reportedCount <= THIN_RESULT_MAX &&
    reportedViewer !== "full";

  useEffect(() => {
    if (reportedCount === undefined) return;

    const surface = showZeroAlertCta ? "search_zero" : showThinAlertCta ? "search_thin" : null;

    if (!surface) return;

    const ctaKey = `${queryString}:${surface}:${variant}`;

    if (lastCtaShown.current === ctaKey) return;

    lastCtaShown.current = ctaKey;
    recordBuyerEvent({
      event: "alert_cta_shown",
      properties: {
        surface,
        result_count: reportedCount,
        has_location: hasLocation,
        experiment_id: "inline_alert_cta_v1",
        variant,
      },
    });
  }, [queryString, reportedCount, showZeroAlertCta, showThinAlertCta, hasLocation, variant]);

  if (AsyncResult.isFailure(result)) {
    const problem = Option.getOrUndefined(Cause.findErrorOption(result.cause));
    const reason = problem?.reason;

    return (
      <section role="alert" className="guest-results-empty">
        <span className="guest-empty-icon" aria-hidden="true">
          <CloudOff />
        </span>
        <h2>
          {reason === "parameters"
            ? "This search could not be run"
            : "Search is temporarily unavailable"}
        </h2>
        <p>
          {reason === "parameters"
            ? (problem?.detail ?? "Check the search terms and filters, then try again.")
            : "Your filters are preserved. Try the search again in a moment."}
        </p>
        <div className="guest-empty-actions">
          {reason !== "parameters" && (
            <button type="button" onClick={retry}>
              Try again
            </button>
          )}
          <a href="/junkyards">Browse yards</a>
        </div>
      </section>
    );
  }

  if (!resolvedPage) return <ResultsSkeleton />;

  const page = resolvedPage;
  const signedIn = page.viewer !== "guest";
  const isFull = page.viewer === "full";
  const vehiclePhrase = vehicleSubjectPhrase(terms, makeHint);
  const extra = page.extraFullServiceCount ?? 0;

  function trackAlertClick(
    surface: "search_zero" | "search_thin",
    action: "start_trial" | "save_search" | "see_plans",
  ) {
    recordBuyerEvent({
      event: "alert_cta_clicked",
      properties: {
        surface,
        cta_action: action,
        experiment_id: "inline_alert_cta_v1",
        variant,
      },
    });

    if (action === "start_trial") {
      recordBuyerEvent({
        event: "trial_cta_clicked",
        properties: {
          source_page: surface,
          tier: "full",
          interval: "annual",
          cta_location: "inline_alert",
          experiment_id: "inline_alert_cta_v1",
          variant,
        },
      });
    }
  }

  const fallback =
    extra > 0 && page.nbHits < 3 ? (
      <section className="guest-results-fallback">
        <h2>{page.nbHits === 0 ? "No self-service matches" : "Only a few self-service matches"}</h2>
        <p>
          +{extra.toLocaleString("en-US")} more {extra === 1 ? "vehicle" : "vehicles"} at
          full-service yards. They pull the parts for you, so call first.
        </p>
        <div className="guest-empty-actions">
          <button type="button" onClick={includeFullService}>
            Show full-service results
          </button>
        </div>
      </section>
    ) : null;

  if (!page.nbHits && fallback) {
    return (
      <>
        {fallback}
        <PartsAffiliateNote
          campaignId={affiliate.ebayCampaignId}
          surface="search_zero"
          vehicleQuery={terms || makeHint}
        />
      </>
    );
  }

  if (!page.nbHits) {
    const locationSuffix = zipCode ? " near " + zipCode : " nearby";
    const trialHref = Experiments.trialSignupHref(signedIn);

    if (variant === "contextual_trial") {
      return (
        <>
          <section className="guest-results-empty guest-results-empty-alert">
            <span className="guest-empty-icon" aria-hidden="true">
              <Bell />
            </span>
            <p className="guest-inline-alert-eyebrow">
              {isFull ? "No matches right now" : "No matches right now · 7-day free trial on Full"}
            </p>
            <h2>{"Notify me when " + vehiclePhrase + " arrives" + locationSuffix}</h2>
            <p>
              {isFull
                ? "Save this search to get email or Discord alerts the day a new match hits a yard."
                : "Get email or Discord alerts the day a new match hits a yard. Cancel anytime during your 7-day free trial."}
            </p>
            <div className="guest-empty-actions">
              {isFull ? (
                <a
                  className="guest-btn-primary"
                  href={save}
                  onClick={() => trackAlertClick("search_zero", "save_search")}
                >
                  Save search for alerts
                </a>
              ) : onUpgrade ? (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      trackAlertClick("search_zero", "save_search");
                      onUpgrade({ kind: "save_search" });
                    }}
                  >
                    Save this search
                  </button>
                  <button
                    type="button"
                    className="guest-btn-primary"
                    onClick={() => {
                      trackAlertClick("search_zero", "start_trial");
                      onUpgrade({ kind: "alert_cta", surface: "search_zero" });
                    }}
                  >
                    Get arrival alerts
                  </button>
                </>
              ) : (
                <>
                  <a href={save} onClick={() => trackAlertClick("search_zero", "save_search")}>
                    Save this search
                  </a>
                  <a
                    className="guest-btn-primary"
                    href={trialHref}
                    onClick={() => trackAlertClick("search_zero", "start_trial")}
                  >
                    Get arrival alerts
                  </a>
                </>
              )}
            </div>
            <p className="guest-empty-links">
              <button type="button" className="guest-empty-inline-btn" onClick={clear}>
                Clear filters
              </button>
              {!allYards && (
                <button type="button" className="guest-empty-inline-btn" onClick={includeAll}>
                  Include all yards
                </button>
              )}
              <span>
                Missing a yard? <a href="/request-yard">Request it</a>
              </span>
            </p>
          </section>
          <PartsAffiliateNote
            campaignId={affiliate.ebayCampaignId}
            surface="search_zero"
            vehicleQuery={terms || makeHint}
          />
        </>
      );
    }

    return (
      <>
        <section className="guest-results-empty">
          <span className="guest-empty-icon" aria-hidden="true">
            <SearchX />
          </span>
          <h2>No vehicles found</h2>
          <p>No vehicles match this search. Try nearby years or remove a search term.</p>
          <div className="guest-empty-actions">
            <button type="button" onClick={clear}>
              Clear filters
            </button>
            {!allYards && (
              <button type="button" onClick={includeAll}>
                Include all yards
              </button>
            )}
          </div>
          <p className="guest-empty-links">
            {onUpgrade && !isFull ? (
              <>
                <button
                  type="button"
                  className="guest-empty-inline-btn"
                  onClick={() => {
                    trackAlertClick("search_zero", "save_search");
                    onUpgrade({ kind: "save_search" });
                  }}
                >
                  Save this search
                </button>
                <button
                  type="button"
                  className="guest-empty-inline-btn"
                  onClick={() => {
                    trackAlertClick("search_zero", "see_plans");
                    onUpgrade({ kind: "alert_cta", surface: "search_zero" });
                  }}
                >
                  Get alerts
                </button>
              </>
            ) : (
              <>
                <a href={save} onClick={() => trackAlertClick("search_zero", "save_search")}>
                  Save this search
                </a>
                <a href="/pricing" onClick={() => trackAlertClick("search_zero", "see_plans")}>
                  Get alerts
                </a>
              </>
            )}
            <span>
              Missing a salvage yard? <a href="/request-yard">Request it</a>
            </span>
          </p>
        </section>
        <PartsAffiliateNote
          campaignId={affiliate.ebayCampaignId}
          surface="search_zero"
          vehicleQuery={terms || makeHint}
        />
      </>
    );
  }

  const paid = page.viewer === "lite" || page.viewer === "full" ? page.viewer : null;
  const capped = !paid && page.nbHits > page.hits.length;
  const count = page.nbHits.toLocaleString("en-US");
  const visible = page.hits.length;
  const remaining = Math.max(0, page.nbHits - visible);
  const vehicles = page.nbHits === 1 ? "vehicle" : "vehicles";

  return (
    <section
      aria-label="Search results"
      aria-busy={updating || undefined}
      className={updating ? "guest-results-updating" : undefined}
    >
      {fallback ?? (
        <div className="guest-results-header">
          <div className="guest-results-header-main">
            <h2>
              {capped && visible + " of "}
              {count} {vehicles}
            </h2>
            <NearbyBountyPill origin={origin} zipCode={zipCode} />
          </div>
          {extra > 0 && (
            <p className="guest-results-extra">
              Also {extra.toLocaleString("en-US")} at full-service yards.{" "}
              <button type="button" onClick={includeFullService}>
                Show them
              </button>
            </p>
          )}
        </div>
      )}
      {paid ? (
        <PaidCards
          key={page.viewer + resolvedQueryString}
          first={page}
          viewer={paid}
          query={resolvedQueryString}
          origin={origin}
          updating={updating}
        />
      ) : (
        <>
          <div className="guest-cards">
            {page.hits.map((card, index) => (
              <VehicleCard key={card.objectID} card={card} priority={index < 3} origin={origin} />
            ))}
          </div>
          {variant === "contextual_trial" && page.nbHits > 0 && page.nbHits <= THIN_RESULT_MAX && (
            <InlineAlertBanner
              surface="search_thin"
              vehiclePhrase={vehiclePhrase}
              zipCode={zipCode}
              resultCount={page.nbHits}
              signedIn={signedIn}
              isFull={isFull}
              save={save}
              onUpgrade={onUpgrade}
              onAction={(action) => trackAlertClick("search_thin", action)}
            />
          )}
          <p className="guest-summary">
            {capped && "Showing " + visible + " of "}
            {count} vehicles
          </p>
        </>
      )}
      {paid &&
        variant === "contextual_trial" &&
        !isFull &&
        page.nbHits > 0 &&
        page.nbHits <= THIN_RESULT_MAX && (
          <InlineAlertBanner
            surface="search_thin"
            vehiclePhrase={vehiclePhrase}
            zipCode={zipCode}
            resultCount={page.nbHits}
            signedIn={signedIn}
            isFull={isFull}
            save={save}
            onUpgrade={onUpgrade}
            onAction={(action) => trackAlertClick("search_thin", action)}
          />
        )}
      {capped && page.viewer === "unconfirmed" && (
        <aside className="guest-upgrade">
          <h3>Your plan could not be confirmed.</h3>
          <p>
            Showing the first {visible} results until it is. Refresh this page to retry and see
            every result on your plan.
          </p>
        </aside>
      )}
      {capped && page.viewer !== "unconfirmed" && (
        <aside className="guest-upgrade">
          <p className="guest-upgrade-eyebrow">
            {remaining.toLocaleString("en-US")} more {remaining === 1 ? "vehicle" : "vehicles"} not
            shown
          </p>
          {trialProofVariant === "geo_proof_trial" ? (
            <>
              <h3>See every result and get daily arrival alerts.</h3>
              <p>
                Unlock all {count} matches plus email and Discord arrival alerts with Full (7-day
                free trial for first-time subscribers), or pick Lite at $3/mo for every result and
                power filters.
              </p>
              <div className="guest-upgrade-actions">
                <a
                  href="/pricing"
                  data-pricing-source="search_upgrade"
                  data-pricing-location="upgrade_card"
                  data-pricing-tier="lite"
                >
                  Compare plans
                </a>
                {onUpgrade ? (
                  <button
                    type="button"
                    className="guest-btn-primary"
                    onClick={() => onUpgrade({ kind: "result_cap", remaining })}
                  >
                    Unlock all results
                  </button>
                ) : (
                  <a
                    className="guest-btn-primary"
                    href={Experiments.trialSignupHref(signedIn)}
                    data-pricing-source="search_upgrade"
                    data-pricing-location="upgrade_card"
                    data-pricing-tier="full"
                  >
                    Unlock all results
                  </a>
                )}
              </div>
            </>
          ) : (
            <>
              <h3>Upgrade to see every result.</h3>
              <p>
                Free search shows the first {visible} results. Full adds daily arrival alerts (7-day
                free trial for first-time subscribers), and Lite is $3/mo for every result, power
                filters, and saved searches.
              </p>
              <div className="guest-upgrade-actions">
                <a
                  href="/pricing"
                  data-pricing-source="search_upgrade"
                  data-pricing-location="upgrade_card"
                  data-pricing-tier="lite"
                >
                  Compare plans
                </a>
                {onUpgrade ? (
                  <button
                    type="button"
                    className="guest-btn-primary"
                    onClick={() => onUpgrade({ kind: "result_cap", remaining })}
                  >
                    Unlock all results
                  </button>
                ) : (
                  <a
                    className="guest-btn-primary"
                    href={signup}
                    data-pricing-source="search_upgrade"
                    data-pricing-location="upgrade_card"
                    data-pricing-tier="full"
                  >
                    Unlock all results
                  </a>
                )}
              </div>
            </>
          )}
        </aside>
      )}
    </section>
  );
}
