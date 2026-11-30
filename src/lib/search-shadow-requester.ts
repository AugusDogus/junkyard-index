import type { Requester } from "@algolia/client-common";
import type { BrowserSearchKey } from "./browser-search-key";
import { shadowStart } from "./search-shadow-window";
import type { ShadowSubmission } from "./search-shadow-batch";

export function observeSearchRequester(
  base: Requester,
  input: {
    start: string;
    now: () => number;
    grantFor: BrowserSearchKey["evidenceFor"];
    schedule: (work: () => void) => void;
    submit: (report: ShadowSubmission) => Promise<void>;
  },
): Requester {
  return {
    send(request) {
      // The provider's original promise is returned, including failures used by
      // the SDK's retries. Observation never wraps, awaits or replaces it.
      const result = base.send(request);
      try {
        const sentAt = input.now();
        if (
          shadowStart(input.start, sentAt) === null ||
          request.method !== "POST" ||
          !request.data
        )
          return result;
        const url = new URL(request.url);
        if (url.pathname !== "/1/indexes/*/queries") return result;
        const headerKey = request.headers["x-algolia-api-key"];
        const queryKey = url.searchParams.get("x-algolia-api-key");
        const key =
          queryKey && headerKey && queryKey !== headerKey
            ? undefined
            : (queryKey ?? headerKey);
        const grant = typeof key === "string" ? input.grantFor(key) : null;
        const body = request.data;
        // Only the projected grant and batch body survive the request boundary.
        // Read the held grant at send time because it may rotate during the call.
        void result
          .then((answer) => {
            if (answer.status !== 200 || answer.isTimedOut) return;
            input.schedule(() => {
              void import("./search-shadow-batch")
                .then(({ projectPhysicalBatch }) =>
                  input.submit(
                    projectPhysicalBatch(sentAt, grant, body, answer.content),
                  ),
                )
                .catch(() => undefined);
            });
          })
          .catch(() => undefined);
      } catch {
        /* Invalid observer context leaves the original search untouched. */
      }
      return result;
    },
  };
}

export function browserShadowRequester(
  base: Requester,
  keys: BrowserSearchKey,
  start: string,
) {
  return observeSearchRequester(base, {
    start,
    now: Date.now,
    grantFor: keys.evidenceFor,
    schedule: (work) => {
      setTimeout(work, 0);
    },
    submit: async (report) => {
      await fetch("/api/search-observations", {
        method: "POST",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(report),
        signal: AbortSignal.timeout(2500),
      });
    },
  });
}
