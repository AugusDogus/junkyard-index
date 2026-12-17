import type { SearchUrl } from "@junkyard-index/search/url";

const types = [
  ["self_service", "Self-service"],
  ["full_service", "Full-service"],
] as const;

export function YardTypeFilter({
  search,
  update,
}: {
  search: SearchUrl;
  update(value: SearchUrl): void;
}) {
  const selected = search.yardTypes ?? ["self_service"];

  return (
    <fieldset>
      <legend>Yard type</legend>
      <div className="guest-segmented" role="group" aria-label="Yard type">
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
  );
}
