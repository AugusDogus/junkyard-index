import { useSavedSearches, type SavedSearchLoad } from "../saved-searches/client.ts";
import { SavedDropdown } from "../saved-searches/rows.tsx";
import { SavedEditor } from "../saved-searches/editor.tsx";
import "../saved-searches/saved-searches.css";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import {
  forgetGuestPages,
  guestPageAtom,
  seedGuestPage,
  type FilterRecovery,
  type InitialSearchPayload,
} from "./guest-page.ts";
import { IntentDrafts } from "@junkyard-index/marketing/intent-drafts";
import {
  hasSavedSearchAlertTarget,
  radiusNeedsLocation,
  savedSearchCriteria,
  savedSearchCriteriaKey,
  withSearchOrigin,
} from "@junkyard-index/search/saved-search";
import { SearchUrl, SearchUrlOrder } from "@junkyard-index/search/url";
import { useLocation, useRouter } from "@tanstack/react-router";
import { BookmarkPlus, LoaderCircle, Lock, Search, SlidersHorizontal, X } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
} from "react";
import { AuthPage } from "../../contracts/auth-page.ts";
import { useDeviceLocation } from "./device-location.ts";
import { AdvancedSearch } from "./advanced-search.tsx";
import { ActiveFilters } from "./active-filters.tsx";
import { describeLockedUrlFilters } from "./locked-filters.ts";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@junkyard-index/marketing/ui/select";
import { sorts } from "./sort-options.ts";
import { SearchFilters } from "./filters.tsx";
import {
  DistanceLocation,
  fetchAccountLocation,
  readLocation,
  resolveLocationHydration,
  writeLocation,
  type Preference,
} from "./location.tsx";
import { isPlainClick } from "./plain-click.ts";
import {
  QuickSaveAlertCard,
  shouldShowQuickSaveAlertCard,
  type QuickSaveResult,
} from "./quick-save-alert-card.tsx";
import { GuestResults } from "./results.tsx";
import { useSaveAfterSignIn } from "./save-after-sign-in.tsx";
import {
  buildPostSaveNotice,
  resolveFirstSavePrompt,
  shouldSuppressThinAlert,
  type SavedSearchReceipt,
} from "./saved-search-prompt.ts";
import {
  UpgradeModal,
  resolveActiveUpgradeTrigger,
  type UpgradeTrigger,
} from "./upgrade-modal.tsx";
import "./search.css";

const sortItems = sorts.map(([value, label]) => ({ value, label }));

/** Longer than the gap between keys, so a search starts when the visitor stops typing. */
const TYPING_PAUSE_MS = 400;

const FIRST_SAVE_DISMISSED_KEY = "junkyard-index:dismissed-first-save-prompt";

function searchParameters(params: URLSearchParams) {
  const known = new URLSearchParams();

  for (const key of SearchUrlOrder.keys)
    for (const value of params.getAll(key)) known.append(key, value);

  return known;
}

const neverChanges = () => () => undefined;

/** Text typed into the server's HTML while a slow phone was still loading the page. */
function typedEarly(): string | undefined {
  if (!("document" in globalThis)) return undefined;
  const box = document.getElementById("guest-search-input");

  return box instanceof HTMLInputElement ? box.value : undefined;
}

function requestQuery(
  params: URLSearchParams,
  search: SearchUrl,
  place: Preference | null,
  device: { lat: number; lng: number } | null,
) {
  const request = searchParameters(params);

  if ((search.sort === "distance" || search.radius) && !search.area && (place || device)) {
    const origin = place?.mode === "zip" ? place : device;

    if (origin) {
      request.set("lat", String(origin.lat));
      request.set("lng", String(origin.lng));
    } else request.set("autoLocation", "1");
  }

  if (search.radius && !search.area && !place && !device) request.delete("radius");
  const query = request.toString();

  return query ? "?" + query : "";
}

