const NAMED_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["ndash", "\u2013"],
  ["mdash", "\u2014"],
  ["rsquo", "'"],
  ["lsquo", "'"],
  ["rdquo", '"'],
  ["ldquo", '"'],
  ["copy", "\u00A9"],
  ["raquo", "\u00BB"],
  ["laquo", "\u00AB"],
  ["hellip", "\u2026"],
]);

/**
 * Strips HTML comments and `<script>`, `<style>`, `<noscript>` raw text blocks
 * while rejecting unclosed comments or raw-text tags.
 */
export function stripRawHtml(html: string): string {
  const stripped = html
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");

  if (/<!--|<(?:script|style|noscript)\b/iu.test(stripped)) {
    throw new Error("HTML document contains unclosed comment or raw-text block.");
  }

  return stripped;
}

export function assertCompleteHtmlDocument(raw: string, label: string): string {
  const clean = stripRawHtml(raw);

  if (!/<\/html\s*>\s*$/iu.test(clean)) {
    throw new Error(`${label} HTML document is truncated (missing closing </html>).`);
  }

  return clean;
}

export function htmlAttribute(tag: string, name: string): string | null {
  const target = name.toLowerCase();
  const body = tag.replace(/^<[a-z][\w:-]*/iu, "").replace(/\/?>$/u, "");

  for (const match of body.matchAll(
    /\s+([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu,
  )) {
    if (match[1]?.toLowerCase() !== target) continue;

    return match[2] ?? match[3] ?? match[4] ?? "";
  }

  return null;
}

export function hasClassToken(tag: string, className: string): boolean {
  const raw = htmlAttribute(tag, "class");

  return raw !== null && raw.split(/\s+/u).includes(className);
}

export interface DecodeEntityOptions {
  readonly strict?: boolean | undefined;
  readonly overrides?: Readonly<Record<string, string>> | undefined;
}

export function decodeHtmlEntities(raw: string, options?: DecodeEntityOptions): string {
  const strict = options?.strict === true;
  const overrides = options?.overrides;

  return raw.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/giu, (entity: string, key: string) => {
    if (!key.startsWith("#")) {
      const lower = key.toLowerCase();
      const val = overrides?.[lower] ?? NAMED_ENTITIES.get(lower);

      if (val === undefined) {
        if (strict) throw new Error(`Unsupported HTML entity ${entity}.`);

        return entity;
      }

      return val;
    }

    const hex = /^#x/iu.test(key);
    const point = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);

    if (
      !Number.isSafeInteger(point) ||
      point <= 0 ||
      point > 0x10ffff ||
      (point >= 0xd800 && point <= 0xdfff)
    ) {
      if (strict) throw new Error(`Invalid HTML character reference ${entity}.`);

      return entity;
    }

    return String.fromCodePoint(point);
  });
}

export function plainHtmlText(raw: string, options?: DecodeEntityOptions): string {
  return decodeHtmlEntities(raw.replace(/<[^>]*>/gu, " "), options)
    .replace(/\s+/gu, " ")
    .trim();
}

export interface BalancedElement {
  readonly tag: string;
  readonly innerHtml: string;
  readonly outerHtml: string;
}

export function extractBalancedElements(
  html: string,
  tagName: string,
  matches: (openingTag: string) => boolean = () => true,
  options?: { readonly forbidNestedMatch?: boolean | undefined },
): readonly BalancedElement[] {
  const blocks: BalancedElement[] = [];
  const re = new RegExp(`<\\/?${tagName}\\b(?:[^>"']|"[^"]*"|'[^']*')*>`, "giu");

  let open: { readonly start: number; readonly innerStart: number; readonly tag: string } | null =
    null;

  let depth = 0;

  for (const match of html.matchAll(re)) {
    const tag = match[0];
    const index = match.index;

    if (index === undefined) continue;
    const isClosing = tag.startsWith("</");

    if (open === null) {
      if (!isClosing && matches(tag)) {
        open = { start: index, innerStart: index + tag.length, tag };
        depth = 1;
      }
    } else if (isClosing) {
      depth -= 1;

      if (depth === 0) {
        blocks.push({
          tag: open.tag,
          innerHtml: html.slice(open.innerStart, index),
          outerHtml: html.slice(open.start, index + tag.length),
        });
        open = null;
      }
    } else {
      if (options?.forbidNestedMatch === true && matches(tag)) {
        throw new Error(`Nested matched <${tagName}> element detected.`);
      }

      depth += 1;
    }
  }

  if (open !== null) {
    throw new Error(`Unclosed <${tagName}> element detected.`);
  }

  return blocks;
}

export function extractSingleBalancedElement(
  html: string,
  tagName: string,
  label: string,
  matches: (openingTag: string) => boolean = () => true,
  options?: { readonly forbidNestedMatch?: boolean | undefined },
): BalancedElement {
  const found = extractBalancedElements(html, tagName, matches, options);
  const first = found[0];

  if (found.length !== 1 || first === undefined) {
    throw new Error(`Expected exactly one ${label} (<${tagName}>), found ${found.length}.`);
  }

  return first;
}
