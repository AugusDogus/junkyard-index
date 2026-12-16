import { ClientOnly } from "@tanstack/react-router";
import { createIsomorphicFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";
import { useState, type ReactNode } from "react";
import { SearchPageSkeleton } from "./search-page-skeleton.tsx";

const userAgent = createIsomorphicFn()
  .server(() => getRequestHeader("user-agent"))
  .client(() => navigator.userAgent);

// Match the production guest policy, including Cubot phones whose names contain "bot".
const nonPerson =
  /(?:^|[^u]|(?:^|[^c])u)bot(?:\b|[/_])|crawl|spider|slurp|facebookexternalhit|embedly|whatsapp|preview|inspectiontool|lighthouse|headless|curl\/|wget\/|python-|scrapy|okhttp|java\/|go-http-client|axios\/|node-fetch|undici/i;

export function isCrawler() {
  const agent = userAgent()?.trim();

  return !agent || nonPerson.test(agent);
}

function PendingSearch({ onStart }: { readonly onStart?: () => void }) {
  return (
    <>
      <p className="shell text-ink-2 search-start-hint pt-3 text-sm">
        Search not loading?{" "}
        <button
          type="button"
          onClick={onStart}
          className="text-ink hover:text-signal underline decoration-1 underline-offset-[0.3em] hover:decoration-2 focus-visible:outline-focus focus-visible:outline-2 focus-visible:outline-solid"
        >
          Start search
        </button>
      </p>
      <SearchPageSkeleton />
    </>
  );
}

export function SearchAccess({
  crawler,
  preloaded = false,
  children,
}: {
  readonly crawler: boolean;
  readonly preloaded?: boolean;
  readonly children: ReactNode;
}) {
  const [started, setStarted] = useState(false);

  if (!crawler && preloaded) return <>{children}</>;

  return (
    <ClientOnly fallback={<PendingSearch />}>
      {crawler && !started ? <PendingSearch onStart={() => setStarted(true)} /> : children}
    </ClientOnly>
  );
}
