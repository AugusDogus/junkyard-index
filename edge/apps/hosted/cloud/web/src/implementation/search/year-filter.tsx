import type { SearchUrl } from "@junkyard-index/search/url";
import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

const earliest = 1900;

type Bound = "minYear" | "maxYear";

/**
 * Reads a typed year. Empty text clears the bound, four digits clamp into range, and anything
 * shorter is incomplete, so the caller keeps the last committed value.
 */
function parseYear(text: string, latest: number): number | null | "incomplete" {
  if (text === "") return null;

  if (text.length < 4) return "incomplete";

  return Math.min(Math.max(Number(text), earliest), latest);
}

function YearInput({
  label,
  placeholder,
  text,
  edit,
  commit,
}: {
  label: string;
  placeholder: number;
  text: string;
  edit(text: string): void;
  commit(): void;
}) {
  return (
    <input
      type="text"
      inputMode="numeric"
      autoComplete="off"
      maxLength={4}
      aria-label={label}
      placeholder={String(placeholder)}
      value={text}
      onChange={(event) => edit(event.target.value.replace(/\D/gu, ""))}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        commit();
      }}
    />
  );
}

/**
 * Inline "from – to" year range. Typing a full year updates the URL after 300ms; Enter and blur
 * commit at once. A bound that crosses the other pushes it along instead of inverting the range.
 */
export function YearFilter({
  search,
  update,
}: {
  search: SearchUrl;
  update(next: SearchUrl): void;
}) {
  const latest = new Date().getUTCFullYear() + 1;
  const [from, setFrom] = useState(search.minYear?.toString() ?? "");
  const [to, setTo] = useState(search.maxYear?.toString() ?? "");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => setFrom(search.minYear?.toString() ?? ""), [search.minYear]);
  useEffect(() => setTo(search.maxYear?.toString() ?? ""), [search.maxYear]);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  function commit(bound: Bound, text: string) {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    const year = parseYear(text, latest);
    const committed = search[bound]?.toString() ?? "";

    if (year === "incomplete") {
      (bound === "minYear" ? setFrom : setTo)(committed);

      return;
    }

    const next = { ...search };
    const unbounded = year === null || year === (bound === "minYear" ? earliest : latest);

    if (unbounded) delete next[bound];
    else next[bound] = year;

    if (next.minYear !== undefined && next.maxYear !== undefined && next.minYear > next.maxYear) {
      if (bound === "minYear") next.maxYear = next.minYear;
      else next.minYear = next.maxYear;
    }

    setFrom(next.minYear?.toString() ?? "");
    setTo(next.maxYear?.toString() ?? "");

    if (next.minYear !== search.minYear || next.maxYear !== search.maxYear) update(next);
  }

  function edit(bound: Bound, text: string) {
    (bound === "minYear" ? setFrom : setTo)(text);

    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;

    if (text.length === 0 || text.length === 4)
      timer.current = setTimeout(() => commit(bound, text), 300);
  }

  function clear() {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    setFrom("");
    setTo("");
    const next = { ...search };
    delete next.minYear;
    delete next.maxYear;
    update(next);
  }

  const active = search.minYear !== undefined || search.maxYear !== undefined;

  return (
    <fieldset className="year-filter">
      <legend>Year</legend>
      <div className="year-inline" data-active={active || undefined}>
        <YearInput
          label="Minimum year"
          placeholder={earliest}
          text={from}
          edit={(text) => edit("minYear", text)}
          commit={() => commit("minYear", from)}
        />
        <span aria-hidden="true">–</span>
        <YearInput
          label="Maximum year"
          placeholder={latest}
          text={to}
          edit={(text) => edit("maxYear", text)}
          commit={() => commit("maxYear", to)}
        />
        {active && (
          <button
            type="button"
            className="year-inline-clear"
            aria-label="Clear year range"
            onClick={clear}
          >
            <X aria-hidden="true" />
          </button>
        )}
      </div>
    </fieldset>
  );
}
