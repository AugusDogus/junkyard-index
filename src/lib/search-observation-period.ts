export const FIRST_SEARCH_WINDOW = 1796083200000;
export const NEXT_SEARCH_WINDOW = 1796256000000;
export const DEC05_SEARCH_WINDOW = 1796428800000;
export const SEARCH_WINDOWS = [
  FIRST_SEARCH_WINDOW,
  NEXT_SEARCH_WINDOW,
  DEC05_SEARCH_WINDOW,
] as const;
export type SearchWindowStart = (typeof SEARCH_WINDOWS)[number];

export function parseSearchWindowStart(
  value: unknown,
): SearchWindowStart | null {
  return (
    SEARCH_WINDOWS.find(
      (start) => value === start || value === String(start),
    ) ?? null
  );
}
