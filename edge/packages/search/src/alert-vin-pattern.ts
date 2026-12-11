const alphabet = "0123456789ABCDEFGHJKLMNPRSTUVWXYZ";

function choices(content: string) {
  const result = new Set<string>();

  for (let i = 0; i < content.length; i++) {
    const start = alphabet.indexOf(content.charAt(i));

    if (start < 0) return null;

    if (content[i + 1] !== "-") {
      result.add(alphabet.charAt(start));
      continue;
    }

    const last = content[i + 2];

    if (last === undefined) return null;
    const end = alphabet.indexOf(last);

    const numericRange = start < 10;

    if (end < start || numericRange !== end < 10) return null;

    for (const char of alphabet.slice(start, end + 1)) result.add(char);
    i += 2;
  }

  return [...result];
}

// Each constrained position is an OR group of indexed position tokens.
// Invalid and unconstrained patterns produce the legacy empty match.
export function alertVinGroups(input: string) {
  const pattern = input.trim().toUpperCase();
  const positions = pattern.match(/\[[^\]]*\]|./gu) ?? [];

  if (positions.length !== 17 || positions.join("") !== pattern) return null;
  const groups: string[][] = [];

  for (const [i, position] of positions.entries()) {
    if (position === "*") continue;

    const characters = choices(
      position.startsWith("[") && position.endsWith("]") ? position.slice(1, -1) : position,
    );

    if (!characters?.length) return null;
    groups.push(characters.map((char) => i + ":" + char));
  }

  return groups.length ? groups : null;
}
