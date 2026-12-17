import { YardTypeFilter } from "./yard-type-filter.tsx";
import type { SearchUrl } from "@junkyard-index/search/url";
import { PaidFilters } from "./paid-filters.tsx";
import { YearFilter } from "./year-filter.tsx";
import { ListFilter, MapPin } from "lucide-react";
import { useEffect, useRef, useState } from "react";

type Update = (search: SearchUrl) => void;

const windows = [
  ["24h", "Last 24 hours"],
  ["48h", "Last 48 hours"],
  ["7d", "Last 7 days"],
] as const;

const radii = [25, 50, 100, 250, 500] as const;

export function SearchFilters({
  search,
  paid,
  confirmingPlan,
  locationLabel,
  chooseLocation,
  chooseAdvanced,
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

  const content = (
    <>
      <fieldset>
        <legend>Arrived</legend>
        <div role="group" aria-label="Arrival window">
          <button type="button" aria-pressed={!search.arrivalWindow} onClick={clearArrival}>
            Any arrival date
          </button>
          {windows.map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={search.arrivalWindow === value}
              onClick={() => update({ ...search, arrivalWindow: value })}
            >
              {label}
            </button>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend>Distance</legend>
        <label>
          Within{" "}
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
                {value} miles
              </option>
            ))}
          </select>
        </label>{" "}
        of
        <button type="button" onClick={chooseLocation}>
          <MapPin aria-hidden="true" />
          {locationLabel}
        </button>
      </fieldset>
      <YardTypeFilter search={search} update={update} />
      <YearFilter search={search} update={update} />
      {paid ? (
        <PaidFilters search={search} update={update} mobile={mobile} disabled={confirmingPlan} />
      ) : (
        <p>
          Filter by make, color, state, yard and source with Lite. <a href="/pricing">See plans</a>
        </p>
      )}
      <div className="guest-filters-footer">
        <button
          type="button"
          disabled={confirmingPlan}
          aria-haspopup="dialog"
          aria-label={paid ? "Advanced search" : "Advanced search, upgrade required"}
          onClick={chooseAdvanced}
        >
          <ListFilter aria-hidden="true" />
          Advanced search
        </button>
        <button className="guest-show-results" type="button" onClick={clear}>
          Clear all
        </button>
        <button className="guest-show-results guest-btn-primary" type="button" onClick={close}>
          Show results
        </button>
      </div>
    </>
  );

  return mobile ? (
    <dialog ref={dialog} className="guest-filters" aria-label="Filters" onCancel={close}>
      {content}
    </dialog>
  ) : (
    <section className="guest-filters" aria-label="Filters">
      {content}
    </section>
  );
}
