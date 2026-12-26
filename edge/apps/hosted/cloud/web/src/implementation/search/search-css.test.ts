import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const searchCss = readFileSync(new URL("./search.css", import.meta.url), "utf8");

type Specificity = readonly [number, number, number];

interface CssRule {
  readonly index: number;
  readonly selectors: readonly string[];
  readonly body: string;
}

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function splitTopLevel(input: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inBracket = false;
  let start = 0;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];

    if (ch === "[") inBracket = true;
    else if (ch === "]") inBracket = false;
    else if (!inBracket && ch === "(") depth += 1;
    else if (!inBracket && ch === ")") depth = Math.max(0, depth - 1);
    else if (!inBracket && depth === 0 && ch === separator) {
      parts.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }

  const tail = input.slice(start).trim();

  if (tail) parts.push(tail);

  return parts;
}

function parseTopLevelRules(css: string): CssRule[] {
  const clean = stripComments(css);
  const rules: CssRule[] = [];
  let i = 0;
  let index = 0;

  while (i < clean.length) {
    while (i < clean.length && /\s/.test(clean[i] ?? "")) i += 1;

    if (i >= clean.length) break;

    const braceStart = clean.indexOf("{", i);

    if (braceStart === -1) break;

    const prelude = clean.slice(i, braceStart).trim();
    let depth = 1;
    let cursor = braceStart + 1;

    while (cursor < clean.length && depth > 0) {
      if (clean[cursor] === "{") depth += 1;
      else if (clean[cursor] === "}") depth -= 1;
      cursor += 1;
    }

    const body = clean.slice(braceStart + 1, cursor - 1).trim();

    if (!prelude.startsWith("@")) {
      rules.push({
        index,
        selectors: splitTopLevel(prelude, ",").map((s) => s.replace(/\s+/g, " ").trim()),
        body,
      });
      index += 1;
    }

    i = cursor;
  }

  return rules;
}

function compareSpecificity(a: Specificity, b: Specificity): number {
  if (a[0] !== b[0]) return a[0] - b[0];

  if (a[1] !== b[1]) return a[1] - b[1];

  return a[2] - b[2];
}

