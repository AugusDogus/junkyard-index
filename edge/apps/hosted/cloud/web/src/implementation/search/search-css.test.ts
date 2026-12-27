import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const searchCss = readFileSync(new URL("./search.css", import.meta.url), "utf8");

const savedSearchesCss = readFileSync(
  new URL("../saved-searches/saved-searches.css", import.meta.url),
  "utf8",
);

const tokensCss = readFileSync(
  new URL("../../../../../../../apps/marketing/src/styles/tokens.css", import.meta.url),
  "utf8",
);

type Specificity = readonly [number, number, number];

type Theme = "light" | "dark";

type InteractionState = "resting" | "hover" | "focus-visible" | "active";

interface CssRule {
  readonly index: number;
  readonly selectors: readonly string[];
  readonly body: string;
}

interface MockElement {
  readonly tag: string;
  readonly classes?: readonly string[];
  readonly attrs?: Readonly<Record<string, string>>;
  readonly firstChild?: boolean;
  readonly states?: ReadonlySet<string>;
  readonly parent?: MockElement | null;
}

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function splitTopLevel(input: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inBracket = false;
  let inQuote: "'" | '"' | null = null;
  let start = 0;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];

    if (inQuote) {
      if (ch === "\\" && i + 1 < input.length) {
        i += 1;
      } else if (ch === inQuote) {
        inQuote = null;
      }

      continue;
    }

    if (ch === "'" || ch === '"') {
      inQuote = ch;
    } else if (ch === "[") {
      inBracket = true;
    } else if (ch === "]") {
      inBracket = false;
    } else if (!inBracket && ch === "(") {
      depth += 1;
    } else if (!inBracket && ch === ")") {
      depth = Math.max(0, depth - 1);
    } else if (!inBracket && depth === 0 && ch === separator) {
      parts.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }

  const tail = input.slice(start).trim();

  if (tail) parts.push(tail);

  return parts;
}

