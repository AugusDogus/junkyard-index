import { useEffect, useRef, useState, type ReactNode } from "react";
import { FullTrial } from "@junkyard-index/marketing/pricing-plans";
import { IntentDrafts } from "@junkyard-index/marketing/intent-drafts";
import { recordBuyerEvent } from "@junkyard-index/marketing/record-buyer-event";
import { Checkbox } from "@junkyard-index/marketing/ui/checkbox";
import {
  ALERT_TARGET_REQUIRED_MESSAGE,
  hasSavedSearchAlertTarget,
  RADIUS_LOCATION_REQUIRED_MESSAGE,
  radiusNeedsLocation,
  resolveSavedSearchCriteria,
  savedSearchUrl,
  savedSearchCriteria,
  type SavedSearchRow,
} from "@junkyard-index/search/saved-search";
import { alertVinGroups } from "@junkyard-index/search/vin-pattern";
import { SearchUrl } from "@junkyard-index/search/url";
import { LoaderCircle } from "lucide-react";
import { AuthPage } from "../../contracts/auth-page.ts";
import { AdvancedSearch } from "../search/advanced-search.tsx";
import {
  formatArrivalWindowLabel,
  formatFacetLabel,
  formatYardTypesLabel,
} from "../search/locked-filters.ts";
import type { SavedSearchReceipt } from "../search/saved-search-prompt.ts";
import type { Candidate, SavedSearchClient } from "./client.ts";

function Modal({
  title,
  children,
  close,
  locked = false,
}: {
  title: string;
  children: ReactNode;
  close(): void;
  locked?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();

    return () => element?.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-label={title}
      className="saved-dialog"
      onCancel={(event) => {
        event.preventDefault();

        if (!locked) close();
      }}
    >
      {children}
    </dialog>
  );
}

type AlertChanges = {
  emailAlertsEnabled?: boolean;
  discordAlertsEnabled?: boolean;
};

type Mode = { kind: "create"; initial: SearchUrl } | { kind: "edit"; row: SavedSearchRow };

const MAX_SUGGESTED_NAME_LENGTH = 80;

export function suggestSavedSearchName(search: SearchUrl): string {
  const years =
    search.minYear && search.maxYear
      ? search.minYear === search.maxYear
        ? String(search.minYear)
        : `${search.minYear}-${search.maxYear}`
      : search.minYear
        ? `${search.minYear}+`
        : search.maxYear
          ? `Up to ${search.maxYear}`
          : "";

  const yards = search.facets?.yards;
  const sources = search.facets?.sources;
  const queryText = search.query?.trim() ?? "";

  const baseSubject =
    queryText ||
    [
      ...(search.facets?.makes ?? []).slice(0, 2),
      ...(yards ?? []).slice(0, 1),
      !yards?.length && sources?.length ? formatFacetLabel("sources", sources) : "",
      ...(search.facets?.states ?? []).slice(0, 2),
    ]
      .filter(Boolean)
      .join(" ");

  const specFallback = [
    ...(search.facets?.trims ?? []).slice(0, 1),
    ...(search.facets?.engines ?? []).slice(0, 1),
    ...(search.facets?.transmissions ?? []).slice(0, 1),
    ...(search.facets?.drivetrains ?? []).slice(0, 1),
  ]
    .filter(Boolean)
    .join(" ");

  const subject = baseSubject || specFallback;

  const singleYard = yards?.length === 1 ? yards[0]?.trim() : "";

  const yardSuffix =
    queryText && singleYard && !queryText.toLowerCase().includes(singleYard.toLowerCase())
      ? `at ${singleYard}`
      : "";

  const extras = [
    yardSuffix,
    !subject && (search.facets?.colors?.length ?? 0) > 0
      ? (search.facets?.colors ?? []).slice(0, 2).join("/")
      : "",
    search.radius ? `within ${search.radius} mi` : "",
  ].filter(Boolean);

  const primary = [years, subject].filter(Boolean).join(" ").trim();
  const combined = [primary, ...extras].filter(Boolean).join(" ").replace(/\s+/gu, " ").trim();

  if (!combined) return "";

  return combined.length <= MAX_SUGGESTED_NAME_LENGTH
    ? combined
    : combined.slice(0, MAX_SUGGESTED_NAME_LENGTH).trim();
}

