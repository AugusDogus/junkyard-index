import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { IngestionSource, sourceDisplayNames } from "@junkyard-index/inventory/source";
import type { SearchFilterOptions } from "@junkyard-index/search/filter-options";
import type { SearchUrl } from "@junkyard-index/search/url";
import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { useId, useState } from "react";
import { paidFilterOptions } from "./paid-filter-options.ts";

const labels = {
  makes: "Make",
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

const sections = ["makes", "states", "yards", "colors", "sources"] as const;

type Facet = (typeof sections)[number];

const placeholders = {
  makes: "Search makes",
  colors: "Search colors",
  states: "Search states",
  yards: "Search yards",
  sources: "Search inventory sources",
} as const;

function FacetChoices({
  facet,
  options,
  selected,
  toggle,
  allowCustom,
}: {
  facet: Facet;
  options: readonly string[];
  selected: readonly string[];
  toggle(value: string): void;
  allowCustom: boolean;
}) {
  const [text, setText] = useState("");
  const id = useId();

  const name = (value: string) =>
    facet === "sources" && Schema.is(IngestionSource)(value) ? sourceLabels[value] : value;

  // Hidden providers still count in a saved URL, but are never added to the menu.
  const values = facet === "sources" ? options : [...new Set([...selected, ...options])];

  const visibleSources =
    facet === "sources" ? selected.filter((value) => options.includes(value)) : selected;

  const query = text.trim().toLowerCase();
  const matching = values.filter((value) => name(value).toLowerCase().includes(query));

  return (
    <fieldset className="paid-facet-choices">
      <legend className="guest-sr">{labels[facet]}</legend>
      <label htmlFor={id} className="guest-sr">
        {placeholders[facet]}
      </label>
      <input
        id={id}
        type="search"
        autoCorrect="off"
        autoCapitalize="none"
        placeholder={placeholders[facet]}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      {allowCustom &&
        facet !== "sources" &&
        query &&
        !values.some((value) => value.toLowerCase() === query) && (
          <button
            type="button"
            onClick={() => {
              toggle(text.trim());
              setText("");
            }}
          >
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
            {name(value)}
          </label>
        ))}
        {!matching.length && <p role="status">No matches</p>}
      </div>
      {facet === "yards" && <a href="/request-yard">Request a missing yard</a>}
    </fieldset>
  );
}

function selectedTags(search: SearchUrl, facet: Facet) {
  return search.facets?.[facet] ?? [];
}

export function PaidFilters({
  search,
  update,
  mobile,
  disabled,
  allowCustom = false,
}: {
  search: SearchUrl;
  update(value: SearchUrl): void;
  mobile: boolean;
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

  const visible = mobile
    ? sections.filter((facet) => added.includes(facet) || selectedTags(search, facet).length)
    : sections;

  const unused = sections.filter((facet) => !visible.includes(facet));

  return (
    <fieldset disabled={disabled} className="paid-filters">
      <legend className="guest-sr">Refine inventory</legend>
      <div className="paid-filter-buttons">
        {visible.map((facet) => {
          const selected = selectedTags(search, facet);
          const summary = selected.length === 1 ? selected[0] : selected.length;

          return (
            <button
              type="button"
              key={facet}
              aria-expanded={open === facet}
              aria-controls={id}
              onClick={() => setOpen(open === facet ? null : facet)}
            >
              {labels[facet]}
              {selected.length > 0 ? ": " + summary : ""}
            </button>
          );
        })}
      </div>
      {mobile && unused.length > 0 && (
        <>
          <button type="button" aria-expanded={choosing} onClick={() => setChoosing(!choosing)}>
            Add filter
          </button>
          {choosing && (
            <div aria-label="Available filters" role="group">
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
        </>
      )}
      <div id={id}>
        {open && (
          <>
            {AsyncResult.isInitial(options) && <p role="status">Loading filter suggestions…</p>}
            {AsyncResult.isFailure(options) && (
              <div role="alert">
                <p>Filter suggestions could not load. Your selections are preserved.</p>
                <button type="button" onClick={retry}>
                  Retry loading filters
                </button>
              </div>
            )}
            {AsyncResult.isSuccess(options) && (
              <FacetChoices
                allowCustom={allowCustom}
                key={open}
                facet={open}
                options={options.value[open]}
                selected={selectedTags(search, open)}
                toggle={(value) => toggle(open, value)}
              />
            )}
          </>
        )}
      </div>
    </fieldset>
  );
}