function parseTopLevelRules(css: string, startIndex = 0): CssRule[] {
  const clean = stripComments(css);
  const rules: CssRule[] = [];
  let i = 0;
  let index = startIndex;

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

// --- Lightweight CSS selector matcher & WCAG 2.1 contrast evaluator ---------------------

interface SelectorSegment {
  readonly compound: string;
  readonly combinatorToNext: " " | ">" | "+" | "~" | null;
}

function tokenizeComplexSelector(selector: string): SelectorSegment[] {
  const segments: SelectorSegment[] = [];
  let depth = 0;
  let inBracket = false;
  let inQuote: "'" | '"' | null = null;
  let current = "";
  let i = 0;
  const trimmed = selector.trim();

  while (i < trimmed.length) {
    const ch = trimmed[i];

    if (inQuote) {
      current += ch;

      if (ch === "\\" && i + 1 < trimmed.length) {
        i += 1;
        current += trimmed[i];
      } else if (ch === inQuote) {
        inQuote = null;
      }

      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      inQuote = ch;
      current += ch;
      i += 1;
      continue;
    }

    if (ch === "[") {
      inBracket = true;
      current += ch;
      i += 1;
      continue;
    }

    if (ch === "]") {
      inBracket = false;
      current += ch;
      i += 1;
      continue;
    }

    if (!inBracket && ch === "(") {
      depth += 1;
      current += ch;
      i += 1;
      continue;
    }

    if (!inBracket && ch === ")") {
      depth = Math.max(0, depth - 1);
      current += ch;
      i += 1;
      continue;
    }

    if (!inBracket && depth === 0 && (ch === " " || ch === ">" || ch === "+" || ch === "~")) {
      let combinator: " " | ">" | "+" | "~" = " ";

      while (i < trimmed.length && /\s/.test(trimmed[i] ?? "")) i += 1;

      const nextCh = trimmed[i];

      if (nextCh === ">" || nextCh === "+" || nextCh === "~") {
        combinator = nextCh;
        i += 1;

        while (i < trimmed.length && /\s/.test(trimmed[i] ?? "")) i += 1;
      }

      if (current.trim()) {
        segments.push({ compound: current.trim(), combinatorToNext: combinator });
        current = "";
      }

      continue;
    }

    current += ch;
    i += 1;
  }

  if (current.trim()) {
    segments.push({ compound: current.trim(), combinatorToNext: null });
  }

  return segments;
}

function matchesCompound(el: MockElement, compound: string): boolean {
  let i = 0;

  while (i < compound.length) {
    const ch = compound[i];

    if (ch === "*") {
      i += 1;
      continue;
    }

    if (ch === ".") {
      i += 1;
      const start = i;

      while (i < compound.length && /[a-zA-Z0-9_-]/.test(compound[i] ?? "")) i += 1;
      const cls = compound.slice(start, i);

      if (!el.classes?.includes(cls)) return false;
      continue;
    }

    if (ch === "[") {
      const close = compound.indexOf("]", i);
      const expr = compound.slice(i + 1, close === -1 ? compound.length : close).trim();
      i = close === -1 ? compound.length : close + 1;

      const eqMatch = /^([a-zA-Z0-9_-]+)\s*(\^=|\$=|\*=|=)\s*["']?([^"'\]]*)["']?$/.exec(expr);

      if (eqMatch) {
        const [, attr, op, expected] = eqMatch;
        const actual = attr ? el.attrs?.[attr] : undefined;

        if (actual === undefined) return false;

        if (op === "=" && actual !== expected) return false;

        if (op === "^=" && !actual.startsWith(expected ?? "")) return false;

        if (op === "$=" && !actual.endsWith(expected ?? "")) return false;

        if (op === "*=" && !actual.includes(expected ?? "")) return false;
      } else if (!(expr in (el.attrs ?? {}))) {
        return false;
      }

      continue;
    }

    if (ch === ":") {
      const isPseudoEl = compound[i + 1] === ":";

      if (isPseudoEl) return false;

      i += 1;
      const start = i;

      while (i < compound.length && /[a-zA-Z0-9_-]/.test(compound[i] ?? "")) i += 1;
      const name = compound.slice(start, i);

      if (compound[i] === "(") {
        let depth = 1;
        const argStart = i + 1;
        i += 1;

        while (i < compound.length && depth > 0) {
          if (compound[i] === "(") depth += 1;
          else if (compound[i] === ")") depth -= 1;
          i += 1;
        }

        const inner = compound.slice(argStart, i - 1);
        const args = splitTopLevel(inner, ",");

        if (name === "is" || name === "where") {
          if (!args.some((arg) => matchesSelector(el, arg))) return false;
        } else if (name === "not") {
          if (args.some((arg) => matchesSelector(el, arg))) return false;
        } else {
          return false;
        }
      } else if (name === "first-child") {
        if (!el.firstChild) return false;
      } else if (
        name === "hover" ||
        name === "focus-visible" ||
        name === "active" ||
        name === "disabled"
      ) {
        if (!el.states?.has(name)) return false;
      } else {
        return false;
      }

      continue;
    }

    if (ch && /[a-zA-Z]/.test(ch)) {
      const start = i;

      while (i < compound.length && /[a-zA-Z0-9_-]/.test(compound[i] ?? "")) i += 1;
      const tag = compound.slice(start, i).toLowerCase();

      if (el.tag.toLowerCase() !== tag) return false;
      continue;
    }

    i += 1;
  }

  return true;
}

function matchesSegments(
  el: MockElement,
  segments: readonly SelectorSegment[],
  segIndex: number,
): boolean {
  const seg = segments[segIndex];

  if (!seg || !matchesCompound(el, seg.compound)) return false;

  if (segIndex === 0) return true;

  const prev = segments[segIndex - 1];

  if (!prev) return true;

  if (prev.combinatorToNext === ">") {
    return el.parent ? matchesSegments(el.parent, segments, segIndex - 1) : false;
  }

  if (prev.combinatorToNext === " ") {
    let ancestor = el.parent ?? null;

    while (ancestor) {
      if (matchesSegments(ancestor, segments, segIndex - 1)) return true;

      ancestor = ancestor.parent ?? null;
    }

    return false;
  }

  return false;
}

function matchesSelector(el: MockElement, selector: string): boolean {
  const segments = tokenizeComplexSelector(selector);

  if (segments.length === 0) return false;

  return matchesSegments(el, segments, segments.length - 1);
}

function parseThemeTokens(css: string, theme: Theme): Map<string, string> {
  const rootMatch = /(?:^|\n):root\s*\{([\s\S]*?)\n\}/u.exec(css);
  const darkMatch = /(?:^|\n)\.dark\s*\{([\s\S]*?)\n\}/u.exec(css);
  const map = new Map<string, string>();

  const load = (block: string | undefined) => {
    if (!block) return;

    for (const line of block.split("\n")) {
      const decl = /^\s*(--[\w-]+)\s*:\s*([^;]+);/.exec(line);

      if (decl?.[1] && decl[2]) map.set(decl[1], decl[2].trim());
    }
  };

  load(rootMatch?.[1]);

  if (theme === "dark") load(darkMatch?.[1]);

  return map;
}

function resolveVars(value: string, vars: ReadonlyMap<string, string>, depth = 0): string {
  if (depth > 16 || !value.includes("var(")) return value.trim();

  let out = "";
  let i = 0;

  while (i < value.length) {
    if (value.startsWith("var(", i)) {
      let paren = 1;
      let j = i + 4;

      while (j < value.length && paren > 0) {
        if (value[j] === "(") paren += 1;
        else if (value[j] === ")") paren -= 1;
        j += 1;
      }

      const inner = value.slice(i + 4, j - 1);
      const [nameRaw, fallbackRaw] = splitTopLevel(inner, ",");
      const name = nameRaw?.trim() ?? "";
      const resolved = vars.get(name) ?? fallbackRaw?.trim() ?? "";
      out += resolveVars(resolved, vars, depth + 1);
      i = j;
    } else {
      out += value[i];
      i += 1;
    }
  }

  return out.trim();
}

interface AchromaticColor {
  readonly l: number;
  readonly alpha: number;
  readonly isTransparent?: boolean;
}

function parseColor(raw: string): AchromaticColor {
  const trimmed = raw.trim();

  if (trimmed === "transparent") return { l: 0, alpha: 0, isTransparent: true };

  const oklch = /^oklch\(\s*([\d.]+)\s+0\s+0(?:\s*\/\s*([\d.]+)(%?))?\s*\)$/.exec(trimmed);

  if (oklch?.[1]) {
    const l = Number(oklch[1]);
    const alphaRaw = oklch[2] ? Number(oklch[2]) : 1;
    const alpha = oklch[3] === "%" ? alphaRaw / 100 : alphaRaw;

    return { l, alpha };
  }

  if (trimmed.startsWith("color-mix(") && trimmed.endsWith(")")) {
    const inner = trimmed.slice("color-mix(".length, -1);
    const args = splitTopLevel(inner, ",");

    if (args.length !== 3) {
      throw new Error(`Unsupported color-mix expression: ${trimmed}`);
    }

    const parsePart = (part: string) => {
      const pctMatch = /^(.*?)\s+([\d.]+)%\s*$/.exec(part.trim());

      if (pctMatch?.[1] && pctMatch[2]) {
        return { color: parseColor(pctMatch[1]), pct: Number(pctMatch[2]) / 100 };
      }

      return { color: parseColor(part.trim()), pct: null };
    };

    const a = parsePart(args[1] ?? "");
    const b = parsePart(args[2] ?? "");

    let p1 = a.pct;
    let p2 = b.pct;

    if (p1 === null && p2 === null) {
      p1 = 0.5;
      p2 = 0.5;
    } else if (p1 === null && p2 !== null) {
      p1 = 1 - p2;
    } else if (p1 !== null && p2 === null) {
      p2 = 1 - p1;
    }

    const sum = (p1 ?? 0) + (p2 ?? 0);
    const alphaMultiplier = sum < 1 ? sum : 1;
    const w1 = sum === 0 ? 0 : (p1 ?? 0) / sum;
    const w2 = sum === 0 ? 0 : (p2 ?? 0) / sum;

    const alphaPremul = a.color.alpha * w1 + b.color.alpha * w2;
    const outAlpha = alphaPremul * alphaMultiplier;

    if (alphaPremul === 0) return { l: 0, alpha: 0, isTransparent: true };

    // Per CSS Color 4/5, transparent contributes a powerless lightness component.
    const l = a.color.isTransparent
      ? b.color.l
      : b.color.isTransparent
        ? a.color.l
        : (a.color.l * a.color.alpha * w1 + b.color.l * b.color.alpha * w2) / alphaPremul;

    return { l, alpha: outAlpha };
  }

  throw new Error(`Unsupported color expression: ${trimmed}`);
}

function oklchLToSrgbChannel(l: number): number {
  const linear = l * l * l;

  return linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055;
}

function srgbToLuminance(srgb: number): number {
  const clamped = Math.min(1, Math.max(0, srgb));
  const quantized = Math.round(clamped * 255) / 255;

  return quantized <= 0.03928 ? quantized / 12.92 : ((quantized + 0.055) / 1.055) ** 2.4;
}

function compositeOverSurface(color: AchromaticColor, surface: AchromaticColor): number {
  const fgSrgb = oklchLToSrgbChannel(color.l);
  const bgSrgb = oklchLToSrgbChannel(surface.l);

  return fgSrgb * color.alpha + bgSrgb * (1 - color.alpha);
}

function contrastRatioOverSurface(
  fg: AchromaticColor,
  bg: AchromaticColor,
  parentSurface: AchromaticColor,
): number {
  const resolvedBgSrgb = compositeOverSurface(bg, parentSurface);
  const fgSrgb = oklchLToSrgbChannel(fg.l) * fg.alpha + resolvedBgSrgb * (1 - fg.alpha);
  const l1 = srgbToLuminance(fgSrgb);
  const l2 = srgbToLuminance(resolvedBgSrgb);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);

  return (lighter + 0.05) / (darker + 0.05);
}

