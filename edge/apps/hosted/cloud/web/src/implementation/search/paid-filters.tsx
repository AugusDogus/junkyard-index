import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { IngestionSource, sourceDisplayNames } from "@junkyard-index/inventory/source";
import type { SearchFilterOptions } from "@junkyard-index/search/filter-options";
import type { SearchUrl } from "@junkyard-index/search/url";
import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { ChevronDown, Plus, Search, X } from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";
import { useAnchoredPopover, type FilterLayout } from "./filter-popover.ts";
import { paidFilterOptions } from "./paid-filter-options.ts";

const labels = {
  makes: "Make",
  drivetrains: "Drivetrain",
  transmissions: "Transmission",
  engines: "Engine",
  trims: "Trim",
  states: "State",
  yards: "Salvage yard",
  colors: "Color",
  sources: "Inventory sources",
} as const;

const sourceLabels = {
  ...sourceDisplayNames,
  pyp: "Pick Your Part (PYP)",
  upullitne: "U Pull-It (NE/IA)",
  pickers: "Pickers Texarkana",
  row52: "Row52 / Pick-n-Pull",
};

const sections = [
  "makes",
  "drivetrains",
  "transmissions",
  "engines",
  "trims",
  "states",
  "yards",
  "colors",
  "sources",
] as const;

type Facet = (typeof sections)[number];

const placeholders = {
  makes: "Search makes",
  drivetrains: "Search drivetrains",
  transmissions: "Search transmissions",
  engines: "Search engines",
  trims: "Search or type any trim",
  colors: "Search colors",
  states: "Search states",
  yards: "Search yards",
  sources: "Search inventory sources",
} as const;

function valueName(facet: Facet, value: string) {
  return facet === "sources" && Schema.is(IngestionSource)(value) ? sourceLabels[value] : value;
}

function FacetChoices({
  facet,
  options,
  selected,
  toggle,
  clear,
  allowCustom,
  autoFocus,
}: {
  facet: Facet;
  options: readonly string[];
  selected: readonly string[];
  toggle(value: string): void;
  clear(): void;
  allowCustom: boolean;
  autoFocus: boolean;
}) {
  const [text, setText] = useState("");
  const id = useId();

  // Hidden providers still count in a saved URL, but are never added to the menu.
  const values = facet === "sources" ? options : [...new Set([...selected, ...options])];

  const visibleSources =
    facet === "sources" ? selected.filter((value) => options.includes(value)) : selected;

  const query = text.trim().toLowerCase();
  const matching = values.filter((value) => valueName(facet, value).toLowerCase().includes(query));
  const count = visibleSources.length;

  return (
    <fieldset className="paid-facet-choices">
      <legend className="guest-sr">{labels[facet]}</legend>
      <div className="paid-facet-search">
        <Search aria-hidden="true" />
        <label htmlFor={id} className="guest-sr">
          {placeholders[facet]}
        </label>
        <input
          id={id}
          type="search"
          autoCorrect="off"
          autoCapitalize="none"
          autoComplete="off"
          // The desktop popover opens from a deliberate click; mobile drawers keep the keyboard down.
          autoFocus={autoFocus}
          placeholder={placeholders[facet]}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        {text && (
          <button
            type="button"
            className="paid-facet-search-clear"
            aria-label={"Clear " + placeholders[facet].toLowerCase()}
            onClick={() => setText("")}
          >
            <X aria-hidden="true" />
          </button>
        )}
      </div>
      {allowCustom &&
        facet !== "sources" &&
        query &&
        !values.some((value) => value.toLowerCase() === query) && (
          <button
            type="button"
            className="paid-facet-add"
            onClick={() => {
              toggle(text.trim());
              setText("");
            }}
          >
            <Plus aria-hidden="true" />
            Add “{text.trim()}”
          </button>
        )}
      <div className="paid-facet-list">
        {matching.map((value) => (
          <label key={value}>
            <input
              type="checkbox"
              checked={
                facet === "sources"
                  ? visibleSources.length === 0 || visibleSources.includes(value)
                  : selected.includes(value)
              }
              onChange={() => toggle(value)}
            />
            <span>{valueName(facet, value)}</span>
          </label>
        ))}
        {!matching.length && <p role="status">No matches</p>}
      </div>
      <div className="paid-facet-footer">
        <span>{facet === "sources" && count === 0 ? "All sources" : `${count} selected`}</span>
        {facet === "yards" && <a href="/request-yard">Request a missing yard</a>}
        <button type="button" disabled={count === 0} onClick={clear}>
          {facet === "sources" ? "Select all" : "Clear"}
        </button>
      </div>
    </fieldset>
  );
}

