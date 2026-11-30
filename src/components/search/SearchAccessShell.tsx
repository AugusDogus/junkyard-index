"use client";

import { useSearchParams } from "next/navigation";
import {
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { InstantSearchNext } from "react-instantsearch-nextjs";
import { useInstantSearchContext } from "react-instantsearch";
import { ErrorBoundary } from "~/components/ErrorBoundary";
import { HiddenSourcesProvider } from "~/components/HiddenSourcesContext";
import { serverSearchWitness } from "~/lib/server-search-witness";
import { SearchErrorFallback } from "~/components/search/SearchErrorFallback";
import { SearchExpressionFeedback } from "~/components/search/SearchExpressionFeedback";
import {
  SearchUrlProvider,
  SearchUrlSync,
  useSearchUrlOwner,
} from "~/components/search/search-url-owner";
import { SearchPageSkeleton } from "./SearchPageSkeleton";
import { useCheckoutPlanAccess } from "~/hooks/use-checkout-plan-access";
import {
  ALGOLIA_INDEX_NAME,
  getSearchClient,
  prepareSearchExpression,
} from "~/lib/algolia-search";
import { resolveClientPlanFeatureAccess } from "~/lib/client-plan-feature-access";
import type { PlanAccessState } from "~/lib/plan-access";
import { browserSearchKey } from "~/lib/browser-search-key";
import { HiddenSources } from "~/lib/hidden-source";
import type { SearchKeyGrant } from "~/lib/search-key-grant";
import type { SearchServerRender } from "~/lib/search-server-render";
import { api } from "~/trpc/react";

const INSTANT_SEARCH_FUTURE = { preserveSharedStateOnUnmount: true } as const;

interface SearchAccessShellProps {
  knownYardNames?: readonly string[];
  isLoggedIn: boolean;
  searchKey: SearchKeyGrant;
  /**
   * "skip" renders the skeleton on the server and searches after hydration.
   * "crawler" renders the same skeleton and never mounts InstantSearch.
   */
  serverSearch: SearchServerRender;
  children(input: {
    planAccess: PlanAccessState;
    vinPatternIndexReady: boolean;
    booleanOrSearchReady: boolean;
    newestSortReady: boolean;
  }): ReactNode;
}

function ConsumeSearchHydration({
  searchesOnMount,
}: {
  searchesOnMount(hydrated: boolean): boolean;
}) {
  const search = useInstantSearchContext();
  useEffect(() => {
    // InstantSearchNext 1.x keeps SSR results in this window slot after hydration.
    // Consume them only after the provider mounts, including after error recovery.
    // Later capability/plan remounts must search with their own routed state.
    const hydrated = Reflect.has(
      window,
      Symbol.for("InstantSearchInitialResults"),
    );
    Reflect.deleteProperty(window, Symbol.for("InstantSearchInitialResults"));
    // Cache the hydrated page with the mounted widgets' complete parameters.
    // This render avoids repeating the server search just to prime pagination.
    if (hydrated) search.scheduleRender();
    // Without server results, InstantSearchNext holds the first search until
    // its own effect after this one re-enables searching, so ask once the
    // commit's effects have run.
    if (searchesOnMount(hydrated))
      queueMicrotask(() => search.scheduleSearch());
  }, [search, searchesOnMount]);
  return null;
}

const subscribeNever = () => () => {};
const noHeldKey = () => null;

/**
 * The search before it runs: the skeleton, and a way to start it that
 * appears only if the search has not replaced this after a few seconds.
 * Without `onStart` the button waits for hydration, which starts the search
 * anyway.
 */
function PendingSearch({ onStart }: { onStart?: () => void }) {
  return (
    <>
      <p className="shell text-ink-2 animate-in fade-in fill-mode-backwards pt-3 text-sm delay-3000">
        Search not loading?{" "}
        <button
          type="button"
          onClick={onStart}
          className="text-ink hover:text-signal focus-visible:outline-focus underline decoration-1 underline-offset-[0.3em] hover:decoration-2 focus-visible:outline-2 focus-visible:outline-solid"
        >
          Start search
        </button>
      </p>
      <SearchPageSkeleton />
    </>
  );
}

/**
 * Rendering crawlers run scripts, so for them the search never mounts on its
 * own: each of its searches would spend the shared monthly Algolia quota.
 * They keep the page a person sees until it hydrates, so the server renders
 * the same page for both. A person taken for a crawler can start the search,
 * which then runs as it would for a skipped server search.
 */
export function SearchAccessShell(props: SearchAccessShellProps) {
  const [started, setStarted] = useState(false);
  if (props.serverSearch !== "crawler")
    return <BrowserSearchShell {...props} />;
  // Branch before the browser search's hooks, which prime keys and fetch
  // capabilities, none of which a crawler needs.
  return started ? (
    <BrowserSearchShell {...props} serverSearch="skip" />
  ) : (
    <PendingSearch onStart={() => setStarted(true)} />
  );
}

function BrowserSearchShell({
  isLoggedIn,
  knownYardNames,
  serverSearch,
  searchKey,
  children,
}: SearchAccessShellProps) {
  // Prime before InstantSearch's effects send the first browser search.
  // Priming is idempotent per key, so re-renders are harmless.
  if (typeof window !== "undefined") browserSearchKey.prime(searchKey);
  // False on the server and during hydration, true afterwards and on client
  // navigations, so a skipped server search starts once the page is live.
  const hydrated = useSyncExternalStore(
    subscribeNever,
    () => true,
    () => false,
  );
  const planAccess = useCheckoutPlanAccess(isLoggedIn);
  // A plan change (such as a finished checkout) needs a key for the new
  // plan, which the next search fetches. Drop the old key while rendering:
  // the remounted InstantSearch searches in its effects, which run before an
  // effect here would.
  if (typeof window !== "undefined" && planAccess.kind === "resolved")
    browserSearchKey.renewFor(planAccess.tier);
  // The hidden sources of the key searches use: the rendered key's until a
  // renewal (every 10 minutes while searching) brings the server's newer
  // list. Secured keys embed the same exclusion.
  const renderedHidden = useMemo(
    () => HiddenSources.of(searchKey.hiddenSources),
    [searchKey.hiddenSources],
  );
  const heldHidden = useSyncExternalStore(
    browserSearchKey.subscribe,
    browserSearchKey.hiddenSources,
    noHeldKey,
  );
  const hidden = heldHidden ?? renderedHidden;
  const canUseAdvancedFilters = resolveClientPlanFeatureAccess({
    access: planAccess,
    feature: "advanced_filters",
  });
  const { data: searchCapabilities, isPending } =
    api.status.searchCapabilities.useQuery(undefined, {
      retry: false,
      staleTime: Infinity,
    });
  const vinPatternIndexReady =
    searchCapabilities?.vinPatternSearchReady ?? false;
  const booleanOrSearchReady =
    searchCapabilities?.booleanOrSearchReady ?? false;
  const makeAliasesReady = searchCapabilities?.makeAliasesReady ?? false;
  const newestSortReady = searchCapabilities?.newestSortReady ?? false;
  const searchParams = useSearchParams();
  const expressionMode = searchParams.get("syntax") === "expression";
  const isSearchPending =
    isPending || (expressionMode && planAccess.kind === "loading");
  const baseSearchClient = getSearchClient(
    hidden,
    booleanOrSearchReady,
    expressionMode,
    canUseAdvancedFilters,
    makeAliasesReady,
  );
  const witness = serverSearchWitness();
  const searchClient =
    witness && isLoggedIn && serverSearch === "search"
      ? {
          ...baseSearchClient,
          search<T>(...args: Parameters<typeof baseSearchClient.search>) {
            return witness.scope(searchKey, () =>
              baseSearchClient.search<T>(...args),
            );
          },
        }
      : baseSearchClient;
  // Outside the keyed InstantSearch, so a capability or plan remount keeps
  // the URL state and starts from it.
  const searchUrl = useSearchUrlOwner({
    policy: { vinPatternIndexReady, canUseAdvancedFilters, newestSortReady },
    knownYardNames: knownYardNames ?? [],
    routedOptions: JSON.stringify([
      vinPatternIndexReady,
      booleanOrSearchReady,
      canUseAdvancedFilters,
      newestSortReady,
      knownYardNames ?? [],
    ]),
  });

  // Before hydration, the same page a crawler gets.
  if (serverSearch === "skip" && !hydrated) return <PendingSearch />;
  if (isSearchPending) return <SearchPageSkeleton />;
  const hiddenKey = hidden.list.join(",");

  if (expressionMode) {
    const prepared = prepareSearchExpression(
      searchParams.get("q") ?? "",
      booleanOrSearchReady,
      canUseAdvancedFilters,
    );
    if (!prepared.success) {
      return (
        <SearchExpressionFeedback
          error={
            prepared.error.kind === "upgrade_required" &&
            planAccess.kind === "unavailable"
              ? {
                  kind: "unavailable",
                  message:
                    "Your plan could not be confirmed. Refresh this page to retry, or remove field conditions to search for free.",
                }
              : prepared.error
          }
          isLoggedIn={isLoggedIn}
        />
      );
    }
  }

  return (
    <HiddenSourcesProvider hidden={hidden}>
      <InstantSearchNext
        key={`hidden:${hiddenKey}-${vinPatternIndexReady ? "vin-ready" : "vin-disabled"}-${booleanOrSearchReady ? "boolean-ready" : "boolean-disabled"}-${canUseAdvancedFilters ? "filters-enabled" : "filters-disabled"}-${newestSortReady ? "newest-ready" : "newest-disabled"}-${makeAliasesReady ? "make-aliases-ready" : "make-aliases-disabled"}`}
        searchClient={searchClient}
        indexName={ALGOLIA_INDEX_NAME}
        initialUiState={searchUrl.initialUiState}
        onStateChange={searchUrl.onStateChange}
        future={INSTANT_SEARCH_FUTURE}
      >
        <ConsumeSearchHydration searchesOnMount={searchUrl.searchesOnMount} />
        <SearchUrlProvider owner={searchUrl.owner}>
          <ErrorBoundary fallback={SearchErrorFallback}>
            {children({
              planAccess,
              vinPatternIndexReady,
              booleanOrSearchReady,
              newestSortReady,
            })}
          </ErrorBoundary>
        </SearchUrlProvider>
        <SearchUrlSync state={searchUrl.sync} />
      </InstantSearchNext>
    </HiddenSourcesProvider>
  );
}