function computeControlColors(
  el: MockElement,
  rules: readonly CssRule[],
  theme: Theme,
  parentSurfaceToken: "--background" | "--card" | "--popover" | "--muted",
) {
  const matched: Array<{
    readonly specificity: Specificity;
    readonly index: number;
    readonly decls: ReadonlyMap<string, string>;
  }> = [];

  for (const rule of rules) {
    let bestSpec: Specificity | null = null;

    for (const sel of rule.selectors) {
      if (!matchesSelector(el, sel)) continue;

      const spec = specificityOf(sel);

      if (!bestSpec || compareSpecificity(spec, bestSpec) > 0) {
        bestSpec = spec;
      }
    }

    if (bestSpec) {
      matched.push({
        specificity: bestSpec,
        index: rule.index,
        decls: declarationsOf(rule.body),
      });
    }
  }

  matched.sort((a, b) => {
    const specCmp = compareSpecificity(a.specificity, b.specificity);

    return specCmp !== 0 ? specCmp : a.index - b.index;
  });

  const vars = parseThemeTokens(tokensCss, theme);
  let backgroundRaw = "transparent";
  let colorRaw = "var(--foreground)";

  for (const entry of matched) {
    for (const [prop, val] of entry.decls) {
      if (prop.startsWith("--")) {
        vars.set(prop, val);
      } else if (prop === "background" || prop === "background-color") {
        backgroundRaw = val;
      } else if (prop === "color") {
        colorRaw = val;
      }
    }
  }

  const background = resolveVars(backgroundRaw, vars);
  const color = resolveVars(colorRaw, vars);
  const parentSurface = parseColor(resolveVars(`var(${parentSurfaceToken})`, vars));
  const bgColor = parseColor(background);
  const fgColor = parseColor(color);
  const contrast = contrastRatioOverSurface(fgColor, bgColor, parentSurface);

  return { background, color, contrast };
}