export function formatSearchCriteriaSummary(search: SearchUrl): string {
  const facetLabels = (
    [
      "makes",
      "drivetrains",
      "transmissions",
      "engines",
      "trims",
      "colors",
      "states",
      "yards",
      "sources",
    ] as const
  ).flatMap((key) => {
    const values = search.facets?.[key];

    return values?.length ? [formatFacetLabel(key, values)] : [];
  });

  const years =
    search.minYear && search.maxYear
      ? search.minYear === search.maxYear
        ? String(search.minYear)
        : `${search.minYear}-${search.maxYear}`
      : search.minYear
        ? `${search.minYear}+`
        : search.maxYear
          ? `Up to ${search.maxYear}`
          : "";

  return (
    [
      search.query?.trim(),
      ...facetLabels,
      years,
      search.arrivalWindow ? formatArrivalWindowLabel(search.arrivalWindow) : "",
      search.radius ? `Within ${search.radius} miles` : "",
      formatYardTypesLabel(search.yardTypes),
    ]
      .filter(Boolean)
      .join(", ") || "All vehicles"
  );
}

export function savedSearchAlertSubscribeHref(input: {
  readonly rowId?: string | undefined;
  readonly search: SearchUrl;
}): string {
  const returnTo = input.rowId
    ? `/saved-searches/${input.rowId}/edit?focus=alerts`
    : SearchUrl.format("/search", input.search);

  return AuthPage.subscribeHref({
    tier: "full",
    interval: "annual",
    returnTo,
  });
}

export function buildSavedSearchDraft(input: {
  readonly name: string;
  readonly nameEdited: boolean;
  readonly alertsEdited: boolean;
  readonly full: boolean;
  readonly canAlert: boolean;
  readonly alerts: boolean;
  readonly email: boolean;
  readonly discord: boolean;
}) {
  if (!input.nameEdited && !input.alertsEdited) return null;

  const trimmed = input.nameEdited ? input.name.trim() : "";

  if (input.nameEdited && !trimmed && !input.alertsEdited) return null;

  return {
    name: input.nameEdited ? input.name : "",
    ...(input.full && input.canAlert
      ? { alerts: input.alerts, email: input.email, discord: input.discord }
      : undefined),
  };
}

export function savedSearchSaveBlockReason(search: SearchUrl): string | null {
  const resolved = resolveSavedSearchCriteria(search);

  return resolved.ok ? null : resolved.message;
}

