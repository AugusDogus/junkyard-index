interface SearchTerm {
  kind: "term";
  value: string;
  quoted: boolean;
  excluded: boolean;
  breakBefore?: boolean;
}

type SearchToken =
  | SearchTerm
  | { kind: "or" }
  | { kind: "and" }
  | { kind: "open" }
  | { kind: "close" };

type Invalid = { success: false; error: string };

const normalizeWords = (value: string) => value.trim().replace(/\s+/gu, " ");

function readQuotedTerm(query: string, start: number): { value: string; nextIndex: number } | null {
  let value = "";
  let index = start + 1;

  while (index < query.length) {
    const character = query[index];

    if (character === "\\" && query[index + 1] === '"') {
      value += '"';
      index += 2;
      continue;
    }

    if (character === '"') {
      return { value: normalizeWords(value), nextIndex: index + 1 };
    }

    value += character;
    index += 1;
  }

  return null;
}

function tokenize(query: string): Invalid | SearchToken[] {
  const tokens: SearchToken[] = [];
  let depth = 0;
  let index = 0;

  while (index < query.length) {
    const character = query[index];

    if (character === undefined) break;

    if (/\s/.test(character)) {
      index += 1;
      continue;
    }

    if (character === "(") {
      depth += 1;
      tokens.push({ kind: "open" });
      index += 1;
      continue;
    }

    if (character === ")") {
      if (depth === 0) {
        return {
          success: false,
          error: "Remove the unmatched closing parenthesis.",
        };
      }

      depth -= 1;
      tokens.push({ kind: "close" });
      index += 1;
      continue;
    }

    let excluded = false;

    if (character === "!" || character === "-") {
      excluded = true;
      index += 1;

      while (query[index] !== undefined && /\s/.test(query[index] ?? "")) {
        index += 1;
      }
    }

    if (query[index] === '"') {
      const quoted = readQuotedTerm(query, index);

      if (!quoted) {
        return {
          success: false,
          error: "Close the quoted phrase before searching.",
        };
      }

      if (!quoted.value) {
        return { success: false, error: "Remove the empty quoted phrase." };
      }

      tokens.push({
        kind: "term",
        value: quoted.value,
        quoted: true,
        excluded,
      });
      index = quoted.nextIndex;
      continue;
    }

    const start = index;

    while (
      index < query.length &&
      !/\s/.test(query[index] ?? "") &&
      query[index] !== "(" &&
      query[index] !== ")"
    ) {
      index += 1;
    }

    const value = query.slice(start, index);

    if (!value) {
      return {
        success: false,
        error: "Add a search term after the exclusion symbol.",
      };
    }

    if (!excluded && value === "OR") tokens.push({ kind: "or" });
    else if (!excluded && value === "AND") tokens.push({ kind: "and" });
    else tokens.push({ kind: "term", value, quoted: false, excluded });
  }

  if (depth > 0) {
    return {
      success: false,
      error: "Close the open parenthesis before searching.",
    };
  }

  return tokens;
}

function adjacentOrTerm(tokens: SearchToken[], start: number, direction: -1 | 1): number | null {
  let index = start + direction;

  while (index >= 0 && index < tokens.length) {
    const token = tokens[index];

    if (!token) return null;

    if (token.kind === "term") return index;

    if (token.kind !== "open" && token.kind !== "close") return null;
    index += direction;
  }

  return null;
}

// The historical URL grammar connects adjacent OR terms (parentheses are transparent).
export function legacyTerms(query: string) {
  const tokens = tokenize(query);

  if (!Array.isArray(tokens)) return tokens;
  const membership = new Map<number, Set<number>>();

  for (const [index, token] of tokens.entries()) {
    if (token.kind !== "or") continue;
    const left = adjacentOrTerm(tokens, index, -1);
    const right = adjacentOrTerm(tokens, index, 1);
    const a = left === null ? null : tokens[left];
    const b = right === null ? null : tokens[right];

    if (
      left === null ||
      right === null ||
      a?.kind !== "term" ||
      b?.kind !== "term" ||
      a.excluded ||
      b.excluded
    )
      return { success: false as const, error: "Put an included search term on both sides of OR." };
    const group = membership.get(left) ?? new Set([left]);
    group.add(right);
    membership.set(left, group);
    membership.set(right, group);
  }

  const required: SearchTerm[] = [];
  let separated = false;

  for (const [index, token] of tokens.entries()) {
    if (token.kind === "term" && !membership.has(index)) {
      required.push(separated ? { ...token, breakBefore: true } : token);
      separated = false;
    } else {
      separated = true;
    }
  }

  const alternatives = [...new Set(membership.values())].map((group) =>
    [...group].flatMap((i) => {
      const token = tokens[i];

      return token?.kind === "term" ? [token] : [];
    }),
  );

  return { success: true as const, required, alternatives };
}
