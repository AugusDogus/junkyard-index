import {
  Region,
  YardService,
  type IngestionSource,
  type YardDefinition,
} from "../engine/public.ts";

const DEFAULT_NAMED_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["ndash", "\u2013"],
  ["mdash", "\u2014"],
  ["rsquo", "\u2019"],
  ["lsquo", "\u2018"],
  ["rdquo", "\u201d"],
  ["ldquo", "\u201c"],
  ["hellip", "\u2026"],
  ["raquo", "\u00bb"],
  ["rarr", "\u2192"],
  ["larr", "\u2190"],
  ["copy", "\u00a9"],
]);

export interface DecodeWpEntitiesOptions {
  readonly strict?: boolean | undefined;
  readonly allowedNamed?: ReadonlyMap<string, string> | undefined;
  readonly nbspChar?: string | undefined;
}

export function decodeWpEntities(raw: string, opts?: DecodeWpEntitiesOptions): string {
  const table = opts?.allowedNamed ?? DEFAULT_NAMED_ENTITIES;
  const nbsp = opts?.nbspChar ?? " ";

  return raw.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/giu, (entity: string, key: string): string => {
    if (!key.startsWith("#")) {
      const lower = key.toLowerCase();

      if (lower === "nbsp" && table.has("nbsp")) return nbsp;
      const resolved = table.get(lower);

      if (resolved !== undefined) return resolved;

      if (opts?.strict === true) {
        throw new Error(`Unsupported WordPress HTML entity ${entity}.`);
      }

      return entity;
    }

    const hex = /^#x/iu.test(key);
    const point = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);

    if (
      !Number.isSafeInteger(point) ||
      point <= 0 ||
      point > 0x10ffff ||
      (point >= 0xd800 && point <= 0xdfff)
    ) {
      if (opts?.strict === true) {
        throw new Error(`Invalid WordPress HTML character reference ${entity}.`);
      }

      return entity;
    }

    return String.fromCodePoint(point);
  });
}

export function wpText(raw: string, opts?: DecodeWpEntitiesOptions): string {
  return decodeWpEntities(raw.replace(/<[^>]*>/gu, " "), opts)
    .replace(/\s+/gu, " ")
    .trim();
}

export function stripWpRawText(html: string): string {
  const clean = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");

  if (/<!--|<(?:script|style)\b/iu.test(clean)) {
    throw new Error("Unclosed WordPress HTML comment or raw-text element.");
  }

  return clean;
}

