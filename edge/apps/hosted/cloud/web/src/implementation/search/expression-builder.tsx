import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@junkyard-index/marketing/ui/select";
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
  drivetrain: "Drivetrain",
  transmission: "Transmission",
  engine: "Engine",
  trim: "Trim",
};

const COMPARISONS: Record<Comparison, string> = {
  is: "is",
  not: "is not",
  "<": "before",
  "<=": "at or before",
  ">": "after",
  ">=": "at or after",
};

const FIELD_ITEMS = FIELDS.map((field) => ({ value: field, label: LABELS[field] }));

const OPERATOR_ITEMS = [
  { value: "AND", label: "all" },
  { value: "OR", label: "any" },
];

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
  portalContainer,
}: {
  initial?: Condition;
  onApply(value: Condition): void;
  onCancel(): void;
  setPending: Pending;
  portalContainer?: HTMLElement | null | undefined;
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
    drivetrain: "drivetrains",
    transmission: "transmissions",
    engine: "engines",
    trim: "trims",
  } as const;

  const suggestions =
    condition.field === "yardType"
      ? ["self_service", "full_service"]
      : condition.field === "year" || condition.field === "text" || !AsyncResult.isSuccess(options)
        ? []
        : options.value[fields[condition.field]];

  const valid =
    condition.value.trim().length > 0 && parseExpression(serializeExpression(condition)).success;

  const comparisonItems = Object.entries(COMPARISONS)
    .filter(
      ([key]) =>
        condition.field === "year" ||
        key === "is" ||
        (key === "not" && condition.field !== "yardType"),
    )
    .map(([value, label]) => ({ value, label }));

  return (
    <fieldset className="paid-condition">
      <legend>{initial.value ? "Edit condition" : "New condition"}</legend>
      <label>
        Field{" "}
        <Select
          items={FIELD_ITEMS}
          value={condition.field}
          onValueChange={(value) => {
            const field = FIELDS.find((item) => item === value);

            if (field) setCondition({ ...EMPTY, field });
          }}
        >
          <SelectTrigger aria-label="Field" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="start" container={portalContainer}>
            <SelectGroup>
              {FIELD_ITEMS.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </label>
      <label>
        Match{" "}
        <Select
          items={comparisonItems}
          value={condition.comparison}
          onValueChange={(value) => {
            const choice = Object.keys(COMPARISONS).find((key): key is Comparison => key === value);

            if (choice) setCondition({ ...condition, comparison: choice });
          }}
        >
          <SelectTrigger aria-label="Match" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="start" container={portalContainer}>
            <SelectGroup>
              {comparisonItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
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
      <div className="guest-dialog-actions">
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          className="guest-btn-primary"
          disabled={!valid}
          onClick={() => onApply({ ...condition, value: condition.value.trim() })}
        >
          Apply condition
        </button>
      </div>
    </fieldset>
  );
}

export function ExpressionBuilder({
  expression,
  onChange,
  nested = false,
  pending,
  setPending,
  portalContainer,
}: {
  expression: Expression;
  onChange: (value: Expression) => void;
  nested?: boolean;
  pending: number;
  setPending: Pending;
  portalContainer?: HTMLElement | null | undefined;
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
        <Select
          items={OPERATOR_ITEMS}
          disabled={pending > 0}
          value={group.operator}
          onValueChange={(value) =>
            onChange({
              ...group,
              operator: value === "OR" ? "OR" : "AND",
            })
          }
        >
          <SelectTrigger aria-label={nested ? "Group matching" : "Search matching"} size="sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="start" container={portalContainer}>
            <SelectGroup>
              {OPERATOR_ITEMS.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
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
                portalContainer={portalContainer}
                onChange={(value) => replace(index, value)}
              />
            ) : editing === index ? (
              <ConditionForm
                setPending={setPending}
                initial={node}
                portalContainer={portalContainer}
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
          portalContainer={portalContainer}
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
