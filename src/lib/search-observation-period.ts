export const FIRST_SEARCH_WINDOW = 1796083200000;
export const NEXT_SEARCH_WINDOW = 1796256000000;
export type SearchWindowStart =
  | typeof FIRST_SEARCH_WINDOW
  | typeof NEXT_SEARCH_WINDOW;

export function parseSearchWindowStart(
  value: unknown,
): SearchWindowStart | null {
  for (const start of [FIRST_SEARCH_WINDOW, NEXT_SEARCH_WINDOW] as const) {
    if (value === start || value === String(start)) return start;
  }
  return null;
}
