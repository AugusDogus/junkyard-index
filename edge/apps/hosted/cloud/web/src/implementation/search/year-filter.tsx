import type { SearchUrl } from "@junkyard-index/search/url";
import { useEffect, useRef, useState } from "react";

export function YearFilter({
  search,
  update,
}: {
  search: SearchUrl;
  update(next: SearchUrl): void;
}) {
  const min = 1900;
  const max = new Date().getUTCFullYear() + 1;
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState(search.minYear ?? min);
  const [to, setTo] = useState(search.maxYear ?? max);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setFrom(search.minYear ?? min);
    setTo(search.maxYear ?? max);

    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, [min, max, search.minYear, search.maxYear]);

  function setBounds(first: number, last: number) {
    if (timer.current !== null) clearTimeout(timer.current);
    setFrom(first);
    setTo(last);
    timer.current = setTimeout(() => {
      const next = { ...search };

      if (first > min) next.minYear = first;
      else delete next.minYear;

      if (last < max) next.maxYear = last;
      else delete next.maxYear;
      update(next);
    }, 300);
  }

  return (
    <div>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        Year
      </button>
      {open && (
        <fieldset>
          <legend>Year range</legend>
          <label>
            From {from}{" "}
            <input
              type="range"
              aria-label="Minimum year"
              aria-valuenow={from}
              min={min}
              max={max}
              value={from}
              onChange={(event) => setBounds(Math.min(Number(event.target.value), to), to)}
            />
          </label>
          <label>
            To {to}{" "}
            <input
              type="range"
              aria-label="Maximum year"
              aria-valuenow={to}
              min={min}
              max={max}
              value={to}
              onChange={(event) => setBounds(from, Math.max(Number(event.target.value), from))}
            />
          </label>
        </fieldset>
      )}
    </div>
  );
}
