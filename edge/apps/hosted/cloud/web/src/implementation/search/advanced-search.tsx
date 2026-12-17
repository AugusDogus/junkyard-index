import type { SearchUrl } from "@junkyard-index/search/url";
import { PaidAdvanced } from "./paid-advanced.tsx";
import { useEffect, useRef } from "react";

export function AdvancedSearch({
  paid,
  search,
  update,
  close,
  submitLabel = "Search inventory",
}: {
  paid: boolean;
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
          <p>Build Boolean queries and combine inventory filters on a paid plan.</p>
          <div className="guest-dialog-actions">
            <button type="button" aria-label="Close advanced search" onClick={close}>
              Close
            </button>
            <a href="/pricing" className="guest-btn-primary">
              Compare plans
            </a>
          </div>
        </>
      )}
    </dialog>
  );
}
