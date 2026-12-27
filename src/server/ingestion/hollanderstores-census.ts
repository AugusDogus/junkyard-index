import {
  HollanderstoresRowSchema,
  type HollanderstoresPage,
  type HollanderstoresRow,
} from "./hollanderstores-parser";

const rowFields = HollanderstoresRowSchema.keyof().options;

function fieldValue(row: HollanderstoresRow, field: keyof HollanderstoresRow) {
  const value = row[field];
  return value === undefined ? "absent" : JSON.stringify(value);
}

/** Shown vehicle identity fields excluding the internal VehicleDealerShowParts
 * path ID (`url`) and photo (`imageUrl`), which often differs across duplicate
 * listings of the same physical vehicle; per-URL `fieldChanges` still checks
 * `imageUrl` on every surviving row. */
function sameShownFields(
  a: HollanderstoresRow,
  b: HollanderstoresRow,
): boolean {
  return (
    a.displayYear === b.displayYear &&
    a.make === b.make &&
    a.model === b.model &&
    a.vin === b.vin &&
    a.stock === b.stock
  );
}

/** Bound identity turnover, not just net count change. The saved drift-history
 * captures lose 1-3 vehicles per yard. Allow 3 or 1% (rounded down), whichever
 * is larger, while retaining the fully enumerated opening set for publication.
 */
export function hollanderstoresCensusError(
  opening: HollanderstoresPage,
  closing: HollanderstoresPage,
): string | null {
  const openingUrls = new Set(opening.rows.map((row) => row.url));
  const closingUrls = new Set(closing.rows.map((row) => row.url));
  const removed = opening.rows.filter((row) => !closingUrls.has(row.url));
  const added = closing.rows.filter((row) => !openingUrls.has(row.url));
  const limit = Math.max(3, Math.floor(opening.total * 0.01));
  if (removed.length + added.length > limit)
    return `${opening.yard} closing census drift exceeds ${limit} vehicles: ${removed.length} removed, ${added.length} added (${opening.total} opening, ${closing.total} closing). This yard publishes nothing this run and keeps its previously published inventory; the other yards still publish. Inspect the captures if it repeats; the next crawl reads a fresh census.`;
  // Turnover may add or remove rows, but surviving records must retain their
  // fields and relative order. Identical rows (same stock, VIN, and every
  // shown field) that only swap internal part-show IDs do not drift; reordered
  // distinct vehicles sharing a stock remain unqualified (e.g. Dom's Auto).
  const openingSurvivors = opening.rows.filter((row) =>
    closingUrls.has(row.url),
  );
  const closingSurvivors = closing.rows.filter((row) =>
    openingUrls.has(row.url),
  );
  const closingByUrl = new Map(closingSurvivors.map((row) => [row.url, row]));
  const fieldChanges = openingSurvivors.flatMap((before) => {
    const after = closingByUrl.get(before.url);
    if (!after) return [];
    const fields = rowFields.filter(
      (field) => fieldValue(before, field) !== fieldValue(after, field),
    );
    return fields.length === 0 ? [] : [{ before, after, fields }];
  });
  const orderMismatchAt = openingSurvivors.findIndex((row, index) => {
    const closingRow = closingSurvivors[index];
    return !closingRow || !sameShownFields(row, closingRow);
  });
  if (fieldChanges.length === 0 && orderMismatchAt === -1) return null;
  // The rest only explains the rejection: which fields changed, where order
  // first diverges, and how many surviving positions differ.
  const firstChange = fieldChanges[0];
  const fieldPart = firstChange
    ? `${fieldChanges.length} surviving ${fieldChanges.length === 1 ? "vehicle" : "vehicles"} changed fields, first ${firstChange.before.url} changed ` +
      firstChange.fields
        .map(
          (field) =>
            `${field} from ${fieldValue(firstChange.before, field)} to ${fieldValue(firstChange.after, field)}`,
        )
        .join(", ")
    : "no surviving vehicle fields changed";
  const position = openingSurvivors.findIndex((row, index) => {
    const closingRow = closingSurvivors[index];
    return (
      !closingRow ||
      (row.url !== closingRow.url && !sameShownFields(row, closingRow))
    );
  });
  const openingAt = openingSurvivors[position];
  const closingAt = closingSurvivors[position];
  // Stock and VIN show whether a reorder only swapped cards sharing a stock.
  const orderPart =
    !openingAt || !closingAt
      ? "relative order is unchanged"
      : `order changed, first at surviving position ${position}: opening has ${openingAt.url} (stock ${JSON.stringify(openingAt.stock)}, VIN ${JSON.stringify(openingAt.vin)}), closing has ${closingAt.url} (stock ${JSON.stringify(closingAt.stock)}, VIN ${JSON.stringify(closingAt.vin)}), ${openingAt.stock === closingAt.stock ? "same stock" : "different stocks"}`;
  const differing = openingSurvivors.filter((row, index) => {
    const closingRow = closingSurvivors[index];
    if (!closingRow) return true;
    const after = closingByUrl.get(row.url);
    return (
      !sameShownFields(row, closingRow) ||
      (after !== undefined && JSON.stringify(row) !== JSON.stringify(after))
    );
  }).length;
  return `${opening.yard} closing census changed surviving vehicle fields or order: ${fieldPart}; ${orderPart} (${differing} of ${openingSurvivors.length} surviving positions differ). This yard publishes nothing this run and keeps its previously published inventory; the other yards still publish. If it repeats, compare these vehicles in the opening and closing captures; the next crawl reads a fresh census.`;
}
