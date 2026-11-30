import { Schema } from "effect";
import { inventoryHtmlAttribute } from "../inventory-html.ts";
import { attr, document, text } from "./html.ts";

const nativeId = Schema.String.check(Schema.isPattern(/^[1-9]\d{0,5}$/));
export const ChesterfieldQuery = Schema.Struct({ makeId: nativeId, modelId: nativeId });

export type ChesterfieldQuery = typeof ChesterfieldQuery.Type;

const year = Schema.String.check(Schema.isPattern(/^\d{4}$/));

export const ChesterfieldDirectory = Schema.Struct({
  lower: year,
  upper: year,
  makes: Schema.Array(
    Schema.Struct({ id: nativeId, label: Schema.NonEmptyString.check(Schema.isMaxLength(300)) }),
  ).check(
    Schema.isBetweenLength(1, 200),
    Schema.makeFilter((makes) => new Set(makes.map((m) => m.id)).size === makes.length),
  ),
}).check(
  Schema.makeFilter(
    ({ lower, upper }) =>
      Number(lower) >= 1886 && Number(upper) <= 2100 && Number(lower) < Number(upper),
  ),
);

export function parseChesterfieldForm(raw: string, expected?: ChesterfieldQuery) {
  const html = document(raw);

  const forms = [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form\s*>/gi)].filter(
    (match) => attr(match[1] ?? "", "id") === "basic-search-form",
  );

  const form = forms[0];

  if (forms.length !== 1 || !form?.[2] || attr(form[1] ?? "", "method")?.toLowerCase() !== "post")
    throw new Error("Chesterfield native POST form is missing or ambiguous");
  const formBody = form[2];

  const options = (id: string) => {
    const selects = [...formBody.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select\s*>/gi)].filter(
      (match) => attr(match[1] ?? "", "id") === id,
    );

    const body = selects[0]?.[2];

    if (selects.length !== 1 || !body) throw new Error("Missing Chesterfield selector " + id);

    const entries = [...body.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option\s*>/gi)].map(
      (match) => ({
        id: attr(match[1] ?? "", "value") ?? "",
        label: text(match[2] ?? ""),
        selected: inventoryHtmlAttribute(match[1] ?? "", "selected") !== null,
      }),
    );

    if (!entries.length || entries.some((e) => !/^\d{1,6}$/.test(e.id) || !e.label))
      throw new Error("Invalid Chesterfield native selector options");
    const unique = new Map<string, string>();

    for (const entry of entries) {
      if (unique.has(entry.id) && unique.get(entry.id) !== entry.label)
        throw new Error("Chesterfield selector repeats an ID with different labels");
      unique.set(entry.id, entry.label);
    }

    const selected = entries.filter((e) => e.selected);

    if (selected.length > 1) throw new Error("Ambiguous Chesterfield selection");

    return {
      entries: [...unique].flatMap(([id, label]) => (id === "0" ? [] : [{ id, label }])),
      selected: selected[0]?.id ?? entries[0]?.id,
    };
  };

  const makes = options("selected-make");
  const models = options("selected-model");

  if (expected && (makes.selected !== expected.makeId || models.selected !== expected.modelId))
    throw new Error("Chesterfield returned a different native make/model selection");
  const inputs = [...formBody.matchAll(/<input\b[^>]*>/gi)].map(([tag]) => tag);

  const input = (name: string) => {
    const matching = inputs.filter((tag) => attr(tag, "name") === name);

    if (matching.length !== 1 || !matching[0])
      throw new Error("Missing Chesterfield input " + name);

    return matching[0];
  };

  const first = input("BasicSearch.BeginYear");
  const last = input("BasicSearch.EndYear");
  const lower = attr(first, "min");
  const upper = attr(first, "max");

  if (
    !lower ||
    !upper ||
    !/^\d{4}$/.test(lower) ||
    !/^\d{4}$/.test(upper) ||
    Number(lower) < 1886 ||
    Number(upper) > 2100 ||
    Number(lower) >= Number(upper) ||
    attr(last, "min") !== lower ||
    attr(last, "max") !== upper ||
    attr(first, "value") !== lower ||
    attr(last, "value") !== upper
  )
    throw new Error("Chesterfield search does not cover its declared year range");
  const token = attr(input("__RequestVerificationToken"), "value");

  if (!token || token.length > 4096)
    throw new Error("Missing Chesterfield form verification token");

  return {
    makes: makes.entries,
    models: models.entries,
    selectedMake: makes.selected,
    selectedModel: models.selected,
    lower,
    upper,
    token,
  };
}

export function hasDirectory(
  page: typeof ChesterfieldDirectory.Type,
  previous: typeof ChesterfieldDirectory.Type,
) {
  return (
    page.lower === previous.lower &&
    page.upper === previous.upper &&
    page.makes.length === previous.makes.length &&
    page.makes.every((make) =>
      previous.makes.some((old) => old.id === make.id && old.label === make.label),
    )
  );
}