export function wpHtmlAttribute(tag: string, name: string): string | null {
  const lower = name.toLowerCase();

  const attributes = [
    ...tag.matchAll(/([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu),
  ].filter((match) => match[1]?.toLowerCase() === lower);

  if (attributes.length > 1) {
    throw new Error(`Duplicate WordPress HTML attribute ${name}.`);
  }

  const match = attributes[0];

  return match !== undefined ? (match[2] ?? match[3] ?? match[4] ?? "") : null;
}

export function wpHasClass(tag: string, name: string): boolean {
  const value = wpHtmlAttribute(tag, "class");

  return value !== null && value.split(/\s+/u).includes(name);
}

export interface BalancedElement {
  readonly tag: string;
  readonly body: string;
  readonly start: number;
  readonly end: number;
}

export function wpBalancedElements(
  raw: string,
  name: string,
  selected: (tag: string) => boolean = () => true,
  opts?: { readonly disallowNestedMatch?: boolean | undefined },
): readonly BalancedElement[] {
  const blocks: BalancedElement[] = [];

  let opening: { readonly tag: string; readonly start: number; readonly bodyStart: number } | null =
    null;

  let depth = 0;

  for (const match of raw.matchAll(new RegExp(`<\\/?${name}\\b[^>]*>`, "giu"))) {
    const tag = match[0];
    const index = match.index ?? 0;

    if (opening === null) {
      if (!tag.startsWith("</") && selected(tag)) {
        opening = { tag, start: index, bodyStart: index + tag.length };
        depth = 1;
      }
    } else if (tag.startsWith("</")) {
      depth -= 1;

      if (depth === 0) {
        blocks.push({
          tag: opening.tag,
          body: raw.slice(opening.bodyStart, index),
          start: opening.start,
          end: index + tag.length,
        });
        opening = null;
      }
    } else {
      if (opts?.disallowNestedMatch === true && selected(tag)) {
        throw new Error(`Unexpected nested WordPress <${name}> region.`);
      }

      depth += 1;
    }
  }

  if (opening !== null) {
    throw new Error(`Unclosed WordPress <${name}> region.`);
  }

  return blocks;
}

export function wpOneElement(
  raw: string,
  name: string,
  selected: (tag: string) => boolean,
  opts?: { readonly disallowNestedMatch?: boolean | undefined },
): BalancedElement {
  const blocks = wpBalancedElements(raw, name, selected, opts);
  const first = blocks[0];

  if (blocks.length !== 1 || first === undefined) {
    throw new Error(`Expected one complete WordPress <${name}> region (matches=${blocks.length}).`);
  }

  return first;
}

export interface WpTableSections {
  readonly head: string;
  readonly body: string;
}

export function wpTableSections(tableBody: string): WpTableSections {
  if (/<table\b/iu.test(tableBody)) {
    throw new Error("Nested WordPress inventory table.");
  }

  const outside = tableBody.replace(/<(thead|tbody)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");

  if (/<\/?(?:tr|td|th)\b/iu.test(outside)) {
    throw new Error("WordPress table cells outside thead/tbody.");
  }

  const section = (name: "thead" | "tbody"): string => {
    const matches = [
      ...tableBody.matchAll(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}\\s*>`, "giu")),
    ];

    const content = matches[0]?.[1];

    if (
      matches.length !== 1 ||
      content === undefined ||
      [...tableBody.matchAll(new RegExp(`<\\/?${name}\\b`, "giu"))].length !== 2
    ) {
      throw new Error(`Expected one complete WordPress <${name}> section.`);
    }

    return content;
  };

  return { head: section("thead"), body: section("tbody") };
}

export function assertCompleteWpHtml(
  raw: string,
  label: string,
  opts?: {
    readonly requireSingleBody?: boolean | undefined;
    readonly allowTrailingComments?: boolean | undefined;
  },
): string {
  const clean = stripWpRawText(raw);

  const closingOk =
    opts?.allowTrailingComments === true
      ? /<\/html\s*>\s*(?:<!--[\s\S]*?-->\s*)*$/iu.test(raw)
      : /<\/html\s*>\s*$/iu.test(clean);

  if (!closingOk) {
    throw new Error(`${label} HTML document is truncated.`);
  }

  if (opts?.requireSingleBody === true) {
    const singleOk =
      [/<html\b/giu, /<body\b/giu, /<\/body\s*>/giu, /<\/html\s*>/giu].every(
        (re) => [...clean.matchAll(re)].length === 1,
      ) && /<\/body\s*>\s*<\/html\s*>\s*$/iu.test(clean);

    if (!singleOk) {
      throw new Error(`${label} HTML document has conflicting body/html boundaries.`);
    }
  }

  return clean;
}

export function parseUsSlashDate(
  raw: string | null | undefined,
  format: "iso-date" | "iso-timestamp",
): string | null {
  if (raw === null || raw === undefined) return null;
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(raw.trim());

  if (match === null) return null;
  const monthNum = Number(match[1]);
  const dayNum = Number(match[2]);
  const yearNum = Number(match[3]);

  if (yearNum < 1886 || yearNum > 2100) return null;
  const date = new Date(Date.UTC(yearNum, monthNum - 1, dayNum));

  if (
    date.getUTCFullYear() !== yearNum ||
    date.getUTCMonth() !== monthNum - 1 ||
    date.getUTCDate() !== dayNum
  ) {
    return null;
  }

  return format === "iso-timestamp" ? date.toISOString() : date.toISOString().slice(0, 10);
}

const PLACEHOLDER_PHOTO_RE = /(?:placeholder|no[-_ ]?(?:image|photo)|coming[-_ ]?soon|logo)/iu;

export function validateWpPhotoUrl(
  raw: string | null | undefined,
  allowedHosts: readonly string[],
  pathPattern: RegExp,
  opts?: { readonly rejectPlaceholders?: boolean | undefined },
): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();

  if (trimmed.length === 0) return null;
  const url = URL.parse(trimmed);

  if (
    url === null ||
    url.protocol !== "https:" ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0 ||
    !allowedHosts.includes(url.host) ||
    !pathPattern.test(url.pathname)
  ) {
    return null;
  }

  if (opts?.rejectPlaceholders === true && PLACEHOLDER_PHOTO_RE.test(url.pathname)) {
    return null;
  }

  return url.href;
}

export interface WpYardConfig {
  readonly source: IngestionSource;
  readonly code: string;
  readonly name: string;
  readonly operator: string | null;
  readonly address: string | null;
  readonly city: string;
  readonly state: string;
  readonly postalCode: string | null;
  readonly lat: number;
  readonly lng: number;
  readonly websiteUrl: string | null;
  readonly phone: string | null;
  readonly email: string | null;
  readonly initialMinimumCount: number;
}

export function buildWpYard(cfg: WpYardConfig): YardDefinition {
  const region = Region.fromAbbr(cfg.state);

  return {
    code: cfg.code,
    name: cfg.name,
    operator: cfg.operator,
    address: cfg.address,
    city: cfg.city,
    state: region?.abbr ?? cfg.state,
    stateName: region?.name ?? cfg.state,
    postalCode: cfg.postalCode,
    lat: cfg.lat,
    lng: cfg.lng,
    websiteUrl: cfg.websiteUrl,
    phone: cfg.phone,
    email: cfg.email,
    service: YardService.resolve(cfg.source, cfg.code),
    initialMinimumCount: cfg.initialMinimumCount,
  };
}
