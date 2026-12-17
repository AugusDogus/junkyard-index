import { YardTypeFilter } from "./yard-type-filter.tsx";
import type { SearchUrl } from "@junkyard-index/search/url";
import { PaidFilters } from "./paid-filters.tsx";
import { YearFilter } from "./year-filter.tsx";
import { ArrowRight, ListFilter, Lock, MapPin, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

type Update = (search: SearchUrl) => void;

const windows = [
  ["24h", "Last 24 hours", "24h"],
  ["48h", "Last 48 hours", "48h"],
  ["7d", "Last 7 days", "7d"],
] as const;

const lockedFacets = ["Make", "State", "Salvage yard", "Color", "Sources"] as const;

const radii = [25, 50, 100, 250, 500] as const;

export function SearchFilters({
  search,
  paid,
  confirmingPlan,
  locationLabel,
  chooseLocation,
  chooseAdvanced,
  activeCount,
  update,
  close,
  clear,
}: {
  search: SearchUrl;
  paid: boolean;
  confirmingPlan: boolean;
  locationLabel: string;
  chooseLocation(): void;
  chooseAdvanced(): void;
  activeCount: number;
  update: Update;
  close(): void;
  clear(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [mobile, setMobile] = useState(() => window.matchMedia("(max-width: 767px)").matches);
  useEffect(() => {
    const media = window.matchMedia("(max-width: 767px)");
    const changed = () => setMobile(media.matches);
    media.addEventListener("change", changed);

    return () => media.removeEventListener("change", changed);
  }, []);
  useEffect(() => {
    if (!mobile) return;
    const element = dialog.current;
    element?.showModal();

    return () => element?.close();
  }, [mobile]);

  function clearArrival() {
    const next = { ...search };
    delete next.arrivalWindow;
    update(next);
  }

  const advanced = (
    <button
      type="button"
      className="guest-filters-advanced"
      disabled={confirmingPlan}
      aria-haspopup="dialog"
      aria-label={paid ? "Advanced search" : "Advanced search, upgrade required"}
      onClick={chooseAdvanced}
    >
      <ListFilter aria-hidden="true" />
      Advanced search
    </button>
  );

  const clearAll = (
    <button type="button" className="guest-btn-ghost" disabled={activeCount === 0} onClick={clear}>
      Clear all
    </button>
  );

  const layout = mobile ? "sheet" : "panel";

  const primary = (
    <div className="guest-filters-row">
      <fieldset>
        <legend>Arrived</legend>
        <div className="guest-segmented" role="group" aria-label="Arrival window">
          <button
            type="button"
            aria-label="Any arrival date"
            aria-pressed={!search.arrivalWindow}
            onClick={clearArrival}
          >
            Any
          </button>
          {windows.map(([value, label, short]) => (
            <button
              key={value}
              type="button"
              aria-label={label}
              aria-pressed={search.arrivalWindow === value}
              onClick={() => update({ ...search, arrivalWindow: value })}
            >
              {short}
            </button>
          ))}
        </div>
      </fieldset>
      <YardTypeFilter search={search} update={update} />
      <fieldset>
        <legend>Distance</legend>
        <div className="guest-distance">
          <select
            aria-label="Distance radius"
            value={search.radius ?? ""}
            onChange={(event) => {
              const radius = radii.find((value) => String(value) === event.target.value);
              const next = { ...search };

              if (radius) next.radius = radius;
              else {
                delete next.radius;
                delete next.area;
              }

              update(next);
            }}
          >
            <option value="">Any distance</option>
            {radii.map((value) => (
              <option key={value} value={value}>
                Within {value} mi
              </option>
            ))}
          </select>
          <button type="button" onClick={chooseLocation}>
            <MapPin aria-hidden="true" />
            {locationLabel}
          </button>
        </div>
      </fieldset>
      <YearFilter search={search} update={update} />
    </div>
  );

  const refine = paid ? (
    <PaidFilters search={search} update={update} layout={layout} disabled={confirmingPlan} />
  ) : (
    <div className="guest-filters-locked">
      <ul aria-label="Filters included with Lite">
        {lockedFacets.map((facet) => (
          <li key={facet}>
            <Lock aria-hidden="true" />
            {facet}
          </li>
        ))}
      </ul>
      <a href="/pricing" className="guest-filters-unlock">
        Unlock with Lite
        <ArrowRight aria-hidden="true" />
      </a>
    </div>
  );

  return mobile ? (
    <dialog ref={dialog} className="guest-filters" aria-label="Filters" onCancel={close}>
      <header className="guest-filters-header">
        <h2>Filters</h2>
        <button
          type="button"
          className="guest-filters-close"
          aria-label="Close filters"
          onClick={close}
        >
          <X aria-hidden="true" />
        </button>
      </header>
      <div className="guest-filters-body">
        {primary}
        <div className="guest-filters-refine">{refine}</div>
        <div className="guest-filters-more">{advanced}</div>
      </div>
      <footer className="guest-filters-footer">
        {clearAll}
        <button className="guest-btn-primary guest-show-results" type="button" onClick={close}>
          Show results
        </button>
      </footer>
    </dialog>
  ) : (
    <section className="guest-filters" aria-label="Filters">
      {primary}
      <div className="guest-filters-bar">
        {refine}
        <div className="guest-filters-actions">
          {advanced}
          {clearAll}
          <button className="guest-btn-primary" type="button" onClick={close}>
            Done
          </button>
        </div>
      </div>
    </section>
  );
}
