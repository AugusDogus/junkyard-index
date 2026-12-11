export type SearchYearQuery = {
  query: string;
  range: readonly [number, number] | null;
};

/** A two-digit year in the window ending at the newest searchable model year. */
function fullYear(twoDigits: string, latest: number): number {
  const year = Number(twoDigits);
  const pivot = latest % 100;

  return year <= pivot ? 2000 + year : 1900 + year;
}

/**
 * People type a leading two-digit year: "08 mustang", "'98-02 civic". Only the
 * first word counts, and only before a word starting with a letter, so model
 * names such as "Toyota 86" and four-digit years keep their meaning.
 */
function leadingTwoDigitYears(query: string, latest: number): SearchYearQuery {
  const match = /^'?(\d{2})(?:\s*(?:-|\.\.)\s*'?(\d{2}))?(?=\s+[a-z])/i.exec(query);

  if (!match) return { query, range: null };
  const [lead, start, end] = match;

  if (start === undefined) return { query, range: null };
  const min = fullYear(start, latest);
  const max = end === undefined ? min : fullYear(end, latest);

  if (min > max) return { query, range: null };

  return { query: query.slice(lead.length), range: [min, max] };
}

/** Plain, standalone years only. Quoted/excluded/Boolean terms keep their semantics. */
export function typedYears(input: string, latest: number): SearchYearQuery {
  if (/\b(?:AND|OR)\b|(^|\s)!\S|["()]/u.test(input) || /(^|\s)-\S/.test(input))
    return { query: input, range: null };
  const leading = leadingTwoDigitYears(input.trim(), latest);
  const query = leading.query;
  let range: SearchYearQuery["range"] = leading.range;

  const words = query.replace(
    /(^|\s)(\d{4})(?:\s*(-|\.\.)\s*(\d+))?(?=\s|$)/g,
    (
      match: string,
      space: string,
      start: string,
      separator: string | undefined,
      end: string | undefined,
      offset: number,
    ) => {
      // Do not salvage a single year from an incomplete range.
      if (!separator && /^\s*(?:-|\.\.)/.test(query.slice(offset + match.length))) return match;
      const min = Number(start);
      let max = end === undefined ? min : Number(end);

      if (end?.length === 2) {
        max += Math.floor(min / 100) * 100;

        if (max < min) max += 100;
      }

      if (
        (end !== undefined && end.length !== 2 && end.length !== 4) ||
        min < 1900 ||
        max > latest ||
        min > max
      )
        return match;
      range = range ? [Math.max(range[0], min), Math.min(range[1], max)] : [min, max];

      return space;
    },
  );

  return { query: words.trim().replace(/\s+/g, " "), range };
}
