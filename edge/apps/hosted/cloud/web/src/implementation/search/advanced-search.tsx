import { FullTrial } from "@junkyard-index/marketing/pricing-plans";
import type { SearchUrl } from "@junkyard-index/search/url";
import { PaidAdvanced } from "./paid-advanced.tsx";
import { useEffect, useRef } from "react";

export function AdvancedSearch({
  paid,
  signedIn = false,
  search,
  update,
  close,
  submitLabel = "Search inventory",
}: {
  paid: boolean;
  signedIn?: boolean;
  search: SearchUrl;
  update(value: SearchUrl): void;
  submitLabel?: string;
  close(): void;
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
      className="guest-location-dialog"
      aria-labelledby="advanced-search-title"
      onCancel={close}
    >
      {paid ? (
        <PaidAdvanced search={search} update={update} close={close} submitLabel={submitLabel} />
      ) : (
        <>
          <h2 id="advanced-search-title">Upgrade to use advanced search</h2>
          <p>
            Build Boolean queries, unlock all power filters, save unlimited searches, and get daily
            arrival alerts with {FullTrial.planLabel} ({FullTrial.FIRST_TIME_QUALIFIER}).
          </p>
          <div className="guest-dialog-actions">
            <button type="button" aria-label="Close advanced search" onClick={close}>
              Close
            </button>
            <a
              href="/pricing?from=filters"
              data-pricing-source="search_filters"
              data-pricing-location="locked_filter"
              data-pricing-tier="full"
            >
              Compare plans
            </a>
            <a
              href={FullTrial.signupHref(signedIn)}
              className="guest-btn-primary"
              data-pricing-source="search_filters"
              data-pricing-location="locked_filter"
              data-pricing-tier="full"
            >
              {FullTrial.startTrialLabel}
            </a>
          </div>
        </>
      )}
    </dialog>
  );
}