export function SavedEditor({
  mode,
  model,
  client,
  close,
  onChooseLocation,
  onCreated,
  focusAlerts = false,
  source = "search_toolbar",
}: {
  mode: Mode;
  model: Candidate;
  client: SavedSearchClient;
  close(): void;
  onChooseLocation?: () => void;
  onCreated?: (receipt: SavedSearchReceipt) => void;
  focusAlerts?: boolean;
  source?: "search_toolbar" | "checkout_return" | "inline_prompt" | "direct_url";
}) {
  const row = mode.kind === "edit" ? mode.row : null;
  const full = model.tier === "full";
  const paid = model.tier === "lite" || model.tier === "full";
  const freeAtLimit = model.tier === "free" && !row && model.searches.length >= 1;
  const locked = model.tier === "unconfirmed" || freeAtLimit;
  const [criteriaError, setCriteriaError] = useState("");

  const [name, setName] = useState(() =>
    mode.kind === "edit" ? mode.row.name : suggestSavedSearchName(mode.initial),
  );

  const [search, setSearch] = useState(() =>
    mode.kind === "create" ? mode.initial : savedSearchUrl(mode.row.query, mode.row.filters),
  );

  const [changed, setChanged] = useState(false);
  const [criteriaOpen, setCriteriaOpen] = useState(false);
  const [confirm, setConfirm] = useState<"delete" | "copy" | null>(null);
  const [copyName, setCopyName] = useState("");

  const currentCriteria =
    row && !changed ? { query: row.query, filters: row.filters } : savedSearchCriteria(search);

  const locationBlockReason = row && !changed ? null : savedSearchSaveBlockReason(search);
  const canAlert = hasSavedSearchAlertTarget(currentCriteria.query, currentCriteria.filters);
  const [alerts, setAlerts] = useState(() => (row ? false : full && canAlert));
  const [email, setEmail] = useState(() => (row ? row.emailAlertsEnabled : full && canAlert));

  const [discord, setDiscord] = useState(() =>
    row ? row.discordAlertsEnabled : full && canAlert && model.discordReady,
  );

  const alertPanel = useRef<HTMLFieldSetElement>(null);
  const openedTrackedRef = useRef(false);
  const nameEditedRef = useRef(false);
  const alertsEditedRef = useRef(false);
  const initialAreaLat = mode.kind === "create" ? mode.initial.area?.lat : undefined;
  const initialAreaLng = mode.kind === "create" ? mode.initial.area?.lng : undefined;

  useEffect(() => {
    if (mode.kind !== "create" || initialAreaLat === undefined || initialAreaLng === undefined)
      return;

    setSearch((current) => {
      if (!current.radius) return current;

      if (current.area?.lat === initialAreaLat && current.area?.lng === initialAreaLng)
        return current;

      const updated: SearchUrl = {
        ...current,
        area: { lat: initialAreaLat, lng: initialAreaLng },
      };

      const nextCriteria = savedSearchCriteria(updated);

      if (
        full &&
        !alertsEditedRef.current &&
        hasSavedSearchAlertTarget(nextCriteria.query, nextCriteria.filters)
      ) {
        setAlerts(true);
        setEmail(true);
        setDiscord(model.discordReady);
      }

      return updated;
    });
  }, [full, initialAreaLat, initialAreaLng, mode.kind, model.discordReady]);

  useEffect(() => {
    if (focusAlerts) alertPanel.current?.focus();
  }, [focusAlerts]);

  useEffect(() => {
    if (mode.kind !== "create") return;

    const draft = IntentDrafts.readSavedSearch();

    if (draft) {
      if (draft.name.trim()) {
        nameEditedRef.current = true;
        setName(draft.name);
      }

      if (full && canAlert) {
        if (draft.alerts !== undefined) {
          alertsEditedRef.current = true;
          setAlerts(draft.alerts);
        }

        if (draft.email !== undefined) {
          alertsEditedRef.current = true;
          setEmail(draft.email);
        }

        if (draft.discord !== undefined && model.discordReady) {
          alertsEditedRef.current = true;
          setDiscord(draft.discord);
        }
      }
    }
  }, [canAlert, full, mode.kind, model.discordReady]);

  function persistDraft(next: {
    readonly name: string;
    readonly alerts: boolean;
    readonly email: boolean;
    readonly discord: boolean;
  }) {
    if (mode.kind !== "create") return;

    const payload = buildSavedSearchDraft({
      ...next,
      nameEdited: nameEditedRef.current,
      alertsEdited: alertsEditedRef.current,
      full,
      canAlert,
    });

    if (!payload) {
      IntentDrafts.clearSavedSearch();

      return;
    }

    IntentDrafts.saveSavedSearch(payload);
  }

  useEffect(() => {
    if (mode.kind !== "create" || openedTrackedRef.current) return;

    openedTrackedRef.current = true;
    const initialCriteria = savedSearchCriteria(mode.initial);

    recordBuyerEvent({
      event: "saved_search_dialog_opened",
      properties: {
        tier: model.tier,
        has_query: initialCriteria.query.trim().length > 0,
        has_filters: Object.keys(initialCriteria.filters).length > 0,
        source,
      },
    });
  }, [mode, model.tier, source]);

  async function save() {
    if (locked || !name.trim() || client.busy) return;

    if (!row || changed) {
      const resolved = resolveSavedSearchCriteria(search);

      if (!resolved.ok) {
        setCriteriaError(resolved.message);

        return;
      }
    }

    const criteria =
      row && !changed ? { query: row.query, filters: row.filters } : savedSearchCriteria(search);

    if (
      (!row || changed) &&
      criteria.filters.vinPattern &&
      !alertVinGroups(criteria.filters.vinPattern)
    ) {
      setCriteriaError("Enter a complete 17-position VIN pattern or use keywords.");

      return;
    }

    setCriteriaError("");
    const body = { name: name.trim(), ...criteria };
    const criteriaCanAlert = hasSavedSearchAlertTarget(criteria.query, criteria.filters);

    if (row && !criteriaCanAlert && (email || discord)) {
      setCriteriaError(ALERT_TARGET_REQUIRED_MESSAGE);

      return;
    }

    const changes: AlertChanges = {};

    if (row && email !== row.emailAlertsEnabled) changes.emailAlertsEnabled = email;

    if (row && discord !== row.discordAlertsEnabled) changes.discordAlertsEnabled = discord;

    const command = row
      ? {
          action: "update" as const,
          id: row.id,
          ...body,
          ...changes,
        }
      : {
          action: "create" as const,
          ...body,
          emailAlertsEnabled: alerts && email && criteriaCanAlert,
          discordAlertsEnabled: alerts && discord && criteriaCanAlert,
        };

    const savedId = await client.change(command);

    if (savedId) {
      if (command.action === "create") {
        IntentDrafts.clearSavedSearch();
        IntentDrafts.clearPendingReturn();

        if (model.tier === "free" || model.tier === "lite" || model.tier === "full") {
          recordBuyerEvent({
            event: "saved_search_created",
            properties: {
              tier: model.tier,
              has_query: criteria.query.trim().length > 0,
              has_filters: Object.keys(criteria.filters).length > 0,
              email_alerts_enabled: Boolean(command.emailAlertsEnabled),
              discord_alerts_enabled: Boolean(command.discordAlertsEnabled),
            },
          });

          onCreated?.({
            id: savedId,
            name: command.name,
            tier: model.tier,
            emailAlertsEnabled: Boolean(command.emailAlertsEnabled),
            discordAlertsEnabled: Boolean(command.discordAlertsEnabled),
          });
        }
      }

      close();
    } else if (command.action === "create") {
      recordBuyerEvent({
        event: "saved_search_failed",
        properties: {
          tier: model.tier,
          status: client.lastErrorStatus() ?? 0,
        },
      });
    }
  }

  const criteriaSummary = formatSearchCriteriaSummary(search);

  const subscribeAlertsHref = savedSearchAlertSubscribeHref({ rowId: row?.id, search });

  const content = (
    <>
      <header>
        {row && (
          <button type="button" onClick={close}>
            Saved searches
          </button>
        )}
        <h1>
          {row
            ? "Edit saved search"
            : freeAtLimit
              ? "Free saved search limit reached"
              : locked
                ? "Unlock Saved Searches"
                : "Save search"}
        </h1>
      </header>
      {locked && row && (
        <p>
          Subscription status could not be confirmed. You can still delete this search, or{" "}
          <a href="/pricing">compare plans</a>.
        </p>
      )}
      {locked && !row && (
        <div className="saved-locked">
          <section className="saved-locked-preview">
            <h2>Search criteria</h2>
            <p>{criteriaSummary}</p>
          </section>
          <p>
            {freeAtLimit
              ? "Free accounts include 1 saved search. Delete or edit your existing saved search to replace it, or start a 7\u2011day free trial for unlimited saved searches and daily email or Discord alerts."
              : `${FullTrial.planName} includes a 7\u2011day free trial for first\u2011time subscribers to save unlimited searches and get email or Discord alerts when matching vehicles arrive.`}
          </p>
          <footer>
            <button type="button" onClick={close}>
              Close
            </button>
            <a
              href={freeAtLimit ? "/settings/searches" : "/pricing"}
              className="saved-btn-secondary"
              data-pricing-source="search_upgrade"
              data-pricing-location="upgrade_card"
              data-pricing-tier="full"
            >
              {freeAtLimit ? "Manage saved searches" : "Compare plans"}
            </a>
            <a
              href={subscribeAlertsHref}
              className="saved-btn-primary"
              data-pricing-source="search_upgrade"
              data-pricing-location="upgrade_card"
              data-pricing-tier="full"
            >
              {"Start 7\u2011day free trial"}
            </a>
          </footer>
        </div>
      )}
      {(row || !locked) && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <fieldset disabled={locked || client.busy}>
            <label>
              Search name
              <input
                required
                maxLength={100}
                value={name}
                onChange={(event) => {
                  const nextName = event.target.value;
                  nameEditedRef.current = true;
                  setName(nextName);
                  persistDraft({ name: nextName, alerts, email, discord });
                }}
              />
            </label>
            <section>
              <h2>Search criteria</h2>
              <p>{criteriaSummary}</p>
              {locationBlockReason && <p role="alert">{locationBlockReason}</p>}
              <div className="flex flex-wrap items-center gap-2">
                {locationBlockReason && onChooseLocation && (
                  <button type="button" onClick={onChooseLocation}>
                    Choose location
                  </button>
                )}
                <button type="button" onClick={() => setCriteriaOpen(true)}>
                  Edit criteria
                </button>
              </div>
            </section>
            <fieldset ref={alertPanel} tabIndex={-1}>
              <legend>Alerts</legend>
              {full && !canAlert && <p>{ALERT_TARGET_REQUIRED_MESSAGE}</p>}
              {!row && (
                <label htmlFor="saved-enable-alerts" className="cursor-pointer select-none">
                  <Checkbox
                    id="saved-enable-alerts"
                    checked={alerts && canAlert}
                    disabled={!full || !canAlert}
                    onCheckedChange={(checked) => {
                      const next = checked === true;
                      const nextEmail = next && !email && !discord ? true : email;
                      alertsEditedRef.current = true;
                      setAlerts(next);

                      if (nextEmail !== email) setEmail(nextEmail);

                      persistDraft({ name, alerts: next, email: nextEmail, discord });
                    }}
                  />
                  <span>Get alerts when new vehicles match</span>
                </label>
              )}
              {(row || (alerts && canAlert)) && (
                <>
                  <label htmlFor="saved-email-alerts" className="cursor-pointer select-none">
                    <Checkbox
                      id="saved-email-alerts"
                      checked={email}
                      disabled={(!full || !canAlert) && !email}
                      onCheckedChange={(checked) => {
                        const next = checked === true;
                        alertsEditedRef.current = true;
                        setEmail(next);
                        persistDraft({ name, alerts, email: next, discord });
                      }}
                    />
                    <span>Email alerts</span>
                  </label>
                  <label htmlFor="saved-discord-alerts" className="cursor-pointer select-none">
                    <Checkbox
                      id="saved-discord-alerts"
                      checked={discord}
                      disabled={(!full || !canAlert || !model.discordReady) && !discord}
                      onCheckedChange={(checked) => {
                        const next = checked === true;
                        alertsEditedRef.current = true;
                        setDiscord(next);
                        persistDraft({ name, alerts, email, discord: next });
                      }}
                    />
                    <span>Discord alerts</span>
                  </label>
                  {!model.discordReady && (
                    <p>
                      Connect Discord at sign-in and install the Junkyard Index Discord app to
                      enable Discord alerts.
                    </p>
                  )}
                </>
              )}
              {!full && <a href={subscribeAlertsHref}>Turn on alerts</a>}
            </fieldset>
          </fieldset>
          {(criteriaError || client.error) && <p role="alert">{criteriaError || client.error}</p>}
          <footer>
            {row && (
              <>
                <button
                  type="button"
                  disabled={client.busy}
                  aria-label={"Delete saved search " + row.name}
                  onClick={() => setConfirm("delete")}
                >
                  Delete
                </button>
                {!locked && paid && (
                  <button
                    type="button"
                    disabled={client.busy}
                    onClick={() => {
                      setCopyName(row.name + " (copy)");
                      setConfirm("copy");
                    }}
                  >
                    Copy search
                  </button>
                )}
              </>
            )}
            <button type="button" disabled={client.busy} onClick={close}>
              Cancel
            </button>
            {!locked && (
              <button
                type="submit"
                disabled={!name.trim() || client.busy || locationBlockReason !== null}
                aria-busy={client.busy}
              >
                {client.busy && <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />}
                <span>{row ? "Save changes" : "Save search"}</span>
                {client.busy && <span className="sr-only">Saving search</span>}
              </button>
            )}
          </footer>
        </form>
      )}
      {criteriaOpen && (
        <AdvancedSearch
          paid={paid}
          signedIn
          search={search}
          update={(value) => {
            const nextCriteria = savedSearchCriteria(value);

            const nextCanAlert = hasSavedSearchAlertTarget(
              nextCriteria.query,
              nextCriteria.filters,
            );

            setSearch(value);
            setChanged(true);

            if (!radiusNeedsLocation(value) && criteriaError === RADIUS_LOCATION_REQUIRED_MESSAGE)
              setCriteriaError("");

            if (!row && !nextCanAlert) {
              setAlerts(false);
              setEmail(false);
              setDiscord(false);
            } else if (!row && full && nextCanAlert && !alertsEditedRef.current) {
              setAlerts(true);
              setEmail(true);
              setDiscord(model.discordReady);
            }
          }}
          close={() => setCriteriaOpen(false)}
          submitLabel="Apply criteria"
        />
      )}
      {row && confirm && (
        <Modal
          title={confirm === "delete" ? "Delete saved search" : "Copy saved search"}
          locked={client.busy}
          close={() => setConfirm(null)}
        >
          <h2>{confirm === "delete" ? "Delete saved search?" : "Copy saved search"}</h2>
          {confirm === "delete" ? (
            <p>“{row.name}” and its alerts will be deleted.</p>
          ) : (
            <>
              <label>
                New search name
                <input
                  maxLength={100}
                  value={copyName}
                  onChange={(event) => setCopyName(event.target.value)}
                />
              </label>
              <p>The copy starts with alerts off.</p>
            </>
          )}
          {client.error && <p role="alert">{client.error}</p>}
          <button type="button" disabled={client.busy} onClick={() => setConfirm(null)}>
            Cancel
          </button>
          <button
            type="button"
            disabled={client.busy || (confirm === "copy" && !copyName.trim())}
            onClick={async () => {
              const id = await client.change(
                confirm === "delete"
                  ? { action: "delete", id: row.id }
                  : { action: "copy", id: row.id, name: copyName.trim() },
              );

              if (id) close();
            }}
          >
            {confirm === "delete" ? "Delete search" : "Save copy"}
          </button>
        </Modal>
      )}
    </>
  );

  return mode.kind === "create" ? (
    <Modal
      title={locked ? "Unlock Saved Searches" : "Save search"}
      locked={client.busy}
      close={close}
    >
      {content}
    </Modal>
  ) : (
    <section aria-label="Saved search workspace">{content}</section>
  );
}
