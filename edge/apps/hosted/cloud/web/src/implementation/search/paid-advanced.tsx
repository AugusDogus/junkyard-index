import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@junkyard-index/marketing/ui/select";
import { basicCriteria, editorExpression } from "@junkyard-index/search/editor-criteria";
import { YardTypeFilter } from "./yard-type-filter.tsx";
import { parseExpression, serializeExpression } from "@junkyard-index/search/expression";
import type { SearchUrl } from "@junkyard-index/search/url";
import { alertVinGroups } from "@junkyard-index/search/vin-pattern";
import { useState } from "react";
import { ExpressionBuilder } from "./expression-builder.tsx";
import { PaidFilters } from "./paid-filters.tsx";
import { YearFilter } from "./year-filter.tsx";
import { sorts } from "./sort-options.ts";

type Mode = "Basic search" | "Advanced search" | "VIN search";

const modes: readonly Mode[] = ["Basic search", "Advanced search", "VIN search"];

const arrivalItems = [
  { value: "", label: "Any arrival date" },
  { value: "24h", label: "Last 24 hours" },
  { value: "48h", label: "Last 48 hours" },
  { value: "7d", label: "Last 7 days" },
];

const sortItems = sorts.map(([value, label]) => ({ value, label }));

export function PaidAdvanced({
  search,
  update,
  close,
  submitLabel = "Search inventory",
}: {
  search: SearchUrl;
  update(value: SearchUrl): void;
  submitLabel?: string;
  close(): void;
}) {
  const latest = new Date().getUTCFullYear() + 1;
  const initial = search.query ?? "";
  const initialVin = !search.expression && Boolean(alertVinGroups(initial));

  const [mode, setMode] = useState<Mode>(
    search.expression ? "Advanced search" : initialVin ? "VIN search" : "Basic search",
  );

  const [basic, setBasic] = useState(initialVin || search.expression ? "" : initial);
  const [vin, setVin] = useState(initialVin ? initial : "");
  const [keywords, setKeywords] = useState(search);
  const [vinScope, setVinScope] = useState<SearchUrl | null>(initialVin ? search : null);
  const draft = mode === "VIN search" && vinScope ? vinScope : keywords;
  const setDraft = mode === "VIN search" ? setVinScope : setKeywords;

  const [expression, setExpression] = useState(() =>
    editorExpression(search, initialVin ? "" : initial, latest),
  );

  const [tree, setTree] = useState(() => parseExpression(expression));
  const [builder, setBuilder] = useState(false);
  const [pending, setPending] = useState(0);
  const [error, setError] = useState("");
  const [portalContainer, setPortalContainer] = useState<HTMLElement | null>(null);
  const parsed = parseExpression(expression);

  const transferable = parsed.success ? basicCriteria(parsed.value, keywords, latest) : null;

  function editText(value: string) {
    setExpression(value);
    setTree(parseExpression(value));
    setError("");
  }

  function changeMode(next: Mode) {
    if (mode === next) return;
    let carried = transferable;

    if (mode === "Basic search") {
      const terms = editorExpression({ ...keywords, expression: false }, basic, latest);
      editText(terms);
      const parsedTerms = parseExpression(terms);
      carried = parsedTerms.success ? basicCriteria(parsedTerms.value, keywords, latest) : null;
    }

    if (next === "Basic search" && carried) {
      setBasic(carried.query ?? "");
      setKeywords(carried);
    }

    if (next === "VIN search") {
      const initialScope =
        vinScope ??
        carried ??
        basicCriteria({ kind: "group", operator: "AND", children: [] }, draft, latest) ??
        draft;

      const scope = { ...initialScope };

      if (draft.sort) scope.sort = draft.sort;
      else delete scope.sort;
      setVinScope(scope);
    } else if (mode === "VIN search") {
      const scope = { ...(next === "Basic search" && carried ? carried : keywords) };

      if (draft.sort) scope.sort = draft.sort;
      else delete scope.sort;
      setKeywords(scope);
    }

    setError("");
    setMode(next);
  }

  function submit() {
    if (pending) {
      setError("Apply or cancel the condition you are editing before searching.");

      return;
    }

    if (mode === "Advanced search" && !parsed.success) {
      setError(parsed.error);

      return;
    }

    if (mode === "VIN search" && !alertVinGroups(vin)) {
      setError("Supply a 17-position VIN pattern with at least one fixed position.");

      return;
    }

    const next = { ...draft };

    const values = { "Basic search": basic, "VIN search": vin, "Advanced search": expression };
    const query = values[mode].trim();

    if (query) next.query = query;
    else delete next.query;

    if (mode === "Advanced search") {
      next.expression = true;
      next.yardTypes = [];
      delete next.facets;
      delete next.minYear;
      delete next.maxYear;
    } else delete next.expression;
    update(next);
    close();
  }

  return (
    <form
      ref={(node) => setPortalContainer(node?.closest("dialog") ?? null)}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      className="paid-advanced"
    >
      <h2 id="advanced-search-title">Advanced search</h2>
      <p>Describe the vehicle you want to find. You can save the search for future arrivals.</p>
      <div role="group" aria-label="Search mode">
        {modes.map((value) => (
          <button
            type="button"
            key={value}
            aria-pressed={value === mode}
            disabled={pending > 0 || (value === "Basic search" && mode !== value && !transferable)}
            onClick={() => changeMode(value)}
          >
            {value}
          </button>
        ))}
      </div>
      {mode === "Advanced search" ? (
        <>
          <button
            type="button"
            disabled={pending > 0 || (!parsed.success && !builder)}
            aria-expanded={builder}
            onClick={() => setBuilder(!builder)}
          >
            Search builder
          </button>
          {builder && tree.success && (
            <ExpressionBuilder
              expression={tree.value}
              onChange={(node) => {
                setTree({ success: true, value: node });
                setExpression(serializeExpression(node));
                setError("");
              }}
              pending={pending}
              setPending={setPending}
              portalContainer={portalContainer}
            />
          )}
          <label>
            Search expression{" "}
            <textarea
              value={expression}
              disabled={pending > 0}
              onChange={(event) => editText(event.target.value)}
              spellCheck={false}
            />
          </label>
          <details>
            <summary>Syntax help</summary>
            <p>
              AND requires both conditions. OR accepts either. Use !diesel to exclude a word and
              "crew cab" for an exact phrase.
            </p>
            <p>
              Use fields such as make:Volvo, year:&lt;2000, color:Red, state:Texas, yard:"U Pull-It
              Omaha", source:pyp, and yardType:self_service. Parentheses group alternatives.
            </p>
          </details>
        </>
      ) : (
        <>
          {mode === "VIN search" ? (
            <label>
              VIN pattern{" "}
              <input
                value={vin}
                onChange={(event) => setVin(event.target.value)}
                placeholder="YV4C*85**********"
                autoCapitalize="characters"
                spellCheck={false}
              />
            </label>
          ) : (
            <label>
              Search terms{" "}
              <input
                value={basic}
                onChange={(event) => {
                  const text = event.target.value;
                  setBasic(text);

                  if (/\b\w+:|\b(?:AND|OR)\b|[()"]|(?:^|\s)[!-]\S/u.test(text)) {
                    editText(editorExpression({ ...draft, expression: true }, text, latest));
                    setMode("Advanced search");
                  }
                }}
                placeholder="Make, model, or keywords"
              />
            </label>
          )}
          {mode === "VIN search" && (
            <p>
              Use all 17 positions, with * for unknown characters. Your keyword or advanced search
              is kept when you switch back.
            </p>
          )}
          <YardTypeFilter search={draft} update={setDraft} />
          <YearFilter search={draft} update={setDraft} />
          <PaidFilters
            search={draft}
            update={setDraft}
            layout="dialog"
            disabled={false}
            allowCustom
          />
        </>
      )}
      <label>
        Arrival window{" "}
        <Select
          items={arrivalItems}
          value={draft.arrivalWindow ?? ""}
          onValueChange={(value) => {
            const next = { ...draft };

            if (value === "24h" || value === "48h" || value === "7d") next.arrivalWindow = value;
            else delete next.arrivalWindow;
            setDraft(next);
          }}
        >
          <SelectTrigger aria-label="Arrival window" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="start" container={portalContainer}>
            <SelectGroup>
              {arrivalItems.map((item) => (
                <SelectItem key={item.value || "any"} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </label>
      {draft.radius && (
        <p>
          Within {draft.radius} miles{" "}
          <button
            type="button"
            onClick={() => {
              const next = { ...draft };
              delete next.radius;
              delete next.area;
              setDraft(next);
            }}
          >
            Remove radius
          </button>
        </p>
      )}
      <label>
        Sort by{" "}
        <Select
          items={sortItems}
          value={draft.sort ?? "newest"}
          onValueChange={(value) => {
            if (!value) return;
            const next = { ...draft };

            if (value === "newest") delete next.sort;
            else next.sort = value;
            setDraft(next);
          }}
        >
          <SelectTrigger aria-label="Sort by" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="start" container={portalContainer}>
            <SelectGroup>
              {sortItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </label>
      {error && <p role="alert">{error}</p>}
      <div className="guest-dialog-actions">
        <button type="button" onClick={close}>
          Cancel
        </button>
        <button type="submit">{submitLabel}</button>
      </div>
    </form>
  );
}
