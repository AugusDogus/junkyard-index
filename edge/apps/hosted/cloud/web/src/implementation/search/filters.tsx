import type { SearchUrl } from "@junkyard-index/search/url";
import { YearFilter } from "./year-filter.tsx";
import { useEffect, useRef, useState } from "react";

type Update = (search: SearchUrl) => void;

const windows = [
  ["24h", "Last 24 hours"],
  ["48h", "Last 48 hours"],
  ["7d", "Last 7 days"],
] as const;

const types = [
  ["self_service", "Self-service"],
  ["full_service", "Full-service"],
] as const;

const radii = [25, 50, 100, 250, 500] as const;

export function SearchFilters({
  search,
  locationLabel,
  chooseLocation,
  update,
  close,
  clear,
}: {
  search: SearchUrl;
  locationLabel: string;
  chooseLocation(): void;
  update: Update;
  close(): void;
  clear(): void;
}) {
  const selected = search.yardTypes ?? ["self_service"];
  const [advanced, setAdvanced] = useState(false);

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
        of <button onClick={chooseLocation}>{locationLabel}</button>
      </fieldset>
      <fieldset>
        <legend>Yard type</legend>
        <div role="group" aria-label="Yard type">
          <button
            type="button"
            aria-pressed={selected.length === 0}
            aria-label="All yards, including unclassified"
            onClick={() => update({ ...search, yardTypes: [] })}
          >
            All yards
          </button>
          {types.map(([value, label]) => (
            <button
              type="button"
              key={value}
              aria-pressed={selected.includes(value)}
              onClick={() =>
                update({
                  ...search,
                  yardTypes: selected.includes(value)
                    ? selected.filter((other) => other !== value)
                    : [...selected, value],
                })
              }
            >
              {label}
            </button>
          ))}
        </div>
      </fieldset>
      <YearFilter search={search} update={update} />
      <p>
        Filter by make, color, state, yard and source with Lite. <a href="/pricing">See plans</a>
      </p>
      <button
        aria-expanded={advanced}
        aria-label="Advanced search, upgrade required"
        onClick={() => setAdvanced(!advanced)}
      >
        Advanced search
      </button>
      {advanced && (
        <p>
          Use field conditions and power filters with Lite. <a href="/pricing">See Pricing</a>
        </p>
      )}
      <button className="guest-show-results" type="button" onClick={clear}>
        Clear all
      </button>
      <button className="guest-show-results" type="button" onClick={close}>
        Show results
      </button>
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
