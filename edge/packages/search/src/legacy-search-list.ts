/** Splits legacy comma lists, keeping the longest known names whole. */
export function splitLegacy(
  lists: readonly string[],
  knownValues: readonly string[] = [],
): string[] {
  const candidates = [...knownValues].sort((left, right) => right.length - left.length);

  return lists.flatMap((value) => {
    const values: string[] = [];
    let remaining = value;

    while (remaining) {
      // Prefer the longest known name, including any embedded commas. Unknown
      // legacy values retain the old comma-list interpretation, best effort.
      const known = candidates.find(
        (candidate) => remaining === candidate || remaining.startsWith(`${candidate},`),
      );

      const end = known?.length ?? remaining.indexOf(",");

      if (end === -1) {
        values.push(remaining);
        break;
      }

      const item = remaining.slice(0, end);

      if (item) values.push(item);
      remaining = remaining.slice(end + 1);
    }

    return values;
  });
}
