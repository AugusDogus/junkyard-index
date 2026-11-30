import { env } from "~/env";
import { attestIssuedSearchGrant } from "~/server/search-grant-issuer";
import { shadowStart } from "~/lib/search-shadow-window";
import { geolocation } from "@vercel/functions";
import { type Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { ErrorBoundary } from "~/components/ErrorBoundary";
import { Footer } from "~/components/Footer";
import { Header } from "~/components/Header";
import { ScrollToTop } from "~/components/ScrollToTop";
import {
  SearchBrowseIndex,
  type SearchBrowse,
} from "~/components/search/SearchBrowseIndex";
import { SearchPageBody } from "~/components/search/SearchPageBody";
import { SearchPageSkeleton } from "~/components/search/SearchPageSkeleton";
import { SearchErrorFallback } from "~/components/search/SearchErrorFallback";
import { SearchPageContent } from "~/components/search/SearchPageContent";
import { db } from "~/lib/db";
import { SearchServerRender } from "~/lib/search-server-render";
import { SearchUrl } from "~/lib/search-url";
import { searchPageMetadata } from "./search-metadata";
import { InventoryStaleness } from "~/lib/inventory-staleness";
import { getHomepageYards } from "~/server/homepage-yards";
import { YardPath } from "~/lib/yard-path";
import { getMakes } from "~/server/vehicle-models";
import {
  getInventoryCheckDates,
  getRoutedYards,
} from "~/server/yard-inventory";
import { searchKeyGrants } from "~/server/search-key-grant";
import { getHiddenSources } from "~/server/source-control/hidden-sources-loader";
import { auth } from "~/lib/auth";
import { api, HydrateClient } from "~/trpc/server";

const BROWSE_MAKES = 12;

/**
 * The browse links, from the cached yard directory and make counts that the
 * homepage and /cars also read. They are optional page text, so a failed
 * read leaves them out instead of failing the search.
 */
async function loadBrowse(): Promise<SearchBrowse | null> {
  try {
    const [yards, makes] = await Promise.all([getRoutedYards(), getMakes()]);
    return {
      regions: YardPath.byRegion(yards).map(({ region }) => region),
      makes: makes
        .slice(0, BROWSE_MAKES)
        .map(({ name, href }) => ({ name, href })),
    };
  } catch (error) {
    console.error(
      "/search rendered without its state and make links: reading the cached yard directory or make counts failed. Search itself is unaffected. Check the inventory cache and Turso reads.",
      error,
    );
    return null;
  }
}

interface SearchPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export async function generateMetadata({
  searchParams,
}: SearchPageProps): Promise<Metadata> {
  return searchPageMetadata(await searchParams);
}

export default async function SearchPage({ searchParams }: SearchPageProps) {
  const params = await searchParams;
  if (params.customer_session_token !== undefined) {
    redirect("/search?subscription=success");
  }

  // Only legacy comma lists need a dictionary. Modern URLs preserve each value.
  const knownYardNames = SearchUrl.load(params).legacyYards.some((value) =>
    value.includes(","),
  )
    ? (await getHomepageYards(db, await getHiddenSources()))
        .map((yard) => yard.name)
        .filter((name) => name.includes(","))
    : [];
  const reqHeaders = await headers();

  const [session, geo] = await Promise.all([
    auth.api.getSession({ headers: reqHeaders }),
    Promise.resolve().then(() => {
      try {
        // Vercel edge geolocation — available on Vercel deployments
        const g = geolocation({ headers: reqHeaders });
        if (g?.latitude && g?.longitude) {
          return {
            lat: parseFloat(g.latitude),
            lng: parseFloat(g.longitude),
          };
        }
      } catch {
        // Not on Vercel or geolocation unavailable
      }
      return undefined;
    }),
  ]);
  const isLoggedIn = Boolean(session?.user);
  const renderedAt = Date.now();
  const [searchKey, checkDates, browse] = await Promise.all([
    searchKeyGrants.forRender({
      userId: session?.user.id ?? null,
      headers: reqHeaders,
      nowMs: renderedAt,
    }),
    getInventoryCheckDates(),
    loadBrowse(),
    api.status.searchCapabilities.prefetch(),
    isLoggedIn
      ? api.subscription.getAccountOverview.prefetch()
      : Promise.resolve(),
  ]);

  const serverSearch = SearchServerRender.decide({
    userAgent: reqHeaders.get("user-agent"),
    visitor: isLoggedIn ? "signed-in" : "guest",
    params,
  });
  const renderGrant =
    serverSearch === "search" &&
    isLoggedIn &&
    searchKey.credential === "secured" &&
    env.ALGOLIA_SEARCH_PARENT_API_KEY &&
    shadowStart(process.env.BUYER_SSR_WITNESS_START_UTC, renderedAt) !== null
      ? attestIssuedSearchGrant(env.ALGOLIA_SEARCH_PARENT_API_KEY, searchKey)
      : searchKey;
  return (
    <div className="bg-background flex min-h-svh flex-col">
      <Header />
      <div className="min-h-screen flex-1">
        <SearchPageBody>
          <ErrorBoundary fallback={SearchErrorFallback}>
            <Suspense fallback={<SearchPageSkeleton />}>
              <HydrateClient>
                <SearchPageContent
                  arrivalReferenceTime={renderedAt}
                  isLoggedIn={isLoggedIn}
                  initialIsMobile={/Mobile|Android|iPhone|iPod/i.test(
                    reqHeaders.get("user-agent") ?? "",
                  )}
                  serverSearch={serverSearch}
                  userLocation={geo}
                  knownYardNames={knownYardNames}
                  searchKey={renderGrant}
                  inventoryCheck={{
                    dates: InventoryStaleness.staleOnly(checkDates, renderedAt),
                    now: renderedAt,
                  }}
                />
              </HydrateClient>
            </Suspense>
          </ErrorBoundary>
          {browse && <SearchBrowseIndex {...browse} />}
        </SearchPageBody>
      </div>
      <Footer />
      <ScrollToTop />
    </div>
  );
}