function chain(
  theme: Theme,
  nodes: readonly Omit<MockElement, "parent">[],
  states: readonly string[] = [],
): MockElement {
  let parent: MockElement | null = {
    tag: "html",
    classes: theme === "dark" ? ["dark"] : [],
    parent: null,
  };

  for (let i = 0; i < nodes.length; i += 1) {
    const spec = nodes[i];

    if (!spec) continue;

    const isLeaf = i === nodes.length - 1;
    parent = {
      ...spec,
      ...(isLeaf ? { states: new Set(states) } : undefined),
      parent,
    };
  }

  return parent;
}

const combinedRules = [
  ...parseTopLevelRules(savedSearchesCss, 0),
  ...parseTopLevelRules(searchCss, 10_000),
];

const searchRules = parseTopLevelRules(searchCss);

interface ButtonScenario {
  readonly label: string;
  readonly surface: "--background" | "--card" | "--popover" | "--muted";
  readonly nodes: readonly Omit<MockElement, "parent">[];
}

const SEARCH_BUTTON_SCENARIOS: readonly ButtonScenario[] = [
  // --- Empty, fallback, and error state primary buttons ---
  {
    label: "empty state Clear filters (button:first-child)",
    surface: "--background",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "section", classes: ["guest-results-empty"] },
      { tag: "div", classes: ["guest-empty-actions"] },
      { tag: "button", attrs: { type: "button" }, firstChild: true },
    ],
  },
  {
    label: "fallback state Show full-service results (button:first-child)",
    surface: "--background",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "section", classes: ["guest-results-fallback"] },
      { tag: "div", classes: ["guest-empty-actions"] },
      { tag: "button", attrs: { type: "button" }, firstChild: true },
    ],
  },
  {
    label: "error state Try again (button:first-child)",
    surface: "--background",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "section", classes: ["guest-results-empty"], attrs: { role: "alert" } },
      { tag: "div", classes: ["guest-empty-actions"] },
      { tag: "button", attrs: { type: "button" }, firstChild: true },
    ],
  },
  {
    label: "empty alert state Get arrival alerts (button.guest-btn-primary)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "section", classes: ["guest-results-empty", "guest-results-empty-alert"] },
      { tag: "div", classes: ["guest-empty-actions"] },
      { tag: "button", classes: ["guest-btn-primary"], attrs: { type: "button" } },
    ],
  },
  {
    label: "empty alert state Get arrival alerts / Save search for alerts (a.guest-btn-primary)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "section", classes: ["guest-results-empty", "guest-results-empty-alert"] },
      { tag: "div", classes: ["guest-empty-actions"] },
      { tag: "a", classes: ["guest-btn-primary"], attrs: { href: "/search?saveSearch=1" } },
    ],
  },

  // --- Toolbar & filters panel primary / pressed / segmented / unlock controls ---
  {
    label: "toolbar Filters button pressed (aria-pressed=true)",
    surface: "--background",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "div", classes: ["guest-toolbar"] },
      { tag: "div", classes: ["guest-actions"] },
      { tag: "button", attrs: { type: "button", "aria-pressed": "true" } },
    ],
  },
  {
    label: "toolbar Filters button unpressed",
    surface: "--background",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "div", classes: ["guest-toolbar"] },
      { tag: "div", classes: ["guest-actions"] },
      { tag: "button", attrs: { type: "button", "aria-pressed": "false" } },
    ],
  },
  {
    label: "desktop filter panel Done button (button.guest-btn-primary)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "section", classes: ["guest-filters"] },
      { tag: "div", classes: ["guest-filters-bar"] },
      { tag: "div", classes: ["guest-filters-actions"] },
      { tag: "button", classes: ["guest-btn-primary"], attrs: { type: "button" } },
    ],
  },
  {
    label: "mobile filter sheet Show results button (button.guest-btn-primary.guest-show-results)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "dialog", classes: ["guest-filters"], attrs: { open: "" } },
      { tag: "footer", classes: ["guest-filters-footer"] },
      {
        tag: "button",
        classes: ["guest-btn-primary", "guest-show-results"],
        attrs: { type: "button" },
      },
    ],
  },
  {
    label: "segmented filter button active (aria-pressed=true)",
    surface: "--muted",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "section", classes: ["guest-filters"] },
      { tag: "div", classes: ["guest-segmented"], attrs: { role: "group" } },
      { tag: "button", attrs: { type: "button", "aria-pressed": "true" } },
    ],
  },
  {
    label: "segmented filter button inactive (aria-pressed=false)",
    surface: "--muted",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "section", classes: ["guest-filters"] },
      { tag: "div", classes: ["guest-segmented"], attrs: { role: "group" } },
      { tag: "button", attrs: { type: "button", "aria-pressed": "false" } },
    ],
  },
  {
    label: "filters bar Unlock filters CTA (button.guest-filters-unlock)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "section", classes: ["guest-filters"] },
      { tag: "div", classes: ["guest-filters-locked"] },
      { tag: "button", classes: ["guest-filters-unlock"], attrs: { type: "button" } },
    ],
  },
  {
    label: "filters bar locked facet chip (button.guest-filters-locked-chip)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "section", classes: ["guest-filters"] },
      { tag: "div", classes: ["guest-filters-locked"] },
      { tag: "button", classes: ["guest-filters-locked-chip"], attrs: { type: "button" } },
    ],
  },

  // --- QuickSaveAlertCard & Save search CTAs ---
  {
    label: "QuickSaveAlertCard Save this and alert me (button.guest-btn-primary)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "aside", classes: ["guest-quick-save"] },
      { tag: "button", classes: ["guest-btn-primary"], attrs: { type: "button" } },
    ],
  },
  {
    label: "QuickSaveAlertCard Manage alerts link (a.guest-btn-primary)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "aside", classes: ["guest-quick-save"] },
      {
        tag: "a",
        classes: ["guest-btn-primary"],
        attrs: { href: "/saved-searches/s1/edit?focus=alerts" },
      },
    ],
  },
  {
    label: "Save search dialog submit button inside .guest-search (dialog.saved-dialog)",
    surface: "--popover",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "dialog", classes: ["saved-dialog"], attrs: { open: "" } },
      { tag: "form" },
      { tag: "footer" },
      { tag: "button", attrs: { type: "submit" } },
    ],
  },

  // --- Inline alert, upgrade, locked notice, subscription/post-save notices ---
  {
    label: "InlineAlertBanner Get arrival alerts (button.guest-btn-primary)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "aside", classes: ["guest-inline-alert"] },
      { tag: "div", classes: ["guest-inline-alert-actions"] },
      { tag: "button", classes: ["guest-btn-primary"], attrs: { type: "button" } },
    ],
  },
  {
    label: "InlineAlertBanner Save search for alerts (a.guest-btn-primary)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "aside", classes: ["guest-inline-alert"] },
      { tag: "div", classes: ["guest-inline-alert-actions"] },
      { tag: "a", classes: ["guest-btn-primary"], attrs: { href: "/search?saveSearch=1" } },
    ],
  },
  {
    label: "upgrade card Unlock all results (button.guest-btn-primary)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "aside", classes: ["guest-upgrade"] },
      { tag: "div", classes: ["guest-upgrade-actions"] },
      { tag: "button", classes: ["guest-btn-primary"], attrs: { type: "button" } },
    ],
  },
  {
    label: "upgrade card Unlock all results (a.guest-btn-primary)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "aside", classes: ["guest-upgrade"] },
      { tag: "div", classes: ["guest-upgrade-actions"] },
      { tag: "a", classes: ["guest-btn-primary"], attrs: { href: "/subscribe" } },
    ],
  },
  {
    label: "locked filters notice Start 7-day free trial (a.guest-btn-primary)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "aside", classes: ["guest-locked-notice"] },
      { tag: "div", classes: ["guest-locked-notice-actions"] },
      { tag: "a", classes: ["guest-btn-primary"], attrs: { href: "/subscribe" } },
    ],
  },
  {
    label: "subscription / post-save notice primary link (a.guest-btn-primary)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "aside", classes: ["guest-subscription-notice"] },
      { tag: "a", classes: ["guest-btn-primary"], attrs: { href: "/saved-searches/s1/edit" } },
    ],
  },
  {
    label: "post-save notice Turn on arrival alerts (button.guest-btn-primary)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "aside", classes: ["guest-subscription-notice"] },
      { tag: "button", classes: ["guest-btn-primary"], attrs: { type: "button" } },
    ],
  },

  // --- Pagination / Load more ---
  {
    label: "pagination Load more vehicles (button.guest-load-more)",
    surface: "--background",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "button", classes: ["guest-load-more"], attrs: { type: "button" } },
    ],
  },

  // --- Dialogs (.guest-location-dialog) ---
  {
    label: "DistanceLocation Save location (button[type=submit].guest-btn-primary)",
    surface: "--popover",
    nodes: [
      { tag: "dialog", classes: ["guest-location-dialog"], attrs: { open: "" } },
      { tag: "form" },
      { tag: "div", classes: ["guest-dialog-actions"] },
      { tag: "button", classes: ["guest-btn-primary"], attrs: { type: "submit" } },
    ],
  },
  {
    label: "AdvancedSearch guest Start 7-day free trial (a.guest-btn-primary)",
    surface: "--popover",
    nodes: [
      { tag: "dialog", classes: ["guest-location-dialog"], attrs: { open: "" } },
      { tag: "div", classes: ["guest-dialog-actions"] },
      { tag: "a", classes: ["guest-btn-primary"], attrs: { href: "/subscribe" } },
    ],
  },
  {
    label: "PaidAdvanced Search inventory submit (button[type=submit])",
    surface: "--popover",
    nodes: [
      { tag: "dialog", classes: ["guest-location-dialog"], attrs: { open: "" } },
      { tag: "form", classes: ["paid-advanced"] },
      { tag: "div", classes: ["guest-dialog-actions"] },
      { tag: "button", attrs: { type: "submit" } },
    ],
  },
  {
    label: "PaidAdvanced mode switcher active tab (div[role=group] button[aria-pressed=true])",
    surface: "--muted",
    nodes: [
      { tag: "dialog", classes: ["guest-location-dialog"], attrs: { open: "" } },
      { tag: "form", classes: ["paid-advanced"] },
      { tag: "div", attrs: { role: "group" } },
      { tag: "button", attrs: { type: "button", "aria-pressed": "true" } },
    ],
  },
  {
    label: "PaidAdvanced mode switcher inactive tab (div[role=group] button[aria-pressed=false])",
    surface: "--muted",
    nodes: [
      { tag: "dialog", classes: ["guest-location-dialog"], attrs: { open: "" } },
      { tag: "form", classes: ["paid-advanced"] },
      { tag: "div", attrs: { role: "group" } },
      { tag: "button", attrs: { type: "button", "aria-pressed": "false" } },
    ],
  },
  {
    label: "PaidAdvanced pressed button outside tabs (button[aria-pressed=true])",
    surface: "--popover",
    nodes: [
      { tag: "dialog", classes: ["guest-location-dialog"], attrs: { open: "" } },
      { tag: "form", classes: ["paid-advanced"] },
      { tag: "button", attrs: { type: "button", "aria-pressed": "true" } },
    ],
  },
  {
    label: "ExpressionBuilder Apply condition (button.guest-btn-primary)",
    surface: "--popover",
    nodes: [
      { tag: "dialog", classes: ["guest-location-dialog"], attrs: { open: "" } },
      { tag: "form", classes: ["paid-advanced"] },
      { tag: "fieldset", classes: ["paid-condition"] },
      { tag: "div", classes: ["guest-dialog-actions"] },
      { tag: "button", classes: ["guest-btn-primary"], attrs: { type: "button" } },
    ],
  },

  // --- Muted-foreground icon/text buttons (#1242) ---
  {
    label: "search input clear button (button.guest-search-clear)",
    surface: "--background",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "button", classes: ["guest-search-clear"], attrs: { type: "button" } },
    ],
  },
  {
    label: "active filter chips Clear all (button.guest-chip-clear)",
    surface: "--background",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "div", classes: ["guest-chips"] },
      { tag: "button", classes: ["guest-chip-clear"], attrs: { type: "button" } },
    ],
  },
  {
    label: "vehicle card destination info trigger (button.guest-destination-info-btn)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "button", classes: ["guest-destination-info-btn"], attrs: { type: "button" } },
    ],
  },
  {
    label: "vehicle card primary listing button (a.guest-card-primary-link)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "div", classes: ["guest-card-actions"] },
      { tag: "a", classes: ["guest-card-primary-link"], attrs: { href: "https://example.com" } },
    ],
  },
  {
    label: "vehicle card quiet Request a pull link (a.guest-card-pull-link)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "div", classes: ["guest-card-actions"] },
      { tag: "a", classes: ["guest-card-pull-link"], attrs: { href: "/bounties?new=1" } },
    ],
  },
  {
    label: "vehicle card click-to-copy VIN button (button.guest-vin-copy)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "button", classes: ["guest-vin-copy"], attrs: { type: "button" } },
    ],
  },
  {
    label: "mobile filters Add filter button (button.paid-filter-add)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "button", classes: ["paid-filter-add"], attrs: { type: "button" } },
    ],
  },
  {
    label: "facet search clear button (button.paid-facet-search-clear)",
    surface: "--popover",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "button", classes: ["paid-facet-search-clear"], attrs: { type: "button" } },
    ],
  },
  {
    label: "year filter clear button (button.year-inline-clear)",
    surface: "--background",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "button", classes: ["year-inline-clear"], attrs: { type: "button" } },
    ],
  },
  {
    label: "mobile filter sheet close button (button.guest-filters-close)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "button", classes: ["guest-filters-close"], attrs: { type: "button" } },
    ],
  },

  // --- Future-proofing: brand-new primary controls in arbitrary containers ---
  {
    label:
      "future primary button inside an unlisted wrapper (.guest-future-card button.guest-btn-primary)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "section", classes: ["guest-future-card"] },
      { tag: "button", classes: ["guest-btn-primary"], attrs: { type: "button" } },
    ],
  },
  {
    label:
      "future primary anchor inside an unlisted wrapper (.guest-future-card a.guest-btn-primary)",
    surface: "--card",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "section", classes: ["guest-future-card"] },
      { tag: "a", classes: ["guest-btn-primary"], attrs: { href: "/subscribe" } },
    ],
  },
  {
    label:
      "future pressed button inside an unlisted wrapper (.guest-future-bar button[aria-pressed=true])",
    surface: "--background",
    nodes: [
      { tag: "main", classes: ["guest-search"] },
      { tag: "div", classes: ["guest-future-bar"] },
      { tag: "button", attrs: { type: "button", "aria-pressed": "true" } },
    ],
  },
];