function addSpecificity(a: Specificity, b: Specificity): Specificity {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function maxSpecificity(list: readonly Specificity[]): Specificity {
  return list.reduce<Specificity>(
    (best, current) => (compareSpecificity(current, best) > 0 ? current : best),
    [0, 0, 0],
  );
}

/**
 * Computes CSS Selectors Level 4 specificity `[id, classLike, type]` for a single selector,
 * including functional pseudo-classes `:is(...)`, `:not(...)` (max of arguments), and
 * `:where(...)` (zero specificity).
 */
function specificityOf(selector: string): Specificity {
  let id = 0;
  let cls = 0;
  let type = 0;
  let i = 0;

  while (i < selector.length) {
    const ch = selector[i];

    if (ch === undefined || /\s|>|\+|~/.test(ch)) {
      i += 1;
      continue;
    }

    if (ch === "*") {
      i += 1;
      continue;
    }

    if (ch === "#") {
      id += 1;
      i += 1;

      while (i < selector.length && /[a-zA-Z0-9_-]/.test(selector[i] ?? "")) i += 1;
      continue;
    }

    if (ch === ".") {
      cls += 1;
      i += 1;

      while (i < selector.length && /[a-zA-Z0-9_-]/.test(selector[i] ?? "")) i += 1;
      continue;
    }

    if (ch === "[") {
      cls += 1;
      const close = selector.indexOf("]", i);
      i = close === -1 ? selector.length : close + 1;
      continue;
    }

    if (ch === ":") {
      const isPseudoElement = selector[i + 1] === ":";
      i += isPseudoElement ? 2 : 1;
      const nameStart = i;

      while (i < selector.length && /[a-zA-Z0-9_-]/.test(selector[i] ?? "")) i += 1;
      const name = selector.slice(nameStart, i);

      if (selector[i] === "(") {
        let depth = 1;
        const argStart = i + 1;
        i += 1;

        while (i < selector.length && depth > 0) {
          if (selector[i] === "(") depth += 1;
          else if (selector[i] === ")") depth -= 1;
          i += 1;
        }

        const inner = selector.slice(argStart, i - 1);

        if (name === "where") {
          // :where() always contributes zero specificity.
        } else if (name === "is" || name === "not" || name === "has") {
          const innerMax = maxSpecificity(splitTopLevel(inner, ",").map(specificityOf));
          [id, cls, type] = addSpecificity([id, cls, type], innerMax);
        } else {
          cls += 1;
        }
      } else if (isPseudoElement) {
        type += 1;
      } else {
        cls += 1;
      }

      continue;
    }

    if (/[a-zA-Z]/.test(ch)) {
      type += 1;

      while (i < selector.length && /[a-zA-Z0-9_-]/.test(selector[i] ?? "")) i += 1;
      continue;
    }

    i += 1;
  }

  return [id, cls, type];
}

describe("search.css hover specificity", () => {
  test("primary and pressed button hover rules override the muted hover rule", () => {
    const rules = parseTopLevelRules(searchCss);

    const mutedHoverRule = rules.find(
      (rule) =>
        rule.body.includes("background-color: var(--muted)") &&
        rule.selectors.some((sel) => sel.startsWith(".guest-search ") && sel.includes(":hover")),
    );

    const primaryHoverRule = rules.find(
      (rule) =>
        rule.body.includes("color-mix(in oklch, var(--primary) 85%, var(--background))") &&
        rule.selectors.some((sel) => sel.includes('button[aria-pressed="true"]:hover')),
    );

    expect(mutedHoverRule).toBeDefined();
    expect(primaryHoverRule).toBeDefined();

    if (!mutedHoverRule || !primaryHoverRule) return;

    expect(primaryHoverRule.index).toBeGreaterThan(mutedHoverRule.index);

    const guestSearchMutedSelector = mutedHoverRule.selectors.find((sel) =>
      sel.startsWith(".guest-search "),
    );

    expect(guestSearchMutedSelector).toBeDefined();

    if (!guestSearchMutedSelector) return;

    const mutedSpecificity = specificityOf(guestSearchMutedSelector);

    const primarySearchSelectors = primaryHoverRule.selectors.filter((sel) =>
      sel.startsWith(".guest-search "),
    );

    expect(primarySearchSelectors.length).toBeGreaterThan(0);

    for (const selector of primarySearchSelectors) {
      expect(compareSpecificity(specificityOf(selector), mutedSpecificity)).toBeGreaterThanOrEqual(
        0,
      );
    }
  });

  test("empty-state primary action button hover rule overrides the muted hover rule", () => {
    const rules = parseTopLevelRules(searchCss);

    const mutedHoverRule = rules.find(
      (rule) =>
        rule.body.includes("background-color: var(--muted)") &&
        rule.selectors.some((sel) => sel.startsWith(".guest-search ") && sel.includes(":hover")),
    );

    const emptyPrimaryHoverRule = rules.find(
      (rule) =>
        rule.body.includes("color-mix(in oklch, var(--primary) 85%, var(--background))") &&
        rule.selectors.some((sel) =>
          sel.startsWith(".guest-search .guest-empty-actions button:first-child:hover"),
        ),
    );

    expect(mutedHoverRule).toBeDefined();
    expect(emptyPrimaryHoverRule).toBeDefined();

    if (!mutedHoverRule || !emptyPrimaryHoverRule) return;

    expect(emptyPrimaryHoverRule.index).toBeGreaterThan(mutedHoverRule.index);

    const guestSearchMutedSelector = mutedHoverRule.selectors.find((sel) =>
      sel.startsWith(".guest-search "),
    );

    const emptyHoverSelector = emptyPrimaryHoverRule.selectors.find((sel) =>
      sel.startsWith(".guest-search .guest-empty-actions button:first-child:hover"),
    );

    expect(guestSearchMutedSelector).toBeDefined();
    expect(emptyHoverSelector).toBeDefined();

    if (!guestSearchMutedSelector || !emptyHoverSelector) return;

    expect(
      compareSpecificity(
        specificityOf(emptyHoverSelector),
        specificityOf(guestSearchMutedSelector),
      ),
    ).toBeGreaterThanOrEqual(0);
  });
});

function declarationsOf(body: string): ReadonlyMap<string, string> {
  const map = new Map<string, string>();

  for (const part of splitTopLevel(body, ";")) {
    const colon = part.indexOf(":");

    if (colon === -1) continue;

    const prop = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim();

    if (prop) map.set(prop, val);
  }

  return map;
}

describe("search.css focus-visible rings", () => {
  test("base focus-visible rule renders a visible outline that resting box-shadow resets cannot erase", () => {
    const rules = parseTopLevelRules(searchCss);

    const baseFocusRule = rules.find((rule) =>
      rule.selectors.some(
        (sel) =>
          sel.startsWith(".guest-search ") &&
          sel.includes(":focus-visible") &&
          sel.includes("button") &&
          sel.includes("a"),
      ),
    );

    expect(baseFocusRule).toBeDefined();

    if (!baseFocusRule) return;

    const decls = declarationsOf(baseFocusRule.body);
    const outline = decls.get("outline");

    expect(outline).toBeDefined();
    expect(outline).not.toBe("none");
    expect(outline).not.toBe("0");
    expect(outline).toContain("var(--ring)");
  });

  test("no non-focus rule suppresses outline on search controls", () => {
    const rules = parseTopLevelRules(searchCss);

    for (const rule of rules) {
      if (rule.selectors.every((sel) => sel.includes(":focus-visible"))) continue;

      const decls = declarationsOf(rule.body);
      const outline = decls.get("outline");

      if (outline === "none" || outline === "0") {
        throw new Error(
          `Rule "${rule.selectors.join(", ")}" sets outline: ${outline} outside :focus-visible`,
        );
      }
    }
  });

  test("inset photo-trigger focus-visible outline overrides the base focus-visible rule", () => {
    const rules = parseTopLevelRules(searchCss);

    const baseFocusRule = rules.find((rule) =>
      rule.selectors.some(
        (sel) =>
          sel.startsWith(".guest-search ") &&
          sel.includes(":focus-visible") &&
          sel.includes("button"),
      ),
    );

    const photoFocusRule = rules.find((rule) =>
      rule.selectors.some((sel) => sel.includes(".guest-photo-trigger:focus-visible")),
    );

    expect(baseFocusRule).toBeDefined();
    expect(photoFocusRule).toBeDefined();

    if (!baseFocusRule || !photoFocusRule) return;

    const baseSel = baseFocusRule.selectors.find((sel) => sel.startsWith(".guest-search "));

    const photoSel = photoFocusRule.selectors.find((sel) =>
      sel.includes(".guest-photo-trigger:focus-visible"),
    );

    expect(baseSel).toBeDefined();
    expect(photoSel).toBeDefined();

    if (!baseSel || !photoSel) return;

    expect(photoFocusRule.index).toBeGreaterThan(baseFocusRule.index);
    expect(
      compareSpecificity(specificityOf(photoSel), specificityOf(baseSel)),
    ).toBeGreaterThanOrEqual(0);
  });
});

describe("search.css muted button hover contrast", () => {
  test("every muted-foreground button control raises text color to var(--foreground) on hover", () => {
    const rules = parseTopLevelRules(searchCss);

    const hoverForegroundRules = rules.filter(
      (rule) =>
        declarationsOf(rule.body).get("color") === "var(--foreground)" &&
        rule.selectors.some((sel) => sel.includes(":hover")),
    );

    const mutedButtonSelectors = [
      ".guest-search button.guest-search-clear",
      ".guest-search .guest-chips .guest-chip-clear",
      ".guest-search button.guest-destination-info-btn",
      '.guest-location-dialog .paid-advanced > div[role="group"] button',
      ":is(.guest-search, .guest-location-dialog) .guest-segmented button",
      ".guest-search button.guest-filters-locked-chip",
      ":is(.guest-search, .guest-location-dialog) .paid-filter-add",
      ":is(.guest-search, .guest-location-dialog) button.paid-facet-search-clear",
      ":is(.guest-search, .guest-location-dialog) button.year-inline-clear",
      ".guest-search button.guest-filters-close",
    ] as const;

    for (const target of mutedButtonSelectors) {
      const restingRule = rules.find(
        (rule) =>
          declarationsOf(rule.body).get("color") === "var(--muted-foreground)" &&
          rule.selectors.includes(target),
      );

      expect(restingRule, `Expected resting rule for ${target}`).toBeDefined();

      if (!restingRule) continue;

      const restingSpec = specificityOf(target);

      const matchingHover = hoverForegroundRules.find(
        (rule) =>
          rule.index > restingRule.index &&
          rule.selectors.some(
            (sel) =>
              sel.startsWith(target) &&
              sel.includes(":hover") &&
              compareSpecificity(specificityOf(sel), restingSpec) >= 0,
          ),
      );

      expect(
        matchingHover,
        `Expected a later :hover rule raising ${target} to color: var(--foreground) to avoid 4.35:1 WCAG AA contrast failure on var(--muted) in light theme`,
      ).toBeDefined();
    }
  });
});
