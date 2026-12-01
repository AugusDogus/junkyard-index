import type { Requester } from "@algolia/client-common";
import { browserSearchKey, type BrowserSearchKey } from "./browser-search-key";
import { shadowStart, type ShadowSchedule } from "./search-shadow-window";
import type { ShadowSubmission } from "./search-shadow-batch";

import { createMountObserver, MOUNT_GRACE_MS } from "./search-shadow-mount";

export const browserMounts = createMountObserver(browserSearchKey.generation);

export function observeSearchRequester(
  base: Requester,
  input: {
    start: ShadowSchedule;
    now: () => number;
    grantFor: BrowserSearchKey["evidenceFor"];
    captureMounts?: (
      apiKey: string | undefined,
    ) => ((report: ShadowSubmission) => ShadowSubmission) | undefined;
    grace?: () => Promise<void>;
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
        let mount: ((report: ShadowSubmission) => ShadowSubmission) | undefined;
        try {
          mount = input.captureMounts?.(key ?? undefined);
        } catch {
          // A failed render observer still allows the physical receipt.
        }
        const body = request.data;
        // Only the projected grant and batch body survive the request boundary.
        // Read the held grant at send time because it may rotate during the call.
        void result
          .then((answer) => {
            if (answer.status !== 200 || answer.isTimedOut) return;
            input.schedule(() => {
              void import("./search-shadow-batch")
                .then(async ({ projectPhysicalBatch, SHADOW_BYTES }) => {
                  const physical = projectPhysicalBatch(
                    sentAt,
                    grant,
                    body,
                    answer.content,
                  );
                  if (!mount) return input.submit(physical);
                  let report = physical;
                  try {
                    await input.grace?.();
                    const enriched = mount(physical);
                    if (
                      new TextEncoder().encode(JSON.stringify(enriched))
                        .length <= SHADOW_BYTES
                    )
                      report = enriched;
                  } catch {
                    // Keep the physical evidence when a render observation fails.
                  }
                  return input.submit(report);
                })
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
  start: ShadowSchedule,
) {
  return observeSearchRequester(base, {
    start,
    now: Date.now,
    grantFor: keys.evidenceFor,
    captureMounts: (key) =>
      browserMounts.dispatched(key ? keys.generation(key) : null),
    grace: () => new Promise((resolve) => setTimeout(resolve, MOUNT_GRACE_MS)),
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