const STATES: readonly InteractionState[] = ["resting", "hover", "focus-visible", "active"];
const THEMES: readonly Theme[] = ["light", "dark"];

describe("search.css button contrast architecture", () => {
  test("base control hover rule uses zero specificity (:where) and paired --btn-* custom properties", () => {
    const baseHoverRule = searchRules.find((rule) =>
      rule.selectors.some((sel) => sel.includes(":hover") && sel.includes(".guest-search")),
    );

    expect(baseHoverRule).toBeDefined();

    if (!baseHoverRule) return;

    const decls = declarationsOf(baseHoverRule.body);
    const bg = decls.get("background-color") ?? decls.get("background");
    const fg = decls.get("color");

    expect(bg).toBe("var(--btn-bg-hover)");
    expect(fg).toBe("var(--btn-fg-hover)");

    for (const sel of baseHoverRule.selectors) {
      expect(specificityOf(sel)).toEqual([0, 0, 0]);
    }
  });

  test("every search button meets WCAG AA contrast (>= 4.5:1) in resting, hover, focus-visible, and active states across light and dark themes", () => {
    const failures: string[] = [];

    for (const theme of THEMES) {
      for (const scenario of SEARCH_BUTTON_SCENARIOS) {
        for (const state of STATES) {
          const activeStates = state === "resting" ? [] : [state];
          const el = chain(theme, scenario.nodes, activeStates);
          const resolved = computeControlColors(el, combinedRules, theme, scenario.surface);

          if (resolved.contrast < 4.5) {
            failures.push(
              `[${theme}] ${scenario.label} (${state}): contrast ${resolved.contrast.toFixed(2)}:1 < 4.5:1 (fg=${resolved.color}, bg=${resolved.background})`,
            );
          }
        }
      }
    }

    expect(failures).toEqual([]);
  });

  test("a future bespoke primary button rule without :hover keeps primary foreground and cannot be clobbered by the base hover rule", () => {
    for (const selector of [
      ".guest-search .guest-future-bespoke",
      ".guest-search button.guest-future-bespoke",
    ]) {
      const syntheticRule: CssRule = {
        index: 99_999,
        selectors: [selector],
        body: "background: var(--primary); border-color: var(--primary); color: var(--primary-foreground);",
      };

      const rulesWithFuture = [...combinedRules, syntheticRule];

      for (const theme of THEMES) {
        const expectedFg = parseThemeTokens(tokensCss, theme).get("--primary-foreground");

        expect(expectedFg).toBeDefined();

        if (!expectedFg) continue;

        for (const state of STATES) {
          const el = chain(
            theme,
            [
              { tag: "main", classes: ["guest-search"] },
              { tag: "button", classes: ["guest-future-bespoke"], attrs: { type: "button" } },
            ],
            state === "resting" ? [] : [state],
          );

          const resolved = computeControlColors(el, rulesWithFuture, theme, "--background");

          expect(resolved.color, `[${theme}] ${selector} (${state}) lost primary foreground`).toBe(
            expectedFg,
          );
          expect(
            resolved.contrast,
            `[${theme}] ${selector} (${state}) got fg=${resolved.color} on bg=${resolved.background}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  test("Save search dialog submit button inside .guest-search keeps its primary recipe in resting and hover states", () => {
    for (const theme of THEMES) {
      const expectedFg = parseThemeTokens(tokensCss, theme).get("--primary-foreground");

      expect(expectedFg).toBeDefined();

      if (!expectedFg) continue;

      for (const state of STATES) {
        const el = chain(
          theme,
          [
            { tag: "main", classes: ["guest-search"] },
            { tag: "dialog", classes: ["saved-dialog"], attrs: { open: "" } },
            { tag: "form" },
            { tag: "footer" },
            { tag: "button", attrs: { type: "submit" } },
          ],
          state === "resting" ? [] : [state],
        );

        const resolved = computeControlColors(el, combinedRules, theme, "--popover");

        expect(
          resolved.color,
          `[${theme}] saved-dialog submit (${state}) lost primary foreground`,
        ).toBe(expectedFg);
        expect(
          resolved.contrast,
          `[${theme}] saved-dialog submit (${state}) got fg=${resolved.color} on bg=${resolved.background}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test("Unlock filters and locked facet chips apply their tinted hover fill instead of falling back to var(--muted)", () => {
    for (const theme of THEMES) {
      const unlockEl = chain(
        theme,
        [
          { tag: "main", classes: ["guest-search"] },
          { tag: "section", classes: ["guest-filters"] },
          { tag: "div", classes: ["guest-filters-locked"] },
          { tag: "button", classes: ["guest-filters-unlock"], attrs: { type: "button" } },
        ],
        ["hover"],
      );

      const unlockRest = computeControlColors(
        chain(theme, [
          { tag: "main", classes: ["guest-search"] },
          { tag: "section", classes: ["guest-filters"] },
          { tag: "div", classes: ["guest-filters-locked"] },
          { tag: "button", classes: ["guest-filters-unlock"], attrs: { type: "button" } },
        ]),
        combinedRules,
        theme,
        "--card",
      );

      const unlockHover = computeControlColors(unlockEl, combinedRules, theme, "--card");

      expect(unlockHover.background).toContain("14%");
      expect(unlockHover.background).not.toBe(unlockRest.background);
      expect(unlockHover.contrast).toBeGreaterThanOrEqual(4.5);
    }
  });

  test("mobile filter sheet Add filter button keeps the solid outline resting recipe", () => {
    for (const theme of THEMES) {
      const tokens = parseThemeTokens(tokensCss, theme);
      const expectedFg = tokens.get("--foreground");

      expect(expectedFg).toBeDefined();

      if (!expectedFg) continue;

      const addFilterEl = chain(theme, [
        { tag: "main", classes: ["guest-search"] },
        { tag: "dialog", classes: ["guest-filters"], attrs: { open: "" } },
        { tag: "button", classes: ["paid-filter-add"], attrs: { type: "button" } },
      ]);

      const resting = computeControlColors(addFilterEl, combinedRules, theme, "--card");

      expect(resting.color).toBe(expectedFg);
      expect(resting.background).not.toBe("transparent");
      expect(resting.contrast).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("search.css focus-visible rings", () => {
  test("base focus-visible rule renders a visible outline that resting box-shadow resets cannot erase", () => {
    const baseFocusRule = searchRules.find((rule) =>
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
    for (const rule of searchRules) {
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
    const baseFocusRule = searchRules.find((rule) =>
      rule.selectors.some(
        (sel) =>
          sel.startsWith(".guest-search ") &&
          sel.includes(":focus-visible") &&
          sel.includes("button"),
      ),
    );

    const photoFocusRule = searchRules.find((rule) =>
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
