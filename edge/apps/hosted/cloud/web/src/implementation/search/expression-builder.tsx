import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useId, useState, type Dispatch, type SetStateAction } from "react";
import {
  FIELDS,
  type Field,
  type Condition,
  type Expression,
  type Comparison,
  serializeExpression,
  parseExpression,
} from "@junkyard-index/search/expression";
import { paidFilterOptions } from "./paid-filter-options.ts";

const LABELS: Record<Field, string> = {
  text: "Word or phrase",
  make: "Make",
  year: "Year",
  color: "Color",
  state: "State",
  yard: "Salvage yard",
  source: "Inventory source",
  yardType: "Yard type",
};

const COMPARISONS: Record<Comparison, string> = {
  is: "is",
  not: "is not",
  "<": "before",
  "<=": "at or before",
  ">": "after",
  ">=": "at or after",
};

const EMPTY: Condition = {
  kind: "condition",
  field: "make",
  comparison: "is",
  value: "",
};

type Pending = Dispatch<SetStateAction<number>>;

function ConditionForm({
  initial = EMPTY,
  onApply,
  onCancel,
  setPending,
}: {
  initial?: Condition;
  onApply(value: Condition): void;
  onCancel(): void;
  setPending: Pending;
}) {
  const [condition, setCondition] = useState(initial);
  const options = useAtomValue(paidFilterOptions);
  const id = useId();
  useEffect(() => {
    setPending((count) => count + 1);

    return () => setPending((count) => count - 1);
  }, [setPending]);

  const fields = {
    make: "makes",
    color: "colors",
    state: "states",
    yard: "yards",
    source: "sources",
  } as const;

  const suggestions =
    condition.field === "yardType"
      ? ["self_service", "full_service"]
      : condition.field === "year" || condition.field === "text" || !AsyncResult.isSuccess(options)
        ? []
        : options.value[fields[condition.field]];

  const valid =
    condition.value.trim().length > 0 && parseExpression(serializeExpression(condition)).success;

  return (
    <fieldset className="paid-condition">
      <legend>{initial.value ? "Edit condition" : "New condition"}</legend>
      <label>
        Field{" "}
        <select
          value={condition.field}
          onChange={(event) => {
            const field = FIELDS.find((item) => item === event.target.value);

            if (field) setCondition({ ...EMPTY, field });
          }}
        >
          {FIELDS.map((field) => (
            <option key={field} value={field}>
              {LABELS[field]}
            </option>
          ))}
        </select>
      </label>
      <label>
        Match{" "}
        <select
          value={condition.comparison}
          onChange={(event) => {
            const choice = Object.keys(COMPARISONS).find(
              (key): key is Comparison => key === event.target.value,
            );

            if (choice) setCondition({ ...condition, comparison: choice });
          }}
        >
          {Object.entries(COMPARISONS)
            .filter(
              ([key]) =>
                condition.field === "year" ||
                key === "is" ||
                (key === "not" && condition.field !== "yardType"),
            )
            .map(([key, name]) => (
              <option key={key} value={key}>
                {name}
              </option>
            ))}
        </select>
      </label>
      <label>
        {LABELS[condition.field]}{" "}
        <input
          value={condition.value}
          list={id}
          type={condition.field === "year" ? "number" : "text"}
          onChange={(event) => setCondition({ ...condition, value: event.target.value })}
        />
      </label>
      <datalist id={id}>
        {suggestions.map((value) => (
          <option key={value} value={value} />
        ))}
      </datalist>
      <p>Apply or cancel this condition before saving or switching modes.</p>
      <button
        type="button"
        disabled={!valid}
        onClick={() => onApply({ ...condition, value: condition.value.trim() })}
      >
        Apply condition
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
    </fieldset>
  );
}

export function ExpressionBuilder({
  expression,
  onChange,
  nested = false,
  pending,
  setPending,
}: {
  expression: Expression;
  onChange: (value: Expression) => void;
  nested?: boolean;
  pending: number;
  setPending: Pending;
}) {
  const group =
    expression.kind === "group"
      ? expression
      : ({
          kind: "group",
          operator: "AND",
          children: [expression],
        } satisfies Expression);

  const [editing, setEditing] = useState<number | "new" | "group" | null>(null);

  const replace = (index: number, node: Expression) =>
    onChange({
      ...group,
      children: group.children.map((child, i) => (i === index ? node : child)),
    });

  return (
    <section
      className={`se-builder-group${nested ? " se-builder-nested" : ""}`}
      aria-label={nested ? "Condition group" : "Search builder"}
    >
      <label className="se-group-match">
        Match
        <select
          aria-label={nested ? "Group matching" : "Search matching"}
          disabled={pending > 0}
          value={group.operator}
          onChange={(event) =>
            onChange({
              ...group,
              operator: event.target.value === "OR" ? "OR" : "AND",
            })
          }
        >
          <option value="AND">all</option>
          <option value="OR">any</option>
        </select>
        of these conditions
      </label>
      <div className="se-builder-conditions">
        {group.children.map((node, index) => (
          <div className="se-builder-node" key={index}>
            {node.kind === "group" ? (
              <ExpressionBuilder
                pending={pending}
                setPending={setPending}
                expression={node}
                nested
                onChange={(value) => replace(index, value)}
              />
            ) : editing === index ? (
              <ConditionForm
                setPending={setPending}
                initial={node}
                onApply={(value) => {
                  replace(index, value);
                  setEditing(null);
                }}
                onCancel={() => setEditing(null)}
              />
            ) : (
              <button
                type="button"
                className="se-condition-summary"
                disabled={pending > 0}
                aria-label={`Edit condition ${index + 1}: ${LABELS[node.field]} ${COMPARISONS[node.comparison]} ${node.value}`}
                onClick={() => setEditing(index)}
              >
                <span>
                  {LABELS[node.field]} <small>{COMPARISONS[node.comparison]}</small>
                </span>
                <strong>{node.value}</strong>
              </button>
            )}
            <button
              type="button"
              className="se-icon"
              aria-label={`Remove condition ${index + 1}`}
              disabled={pending > 0}
              onClick={() => {
                onChange({
                  ...group,
                  children: group.children.filter((_, i) => i !== index),
                });
                setEditing(null);
              }}
            >
              ×
            </button>
          </div>
        ))}
      </div>
      {(editing === "new" || editing === "group") && (
        <ConditionForm
          setPending={setPending}
          onCancel={() => setEditing(null)}
          onApply={(value) => {
            onChange({
              ...group,
              children: [
                ...group.children,
                editing === "group" ? { kind: "group", operator: "OR", children: [value] } : value,
              ],
            });
            setEditing(null);
          }}
        />
      )}
      {editing === null && (
        <div className="se-builder-actions">
          <button
            type="button"
            className="se-text-button"
            disabled={pending > 0}
            onClick={() => setEditing("new")}
          >
            Add condition
          </button>
          <button
            type="button"
            className="se-text-button"
            disabled={pending > 0}
            onClick={() => setEditing("group")}
          >
            Add group
          </button>
        </div>
      )}
    </section>
  );
}