/** A facet's trigger, plus its anchored popover when the desktop panel has it open. */
function FacetAnchor({
  facet,
  selected,
  open,
  layout,
  controls,
  toggle,
  close,
  children,
}: {
  facet: Facet;
  selected: readonly string[];
  open: boolean;
  layout: FilterLayout;
  controls: string;
  toggle(): void;
  close(): void;
  children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useAnchoredPopover({ enabled: open && layout === "panel", root, popover, trigger, close });
  const [first] = selected;

  return (
    <div className="filter-anchor" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="filter-trigger"
        data-active={selected.length > 0 || undefined}
        aria-expanded={open}
        aria-controls={open ? controls : undefined}
        onClick={toggle}
      >
        <span className="filter-trigger-label">{labels[facet]}</span>
        {first !== undefined && (
          <>
            <span className="guest-sr">: </span>
            <span className="filter-trigger-value">
              {selected.length === 1 ? valueName(facet, first) : selected.length}
            </span>
          </>
        )}
        <ChevronDown aria-hidden="true" />
      </button>
      {open && layout === "panel" && (
        <div className="filter-popover paid-facet-popover" id={controls} ref={popover}>
          {children}
        </div>
      )}
    </div>
  );
}

function selectedTags(search: SearchUrl, facet: Facet) {
  return search.facets?.[facet] ?? [];
}

export function PaidFilters({
  search,
  update,
  layout,
  disabled,
  allowCustom = false,
}: {
  search: SearchUrl;
  update(value: SearchUrl): void;
  layout: FilterLayout;
  disabled: boolean;
  allowCustom?: boolean;
}) {
  const options = useAtomValue(paidFilterOptions);
  const retry = useAtomRefresh(paidFilterOptions);
  const [open, setOpen] = useState<Facet | null>(null);

  const [added, setAdded] = useState<readonly Facet[]>(() =>
    sections.filter((facet) => selectedTags(search, facet).length),
  );

  const [choosing, setChoosing] = useState(false);
  const id = useId();

  function toggle(facet: keyof SearchFilterOptions, value: string) {
    const selected = selectedTags(search, facet);

    if (facet === "sources" && AsyncResult.isSuccess(options)) {
      const available = options.value.sources;
      const shown = available.filter((item) => selected.includes(item));
      const scope = shown.length ? shown : available;
      const remaining = scope.filter((item) => item !== value);

      if (remaining.length !== scope.length && remaining.length === 0) return;
      const sources = remaining.length === scope.length ? [...scope, value] : remaining;
      update({
        ...search,
        facets: { ...search.facets, sources: sources.length === available.length ? [] : sources },
      });

      return;
    }

    const next = selected.includes(value)
      ? selected.filter((item) => item !== value)
      : [...selected, value];

    update({ ...search, facets: { ...search.facets, [facet]: next } });
  }

  const visible =
    layout === "sheet"
      ? sections.filter((facet) => added.includes(facet) || selectedTags(search, facet).length)
      : sections;

  const unused = sections.filter((facet) => !visible.includes(facet));

  const body = open && (
    <>
      {AsyncResult.isInitial(options) && (
        <p className="paid-facet-status" role="status">
          Loading filter suggestions…
        </p>
      )}
      {AsyncResult.isFailure(options) && (
        <div className="paid-facet-status" role="alert">
          <p>Filter suggestions could not load. Your selections are preserved.</p>
          <button type="button" onClick={retry}>
            Retry loading filters
          </button>
        </div>
      )}
      {AsyncResult.isSuccess(options) && (
        <FacetChoices
          allowCustom={allowCustom || open === "trims"}
          autoFocus={layout === "panel"}
          key={open}
          facet={open}
          options={options.value[open]}
          selected={selectedTags(search, open)}
          toggle={(value) => toggle(open, value)}
          clear={() => update({ ...search, facets: { ...search.facets, [open]: [] } })}
        />
      )}
    </>
  );

  return (
    <fieldset disabled={disabled} className="paid-filters">
      <legend>Refine inventory</legend>
      <div className="paid-filter-buttons">
        {visible.map((facet) => {
          const selected = selectedTags(search, facet);

          const sources: readonly string[] | null =
            facet === "sources" && AsyncResult.isSuccess(options) ? options.value.sources : null;

          // Hidden providers still count in a saved URL, but the trigger summarizes the menu.
          const shown = sources ? selected.filter((value) => sources.includes(value)) : selected;

          return (
            <FacetAnchor
              key={facet}
              facet={facet}
              selected={shown}
              open={open === facet}
              layout={layout}
              controls={id + facet}
              toggle={() => setOpen(open === facet ? null : facet)}
              close={() => setOpen(null)}
            >
              {open === facet && body}
            </FacetAnchor>
          );
        })}
        {layout === "sheet" && unused.length > 0 && (
          <button
            type="button"
            className="paid-filter-add"
            aria-expanded={choosing}
            onClick={() => setChoosing(!choosing)}
          >
            <Plus aria-hidden="true" />
            Add filter
          </button>
        )}
      </div>
      {layout === "sheet" && choosing && unused.length > 0 && (
        <div className="paid-filter-choices" aria-label="Available filters" role="group">
          {unused.map((facet) => (
            <button
              type="button"
              key={facet}
              onClick={() => {
                setAdded([...added, facet]);
                setOpen(facet);
                setChoosing(false);
              }}
            >
              {labels[facet]}
            </button>
          ))}
        </div>
      )}
      {layout !== "panel" && open && (
        <div className="filter-drawer" id={id + open}>
          {body}
        </div>
      )}
    </fieldset>
  );
}
