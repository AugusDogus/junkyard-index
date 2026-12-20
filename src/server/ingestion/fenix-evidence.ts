import type { FenixEntry, FenixPageEvidence } from "./fenix-cursor";
import { FenixDonor } from "./fenix-donor";
import type { FenixOrder, FenixSortColumn } from "./fenix-parser";
import type { FenixYardCode } from "./fenix-yard-metadata";
import { SourceValidationPolicy } from "./source-validation";

const pageSortColumn = (page: FenixPageEvidence): FenixSortColumn =>
  page.sortColumn ?? "date_placed";

const OPTIONAL_TIE_BREAKER_PASSES: ReadonlyArray<{
  readonly sortColumn: FenixSortColumn;
  readonly order: FenixOrder;
}> = [
  { sortColumn: "model", order: "ASC" },
  { sortColumn: "model", order: "DESC" },
];

export function validateFenixYardEvidence(
  entries: FenixEntry[],
  pages: FenixPageEvidence[],
  yard: FenixYardCode,
) {
  const donors = entries.filter((entry) => entry.yard === yard);
  const totals = (["DESC", "ASC"] as const).map((order) =>
    pages
      .filter(
        (page) =>
          page.yard === yard &&
          pageSortColumn(page) === "date_placed" &&
          page.order === order,
      )
      .reduce((count, page) => count + page.ids.length, 0),
  );
  if (!totals[0] || totals[0] !== totals[1] || donors.length !== totals[0])
    throw new Error(
      `Both native date orders must recover the exact published census for ${yard}: union=${donors.length}, DESC=${totals[0]}, ASC=${totals[1]}`,
    );
  for (const pass of OPTIONAL_TIE_BREAKER_PASSES) {
    const passPages = pages.filter(
      (page) =>
        page.yard === yard &&
        pageSortColumn(page) === pass.sortColumn &&
        page.order === pass.order,
    );
    if (passPages.length === 0) continue;
    const passTotal = passPages.reduce(
      (count, page) => count + page.ids.length,
      0,
    );
    if (passTotal !== totals[0])
      throw new Error(
        `Fenix ${yard} ${pass.sortColumn} ${pass.order} census total (${passTotal}) disagreed with date_placed (${totals[0]})`,
      );
  }
  const rejected = donors.filter(
    (entry) => FenixDonor.parse(entry.record).status === "incomplete",
  ).length;
  if (
    rejected === donors.length ||
    rejected / donors.length > SourceValidationPolicy.maximumRejectionRatio
  )
    throw new Error(
      `Per-yard quality failed for ${yard}: ${rejected} rejected of ${donors.length}; retain the 10% rejection limit`,
    );
  for (const pass of [
    { sortColumn: "date_placed" as const, order: "DESC" as const },
    { sortColumn: "date_placed" as const, order: "ASC" as const },
    ...OPTIONAL_TIE_BREAKER_PASSES,
  ]) {
    const ids = pages
      .filter(
        (page) =>
          page.yard === yard &&
          pageSortColumn(page) === pass.sortColumn &&
          page.order === pass.order,
      )
      .flatMap((page) => page.ids);
    if (ids.length === 0) continue;
    if (
      (ids.length - new Set(ids).size) / ids.length >
      SourceValidationPolicy.maximumDuplicateRatio
    )
      throw new Error(
        `Fenix ${yard} ${pass.sortColumn} ${pass.order} duplicate ratio exceeds 25%`,
      );
  }
}