export function GuestSearch({
  initialSearch = null,
  initialSaved,
  initialLocation = null,
}: {
  readonly initialSearch?: InitialSearchPayload | null;
  readonly initialSaved?: SavedSearchLoad;
  readonly initialLocation?: Preference | null;
} = {}) {
  const router = useRouter();
  const location = useLocation();
  const params = new URLSearchParams(location.searchStr);
  const search = SearchUrl.parse(params);
  const query = search.query ?? "";

  const hydrating = useSyncExternalStore(
    neverChanges,
    () => false,
    () => true,
  );

  const [early] = useState(() => (hydrating ? typedEarly() : undefined));
  const [input, setInput] = useState(query);
  const [filters, setFilters] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [upgradeTrigger, setUpgradeTrigger] = useState<UpgradeTrigger | null>(null);
  const [locationOpen, setLocationOpen] = useState<"filter" | "sort" | null>(null);
  const [place, setPlace] = useState<Preference | null>(() => initialLocation);

  useEffect(() => {
    if (initialLocation) writeLocation(initialLocation);
  }, [initialLocation]);

  const [subscriptionNotice, setSubscriptionNotice] = useState(
    () => params.get("subscription") === "success",
  );

  const [saveDialogSource, setSaveDialogSource] = useState<
    "search_toolbar" | "checkout_return" | "inline_prompt" | "direct_url"
  >(() => (params.get("subscription") === "success" ? "checkout_return" : "search_toolbar"));

  const [firstSaveDismissed, setFirstSaveDismissed] = useState(true);
  const [savedReceipt, setSavedReceipt] = useState<SavedSearchReceipt | null>(null);

  const [quickSaveResult, setQuickSaveResult] = useState<{
    readonly key: string;
    readonly result: QuickSaveResult;
  } | null>(null);

  const quickSaveShownKeysRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    try {
      setFirstSaveDismissed(localStorage.getItem(FIRST_SAVE_DISMISSED_KEY) === "1");
    } catch {
      setFirstSaveDismissed(false);
    }
  }, []);

  function dismissFirstSavePrompt() {
    setFirstSaveDismissed(true);

    try {
      localStorage.setItem(FIRST_SAVE_DISMISSED_KEY, "1");
    } catch {
      // Ignore storage failures.
    }
  }

  const device = useDeviceLocation(
    Boolean((search.radius || search.sort === "distance") && !search.area && place?.mode !== "zip"),
  );

  const queryString = requestQuery(params, search, place, device);

  const matchingInitialPage =
    initialSearch && initialSearch.queryString === queryString ? initialSearch.page : null;

  if (matchingInitialPage) seedGuestPage(queryString, matchingInitialPage);

  const firstPage = useAtomValue(guestPageAtom(queryString));
  const refreshFirstPage = useAtomRefresh(guestPageAtom(queryString));

  const viewer = AsyncResult.isSuccess(firstPage)
    ? firstPage.value.viewer
    : matchingInitialPage?.viewer;

  const paid = viewer === "lite" || viewer === "full";
  const confirmingPlan = AsyncResult.isInitial(firstPage) && !matchingInitialPage;
  const [previouslyPaid, setPreviouslyPaid] = useState(false);

  if (!confirmingPlan && previouslyPaid !== paid) setPreviouslyPaid(paid);
  // Keep the open filter panel while navigating between result pages. Controls
  // stay disabled until the new response verifies the current account again.
  const showPaidFilters = paid || (confirmingPlan && previouslyPaid);
  const near = search.area ?? (place?.mode === "zip" ? place : device);
  const lat = near?.lat;
  const lng = near?.lng;

  // Parsing the URL makes a new area on every render, which would redraw every card.
  const origin = useMemo(
    () => (lat === undefined || lng === undefined ? null : { lat, lng }),
    [lat, lng],
  );

  const field = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const draft = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const knownQuery = useRef(query);

  const urlSearchWithOrigin = withSearchOrigin(search, origin);
  const urlCriteria = savedSearchCriteria(urlSearchWithOrigin);

  const urlHasAlertTarget =
    !radiusNeedsLocation(urlSearchWithOrigin) &&
    hasSavedSearchAlertTarget(urlCriteria.query, urlCriteria.filters);

  useEffect(() => {
    const route = new URLSearchParams(location.searchStr);
    const isCheckoutSuccess = route.get("subscription") === "success";
    const wantsFocus = route.get("focus") === "search";

    if (!isCheckoutSuccess && !wantsFocus) return;

    if (isCheckoutSuccess) {
      setSubscriptionNotice(true);
      setFirstSaveDismissed(false);

      try {
        localStorage.removeItem(FIRST_SAVE_DISMISSED_KEY);
      } catch {
        // Ignore storage failures.
      }

      setSaveDialogSource("checkout_return");
      IntentDrafts.clearPendingReturn();
      route.delete("subscription");

      if (!urlHasAlertTarget) route.delete("saveSearch");
    }

    if (wantsFocus) route.delete("focus");

    if (wantsFocus || (isCheckoutSuccess && !urlHasAlertTarget)) {
      requestAnimationFrame(() => field.current?.focus());
    }

    const next = route.toString();
    void router.navigate({
      href: "/search" + (next ? "?" + next : "") + (location.hash ? "#" + location.hash : ""),
      replace: true,
      resetScroll: false,
    });
  }, [location.searchStr, location.hash, router, urlHasAlertTarget]);

  useEffect(() => {
    const route = new URLSearchParams(location.searchStr);

    if (route.get("advanced") !== "1") return;
    setAdvancedOpen(true);
    route.delete("advanced");
    const params = route.toString();
    void router.navigate({
      href: "/search" + (params ? "?" + params : "") + (location.hash ? "#" + location.hash : ""),
      replace: true,
      resetScroll: false,
    });
  }, [location.searchStr, location.hash, router]);

  function stopTyping() {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }

  useEffect(() => {
    const unsubscribe = router.history.subscribe(({ action, location: next }) => {
      if (!["BACK", "FORWARD", "GO"].includes(action.type)) return;
      stopTyping();
      draft.current = null;
      const nextQuery = new URLSearchParams(next.search).get("q") ?? "";
      knownQuery.current = nextQuery;
      setInput(nextQuery);
    });

    function focusSearch(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        field.current?.focus();
      }
    }

    window.addEventListener("keydown", focusSearch);

    return () => {
      stopTyping();
      unsubscribe();
      window.removeEventListener("keydown", focusSearch);
    };
  }, [router]);

  function searchSoon(text: string) {
    stopTyping();
    timer.current = setTimeout(() => {
      draft.current ??= latestRoute.current.location.href;
      commit(text, false);
    }, TYPING_PAUSE_MS);
  }

  // Hydration has just put the URL's query back in the field.
  useLayoutEffect(() => {
    if (early === undefined || early === query) return;
    setInput(early);
    searchSoon(early);
  }, []);

  const latestRoute = useRef({ search, params, location });
  latestRoute.current = { search, params, location };

  if (knownQuery.current !== query) {
    knownQuery.current = query;
    setInput(query);
  }

  function hrefFor(next: SearchUrl, base = latestRoute.current) {
    const newParams = SearchUrl.update(
      base.params,
      next,
      SearchUrl.facets.filter((key) => next.facets?.[key] === base.search.facets?.[key]),
    );

    const searchString = newParams.toString();

    return (
      "/search" +
      (searchString ? "?" + searchString : "") +
      (base.location.hash ? "#" + base.location.hash : "")
    );
  }

  function applyPendingInput(next: SearchUrl, hadPendingTyping: boolean): SearchUrl {
    if (!hadPendingTyping || next.query !== search.query || next.expression) return next;
    const merged = { ...next };

    if (input) merged.query = input;
    else {
      delete merged.query;
      delete merged.expression;
    }

    return merged;
  }

  function change(next: SearchUrl) {
    const hadPendingTyping = timer.current !== null;
    stopTyping();
    draft.current = null;
    const merged = applyPendingInput(next, hadPendingTyping);
    knownQuery.current = merged.query ?? "";
    void router.navigate({ href: hrefFor(merged), resetScroll: false });
  }

  function commit(text: string, submit: boolean) {
    stopTyping();
    const base = latestRoute.current;
    const next = { ...base.search };

    if (text) next.query = text;
    else {
      delete next.query;
      delete next.expression;
    }

    const href = hrefFor(next, base);

    if (submit && draft.current && draft.current !== base.location.href && draft.current !== href) {
      // TanStack batches consecutive writes. Commit the restored entry before pushing the submitted search.
      router.history.replace(draft.current);
      router.history.flush();
    }

    if (submit) draft.current = null;
    knownQuery.current = next.query ?? "";
    void router.navigate({ href, replace: !submit, resetScroll: false });
  }

  function sortBy(value: string) {
    if (value === "distance" && !search.area && !place) {
      setLocationOpen("sort");

      return;
    }

    const next = { ...search };

    if (value === "newest") delete next.sort;
    else next.sort = value;
    change(next);
  }

  function closeFilters() {
    setFilters(false);
    requestAnimationFrame(() => results.current?.scrollIntoView({ block: "start" }));
  }

  function openUpgrade(trigger: UpgradeTrigger) {
    setFilters(false);
    setAdvancedOpen(false);
    setUpgradeTrigger(trigger);
  }

  const signedIn = Boolean(viewer && viewer !== "guest");
  const saved = useSavedSearches(signedIn, initialSaved);

  useEffect(() => {
    const action = resolveLocationHydration({
      place,
      signedIn,
      readStored: readLocation,
    });

    if (action.kind === "use_stored") {
      setPlace(action.location);

      return;
    }

    if (action.kind !== "fetch_account") return;

    const controller = new AbortController();

    void fetchAccountLocation(controller.signal).then((accountPlace) => {
      if (controller.signal.aborted || !accountPlace) return;
      writeLocation(accountPlace);
      setPlace(accountPlace);
    });

    return () => controller.abort();
  }, [signedIn, place]);

  const model =
    signedIn && saved.load.kind === "ready" && saved.load.value.owner === "candidate"
      ? saved.load.value
      : null;

  function closeSave() {
    const next = new URLSearchParams(location.searchStr);
    next.delete("saveSearch");

    return router.navigate({
      href: "/search" + (next.size ? "?" + next : "") + (location.hash ? "#" + location.hash : ""),
      replace: true,
      resetScroll: false,
    });
  }

  const effectiveSearch: SearchUrl =
    input !== query
      ? (() => {
          const next = { ...search };

          if (input.trim()) next.query = input.trim();
          else {
            delete next.query;
            delete next.expression;
          }

          return next;
        })()
      : search;

  const liveSearchParams = searchParameters(
    SearchUrl.update(
      params,
      effectiveSearch,
      SearchUrl.facets.filter((key) => effectiveSearch.facets?.[key] === search.facets?.[key]),
    ),
  );

  const liveSearchHref =
    "/search" + (liveSearchParams.size ? "?" + liveSearchParams.toString() : "");

  const saveParams = new URLSearchParams(liveSearchParams);
  saveParams.set("saveSearch", "1");
  const callback = encodeURIComponent("/search?" + saveParams.toString());

  const saveHref = "/search?" + saveParams.toString();
  const accountSave = viewer && viewer !== "guest" ? saveHref : null;

  const yardTypes = search.yardTypes ?? ["self_service"];

  const hasClearableFilters = Boolean(
    search.arrivalWindow ||
    search.radius ||
    search.area ||
    search.minYear ||
    search.maxYear ||
    Object.values(search.facets ?? {}).some((values) => (values?.length ?? 0) > 0),
  );

  const activeFilterCount =
    (search.arrivalWindow ? 1 : 0) +
    (search.radius ? 1 : 0) +
    (yardTypes.length !== 1 || yardTypes[0] !== "self_service" ? 1 : 0) +
    (search.minYear || search.maxYear ? 1 : 0) +
    Object.values(search.facets ?? {}).filter((values) => (values?.length ?? 0) > 0).length;

  const trimmedInput = input.trim();
  const looksLikeVin = /^[A-HJ-NPR-Z0-9]{11,17}$/iu.test(trimmedInput);
  const looksLikeBoolean = /\b(?:AND|OR|NOT)\b/u.test(trimmedInput);

  const criteriaSummary =
    [
      effectiveSearch.query?.trim() || null,
      effectiveSearch.minYear || effectiveSearch.maxYear
        ? `${effectiveSearch.minYear ?? "Any"}-${effectiveSearch.maxYear ?? "Any"}`
        : null,
      effectiveSearch.radius ? `Within ${effectiveSearch.radius} mi` : null,
    ]
      .filter(Boolean)
      .join(", ") || "All vehicles";

  const guestSave = useSaveAfterSignIn({
    search: effectiveSearch,
    origin,
    signedIn,
    // Better Auth accepts no bare asterisk, which VIN patterns have.
    windowHref: saveHref.replaceAll("*", "%2A"),
    refresh: async () => {
      forgetGuestPages();
      await router.invalidate();
      refreshFirstPage();
    },
    refreshSaved: saved.refresh,
    openWindow: () => router.navigate({ href: saveHref, resetScroll: false }),
    closeWindow: closeSave,
    openLimit: () => openUpgrade({ kind: "save_search", criteriaSummary }),
    onUpgrade: openUpgrade,
  });

  const effectiveSearchWithOrigin = withSearchOrigin(effectiveSearch, origin);
  const searchNeedsLocation = radiusNeedsLocation(effectiveSearchWithOrigin);
  const effectiveCriteria = savedSearchCriteria(effectiveSearchWithOrigin);

  const effectiveCriteriaKey = savedSearchCriteriaKey(
    effectiveCriteria.query,
    effectiveCriteria.filters,
  );

  const searchHasAlertTarget =
    !searchNeedsLocation &&
    hasSavedSearchAlertTarget(effectiveCriteria.query, effectiveCriteria.filters);

  const activeQuickSaveResult =
    quickSaveResult && quickSaveResult.key === effectiveCriteriaKey ? quickSaveResult.result : null;

  const alreadySavedCurrentSearch = Boolean(
    model?.searches.some(
      (row) => savedSearchCriteriaKey(row.query, row.filters) === effectiveCriteriaKey,
    ),
  );

  const resultCount = AsyncResult.isSuccess(firstPage) ? firstPage.value.nbHits : null;

  const showQuickSaveCard =
    Boolean(model) &&
    (activeQuickSaveResult !== null ||
      shouldShowQuickSaveAlertCard({
        viewer,
        savedTier: model ? model.tier : null,
        savedCount: model ? model.searches.length : null,
        hasAlertTarget: searchHasAlertTarget,
        missingLocation: searchNeedsLocation,
        resultCount,
        dismissed: firstSaveDismissed,
        hasSubscriptionNotice: subscriptionNotice,
        hasSavedReceipt: savedReceipt !== null || guestSave.noticeShown,
        saveDialogOpen: params.get("saveSearch") === "1",
        alreadySaved: alreadySavedCurrentSearch,
      }));

  const firstSavePrompt =
    showQuickSaveCard || searchNeedsLocation
      ? null
      : resolveFirstSavePrompt({
          viewer,
          savedCount: model ? model.searches.length : null,
          query,
          activeFilterCount,
          dismissed: firstSaveDismissed,
          hasSubscriptionNotice: subscriptionNotice,
          hasSavedReceipt: savedReceipt !== null || guestSave.noticeShown,
          saveDialogOpen: params.get("saveSearch") === "1",
          isThinOrZeroResults: resultCount !== null && resultCount <= 5,
          resultCount,
        });

  const postSaveNotice = savedReceipt ? buildPostSaveNotice(savedReceipt) : null;

  const trialReturnHref = signedIn
    ? AuthPage.subscribeHref({ tier: "full", interval: "annual", returnTo: liveSearchHref })
    : "/auth/sign-up?returnTo=" +
      encodeURIComponent(
        AuthPage.subscribeHref({ tier: "full", interval: "annual", returnTo: liveSearchHref }),
      );

  const canSaveDirectly = Boolean(
    paid || (viewer === "free" && (!model || model.searches.length === 0)),
  );

  const saveSearchLocked = Boolean(
    model &&
    !paid &&
    !(model.tier === "free" && model.searches.length === 0) &&
    !confirmingPlan &&
    !guestSave.returning &&
    params.get("saveSearch") === "1",
  );

  const activeUpgrade = resolveActiveUpgradeTrigger({
    upgradeTrigger,
    advancedOpen,
    saveSearchLocked,
    paid,
    confirmingPlan,
    criteriaSummary,
  });

  function closeUpgrade() {
    setUpgradeTrigger(null);

    if (advancedOpen && !paid && !confirmingPlan) setAdvancedOpen(false);

    if (saveSearchLocked) void closeSave();
  }

  const lockedFilters =
    !showPaidFilters && !confirmingPlan ? describeLockedUrlFilters(search, false) : null;

  function removeRecoveryFilter(recovery: FilterRecovery) {
    const hadPendingTyping = timer.current !== null;
    const next = applyPendingInput({ ...search }, hadPendingTyping);
    stopTyping();
    draft.current = null;

    switch (recovery.kind) {
      case "radius":
        delete next.radius;
        delete next.area;

        if (place || device) next.sort = "distance";

        break;
      case "arrivalWindow":
        delete next.arrivalWindow;
        break;
      case "year":
        delete next.minYear;
        delete next.maxYear;

        if (recovery.clearedQuery !== undefined) {
          if (recovery.clearedQuery) next.query = recovery.clearedQuery;
          else delete next.query;
        }

        break;
      case "all":
        delete next.arrivalWindow;
        delete next.radius;
        delete next.area;
        delete next.minYear;
        delete next.maxYear;
        delete next.facets;

        if (recovery.clearedQuery !== undefined) {
          if (recovery.clearedQuery) next.query = recovery.clearedQuery;
          else delete next.query;
        }

        break;
      default: {
        const currentFacets = next.facets;

        if (currentFacets) {
          const rest = { ...currentFacets };
          delete rest[recovery.kind];

          if (Object.keys(rest).length > 0) next.facets = rest;
          else delete next.facets;
        }

        break;
      }
    }

    const nextQuery = next.query ?? "";
    knownQuery.current = nextQuery;
    setInput(nextQuery);
    void router.navigate({ href: hrefFor(next), resetScroll: false });
    setFilters(false);
  }

  function clearFilters() {
    const hadPendingTyping = timer.current !== null;
    const next = applyPendingInput({ ...search }, hadPendingTyping);
    delete next.yardTypes;
    delete next.arrivalWindow;
    delete next.radius;
    delete next.area;
    delete next.minYear;
    delete next.maxYear;
    delete next.facets;
    stopTyping();
    draft.current = null;
    knownQuery.current = next.query ?? "";
    const clearParams = SearchUrl.update(params, next);
    void router.navigate({
      href: "/search" + (clearParams.size ? "?" + clearParams : ""),
      resetScroll: false,
    });
    setFilters(false);
  }

  function openSaveDialog(
    event: MouseEvent<HTMLAnchorElement>,
    source: "search_toolbar" | "checkout_return" | "inline_prompt",
  ) {
    if (!accountSave || !isPlainClick(event)) return;

    event.preventDefault();
    setSaveDialogSource(source);
    setSavedReceipt(null);
    guestSave.dismiss();
    void router.navigate({ href: accountSave, resetScroll: false });
  }

  const saveIcon = guestSave.saving ? (
    <>
      <LoaderCircle className="animate-spin" aria-hidden="true" />
      <span className="guest-sr" role="status">
        Saving this search
      </span>
    </>
  ) : (
    <BookmarkPlus aria-hidden="true" />
  );

  return (
    <main className="guest-search shell min-h-svh">
      <div className="guest-toolbar">
        <label className="guest-sr" htmlFor="guest-search-input">
          Search by year, make, model, or VIN
        </label>
        <form
          role="search"
          action="/search"
          onSubmit={(event) => {
            event.preventDefault();
            commit(input, true);
          }}
        >
          {/* Pressing Enter before the page is ready submits this form, filters included. */}
          {[...searchParameters(params)].flatMap(([key, value], index) =>
            key === "q" || key === "page"
              ? []
              : [<input key={index} type="hidden" name={key} value={value} />],
          )}
          <div className="guest-search-field">
            <Search aria-hidden="true" />
            <input
              ref={field}
              id="guest-search-input"
              name="q"
              type="search"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              autoComplete="off"
              aria-describedby="search-hint"
              placeholder="Year, make, model or VIN"
              value={input}
              onKeyDown={(event) => {
                if (event.key === "Enter" && event.nativeEvent.isComposing) event.preventDefault();
              }}
              onChange={(event) => {
                const value = event.target.value;
                setInput(value);
                searchSoon(value);
              }}
            />
            {input ? (
              <button
                type="button"
                className="guest-search-clear"
                aria-label="Clear search"
                onClick={() => {
                  setInput("");
                  commit("", true);
                  field.current?.focus();
                }}
              >
                <X aria-hidden="true" />
              </button>
            ) : (
              <kbd className="guest-kbd" aria-hidden="true">
                ⌘K
              </kbd>
            )}
          </div>
          <p id="search-hint" className="guest-sr">
            Results update when you pause typing or press Enter. Press Command K or Control K to
            focus this field.
          </p>
        </form>
        <div className="guest-actions">
          <button type="button" aria-pressed={filters} onClick={() => setFilters(!filters)}>
            <SlidersHorizontal aria-hidden="true" />
            Filters
            {activeFilterCount > 0 && (
              <>
                <span className="guest-count" aria-hidden="true">
                  {activeFilterCount}
                </span>
                <span className="guest-sr">, {activeFilterCount} active</span>
              </>
            )}
          </button>
          <Select
            items={sortItems}
            value={search.sort ?? "newest"}
            onValueChange={(value) => {
              if (value) sortBy(value);
            }}
          >
            <SelectTrigger
              className="guest-sort-trigger"
              aria-label={
                "Sort vehicles: " +
                (sorts.find(([key]) => key === (search.sort ?? "newest"))?.[1] ?? "Newest First")
              }
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              <SelectGroup>
                {sortItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
          <div className="guest-actions-right">
            {canSaveDirectly ? (
              <a
                href={accountSave ?? "/auth/sign-in?returnTo=" + callback}
                aria-label="Save search"
                onClick={(event) => openSaveDialog(event, "search_toolbar")}
              >
                {saveIcon}
                Save<span className="guest-actions-label"> search</span>
              </a>
            ) : (
              <button
                type="button"
                aria-label="Save search"
                onClick={() =>
                  viewer === "guest"
                    ? guestSave.start()
                    : openUpgrade({ kind: "save_search", criteriaSummary })
                }
              >
                {saveIcon}
                Save<span className="guest-actions-label"> search</span>
              </button>
            )}
            {signedIn &&
              (model ? (
                <SavedDropdown model={model} />
              ) : (
                <a href="/settings/searches">Saved searches</a>
              ))}
          </div>
        </div>
        {(looksLikeVin || looksLikeBoolean) && (
          <p className="guest-query-hint" role="status">
            {looksLikeVin
              ? "Searching by VIN."
              : "Using Boolean search operators. Open Filters, then Advanced search to build complex queries."}
          </p>
        )}
      </div>
      {showQuickSaveCard && model && (
        <QuickSaveAlertCard
          search={effectiveSearchWithOrigin}
          source={subscriptionNotice ? "checkout_return" : "first_save"}
          seenShownKeys={quickSaveShownKeysRef.current}
          model={model}
          client={saved}
          savedResult={activeQuickSaveResult}
          onSaved={(result) => {
            setSubscriptionNotice(false);
            setQuickSaveResult({ key: effectiveCriteriaKey, result });
          }}
          onEditFirst={() => {
            setSaveDialogSource(subscriptionNotice ? "checkout_return" : "inline_prompt");
            setSavedReceipt(null);
            guestSave.dismiss();
            void router.navigate({ href: saveHref, resetScroll: false });
          }}
          onDismiss={() => {
            if (activeQuickSaveResult) {
              setQuickSaveResult(null);
            } else {
              setSubscriptionNotice(false);
              dismissFirstSavePrompt();
            }
          }}
        />
      )}
      {subscriptionNotice && !showQuickSaveCard && (
        <div
          role="status"
          className="guest-subscription-notice bg-card text-card-foreground mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm"
        >
          <div className="flex flex-col gap-0.5">
            <p className="font-medium">
              Subscription active. Every result, all filters, and unlimited saved searches are
              unlocked.
            </p>
            <p className="text-muted-foreground text-xs">
              {searchNeedsLocation
                ? "Choose a location below to save this radius search"
                : searchHasAlertTarget
                  ? "Save your first search to track arrivals"
                  : "Search for a vehicle below, then save it to track arrivals"}
              {viewer === "full" ? " and turn on email or Discord alerts." : "."}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setSubscriptionNotice(false)}
              className="guest-link"
            >
              Dismiss
            </button>
            {accountSave && searchHasAlertTarget && (
              <a
                href={accountSave}
                onClick={(event) => openSaveDialog(event, "checkout_return")}
                className="guest-btn-primary"
              >
                Save first search
              </a>
            )}
          </div>
        </div>
      )}
      {guestSave.notice}
      {guestSave.dialog}
      {postSaveNotice && (
        <aside
          role="status"
          aria-label="Saved search confirmation"
          className="guest-subscription-notice bg-card text-card-foreground mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm"
        >
          <div className="flex flex-col gap-0.5">
            <p className="font-medium">{postSaveNotice.heading}</p>
            <p className="text-muted-foreground text-xs">{postSaveNotice.description}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => setSavedReceipt(null)} className="guest-link">
              Dismiss
            </button>
            {postSaveNotice.kind === "free_upgrade_alerts" ? (
              <>
                <a href={postSaveNotice.manageHref}>Manage</a>
                <button
                  type="button"
                  className="guest-btn-primary"
                  onClick={() =>
                    openUpgrade({
                      kind: "alert_cta",
                      surface: "search_saved",
                      returnTo: postSaveNotice.alertsReturnTo,
                    })
                  }
                >
                  {postSaveNotice.upgradeLabel}
                </button>
              </>
            ) : (
              <a href={postSaveNotice.editHref} className="guest-btn-primary">
                {postSaveNotice.editLabel}
              </a>
            )}
          </div>
        </aside>
      )}
      {firstSavePrompt && accountSave && (
        <aside
          aria-label="Save your first search"
          className="guest-subscription-notice bg-card text-card-foreground mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm"
        >
          <div className="flex flex-col gap-0.5">
            <p className="font-medium">{firstSavePrompt.heading}</p>
            <p className="text-muted-foreground text-xs">{firstSavePrompt.description}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={dismissFirstSavePrompt} className="guest-link">
              Dismiss
            </button>
            <a
              href={accountSave}
              onClick={(event) => openSaveDialog(event, "inline_prompt")}
              className="guest-btn-primary"
            >
              {firstSavePrompt.ctaLabel}
            </a>
          </div>
        </aside>
      )}
      {model &&
        !guestSave.returning &&
        (paid || (model.tier === "free" && model.searches.length === 0)) &&
        params.get("saveSearch") === "1" &&
        !(params.get("subscription") === "success" && !urlHasAlertTarget) && (
          <SavedEditor
            mode={{
              kind: "create",
              initial: effectiveSearchWithOrigin,
            }}
            model={model}
            client={saved}
            close={() => void closeSave()}
            onChooseLocation={() => setLocationOpen("filter")}
            onCreated={(receipt) => setSavedReceipt(receipt)}
            source={saveDialogSource}
          />
        )}
      {filters && (
        <SearchFilters
          paid={showPaidFilters}
          confirmingPlan={confirmingPlan && previouslyPaid}
          search={search}
          locationLabel={
            search.area
              ? "Saved location"
              : place?.mode === "zip"
                ? "ZIP " + place.zipCode
                : place
                  ? "Approximate location"
                  : "Set location"
          }
          chooseLocation={() => setLocationOpen("filter")}
          chooseAdvanced={() => {
            if (!paid) {
              openUpgrade({ kind: "advanced_search" });

              return;
            }

            setAdvancedOpen(true);

            if (window.matchMedia("(max-width: 767px)").matches) setFilters(false);
          }}
          onUpgrade={openUpgrade}
          activeCount={activeFilterCount}
          update={change}
          close={closeFilters}
          clear={clearFilters}
        />
      )}
      {advancedOpen && paid && (
        <AdvancedSearch
          paid={paid}
          signedIn={signedIn}
          search={search}
          update={change}
          close={() => setAdvancedOpen(false)}
        />
      )}
      <UpgradeModal
        trigger={activeUpgrade}
        viewer={viewer}
        returnTo={
          activeUpgrade?.kind === "alert_cta" && activeUpgrade.returnTo
            ? activeUpgrade.returnTo
            : liveSearchHref
        }
        onClose={closeUpgrade}
      />
      {locationOpen && (
        <DistanceLocation
          saved={place}
          signedIn={signedIn}
          onClose={() => setLocationOpen(null)}
          onApply={(value) => {
            setPlace(value);
            const next = { ...search };
            delete next.area;

            if (locationOpen === "sort") next.sort = "distance";
            setLocationOpen(null);
            change(next);
          }}
        />
      )}
      <ActiveFilters
        paid={paid}
        search={search}
        place={place}
        change={change}
        clear={clearFilters}
      />
      {lockedFilters && (
        <aside className="guest-locked-notice" aria-label="Locked filters">
          <div className="guest-locked-notice-copy">
            <p className="guest-locked-notice-eyebrow">
              <Lock aria-hidden="true" />
              Paid filter in URL
            </p>
            <p className="guest-locked-notice-title">
              {lockedFilters.canUnlockWith7d
                ? `All-dates filtering by ${lockedFilters.summary} requires a paid plan`
                : `Filtering by ${lockedFilters.summary} requires a paid plan`}
            </p>
            <p className="guest-locked-notice-body">
              {lockedFilters.canUnlockWith7d
                ? "Showing all yards right now. View arrivals from the last 7 days for free, or unlock all dates, every result, and daily arrival alerts with a 7\u2011day free trial."
                : "Showing unfiltered results right now. Unlock power filters, every result, unlimited saved searches, and daily arrival alerts with a 7\u2011day free trial."}
            </p>
          </div>
          <div className="guest-locked-notice-actions">
            {lockedFilters.canUnlockWith7d ? (
              <button type="button" onClick={() => change({ ...search, arrivalWindow: "7d" })}>
                Show last 7 days
              </button>
            ) : (
              <button type="button" onClick={() => change(lockedFilters.clearLocked(search))}>
                Clear locked filters
              </button>
            )}
            <a
              href={"/pricing?from=filters&returnTo=" + encodeURIComponent(liveSearchHref)}
              data-pricing-source="search_filters"
              data-pricing-location="locked_filter"
              data-pricing-tier="full"
            >
              Compare plans
            </a>
            <a
              className="guest-btn-primary"
              href={trialReturnHref}
              data-pricing-source="search_filters"
              data-pricing-location="locked_filter"
              data-pricing-tier="full"
            >
              {"Start 7\u2011day free trial"}
            </a>
          </div>
        </aside>
      )}
      {search.radius && !origin && (
        <p className="text-muted-foreground mb-4 flex flex-wrap items-center gap-3 text-sm">
          {place
            ? "Choose a ZIP code to save searches within this radius."
            : "Choose a location to see arrivals within this radius."}
          <button type="button" onClick={() => setLocationOpen("filter")}>
            Choose location
          </button>
        </p>
      )}
      <div ref={results} className="guest-result-panel">
        <GuestResults
          queryString={queryString}
          initialPage={matchingInitialPage}
          origin={origin}
          zipCode={place?.mode === "zip" ? place.zipCode : null}
          activeFilterCount={activeFilterCount}
          hasClearableFilters={hasClearableFilters}
          makeHint={search.facets?.makes?.length === 1 ? (search.facets.makes[0] ?? null) : null}
          suppressThinAlert={shouldSuppressThinAlert({
            showQuickSaveCard,
            subscriptionNotice,
            hasPostSaveNotice: postSaveNotice !== null,
            hasGuestSaveNotice: guestSave.noticeShown,
            hasFirstSavePrompt: firstSavePrompt !== null,
            hasLockedFilters: lockedFilters !== null,
          })}
          save={accountSave ?? "/auth/sign-up?returnTo=" + callback}
          onSave={
            viewer === "guest"
              ? (event) => {
                  if (!isPlainClick(event)) return;

                  event.preventDefault();
                  guestSave.start();
                }
              : accountSave
                ? (event) => openSaveDialog(event, "inline_prompt")
                : undefined
          }
          onUpgrade={openUpgrade}
          allYards={yardTypes.length === 0}
          includeFullService={() =>
            change({ ...search, yardTypes: ["self_service", "full_service"] })
          }
          includeAll={() => change({ ...search, yardTypes: [] })}
          onRemoveFilter={removeRecoveryFilter}
          preferNearestOnRadiusClear={Boolean(place || device)}
          clear={() => {
            const hadPendingTyping = timer.current !== null;
            stopTyping();
            draft.current = null;
            const activeQuery = hadPendingTyping ? input : query;
            const next: SearchUrl = { yardTypes };

            if (activeQuery) next.query = activeQuery;
            knownQuery.current = activeQuery;
            void router.navigate({ href: SearchUrl.format("/search", next), resetScroll: false });
          }}
        />
      </div>
    </main>
  );
}
