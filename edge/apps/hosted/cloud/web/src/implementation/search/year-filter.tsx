import type { SearchUrl } from "@junkyard-index/search/url";
import { ChevronDown } from "lucide-react";
import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { useAnchoredPopover, type FilterLayout } from "./filter-popover.ts";

function yearSummary(from: number, to: number, min: number, max: number) {
  if (from > min && to < max) return from === to ? String(from) : `${from}–${to}`;

  if (from > min) return `${from} and newer`;

  if (to < max) return `${to} and older`;

  return "Any year";
}

function YearInput({
  label,
  value,
  min,
  max,
  commit,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  commit(year: number): void;
}) {
  const [text, setText] = useState(String(value));

  useEffect(() => setText(String(value)), [value]);

  function apply(raw: string) {
    const year = Number(raw);

    if (Number.isInteger(year) && year >= min && year <= max) commit(year);
    else setText(String(value));
  }

  return (
    <label>
      {label}
      <input
        type="text"
        inputMode="numeric"
        autoComplete="off"
        maxLength={4}
        value={text}
        onChange={(event) => {
          const next = event.target.value.replace(/\D/gu, "");
          setText(next);

          if (next.length === 4 && Number(next) >= min && Number(next) <= max) commit(Number(next));
        }}
        onBlur={() => apply(text)}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          apply(text);
        }}
      />
    </label>
  );
}

export function YearFilter({
  search,
  update,
  layout,
}: {
  search: SearchUrl;
  update(next: SearchUrl): void;
  layout: FilterLayout;
}) {
  const min = 1900;
  const max = new Date().getUTCFullYear() + 1;
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState(search.minYear ?? min);
  const [to, setTo] = useState(search.maxYear ?? max);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();

  useAnchoredPopover({
    enabled: open && layout === "panel",
    root,
    popover,
    trigger,
    close: () => setOpen(false),
  });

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

  const active = from > min || to < max;
  const summary = yearSummary(from, to, min, max);

  const track: CSSProperties & Record<"--from" | "--to", number> = {
    "--from": (from - min) / (max - min),
    "--to": (to - min) / (max - min),
  };

  const range = (
    <fieldset className="year-range" id={id}>
      <legend>Year range</legend>
      <button
        type="button"
        className="year-range-reset"
        disabled={!active}
        onClick={() => setBounds(min, max)}
      >
        Reset
      </button>
      <div className="year-range-inputs">
        <YearInput
          label="From"
          value={from}
          min={min}
          max={max}
          commit={(year) => setBounds(year, Math.max(year, to))}
        />
        <span aria-hidden="true">–</span>
        <YearInput
          label="To"
          value={to}
          min={min}
          max={max}
          commit={(year) => setBounds(Math.min(from, year), year)}
        />
      </div>
      <div className="year-slider" style={track}>
        <input
          type="range"
          aria-label="Minimum year"
          aria-valuenow={from}
          min={min}
          max={max}
          value={from}
          data-raised={from > (min + max) / 2 || undefined}
          onChange={(event) => setBounds(Math.min(Number(event.target.value), to), to)}
        />
        <input
          type="range"
          aria-label="Maximum year"
          aria-valuenow={to}
          min={min}
          max={max}
          value={to}
          onChange={(event) => setBounds(from, Math.max(Number(event.target.value), from))}
        />
      </div>
      <div className="year-range-scale" aria-hidden="true">
        <span>{min}</span>
        <span>{max}</span>
      </div>
    </fieldset>
  );

  return (
    <fieldset className="year-filter">
      <legend>Year</legend>
      <div className="filter-anchor" ref={root}>
        <button
          ref={trigger}
          type="button"
          className="filter-trigger"
          data-active={active || undefined}
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={() => setOpen(!open)}
        >
          <span className="filter-trigger-label">
            <span className="guest-sr">Year: </span>
            {summary}
          </span>
          <ChevronDown aria-hidden="true" />
        </button>
        {open &&
          (layout === "panel" ? (
            <div className="filter-popover year-popover" ref={popover}>
              {range}
            </div>
          ) : (
            <div className="filter-drawer">{range}</div>
          ))}
      </div>
    </fieldset>
  );
}
