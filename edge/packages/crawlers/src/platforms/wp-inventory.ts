import {
  decodeWpEntities,
  wpBalancedElements,
  wpHasClass,
  wpHtmlAttribute,
  wpTableSections,
  wpText,
  type DecodeWpEntitiesOptions,
} from "./wp-html.ts";

export interface WpInventoryColumnSpec {
  readonly className: string;
  readonly headerText: string;
  readonly requireHeaderClass?: boolean | undefined;
}

export interface WpInventoryTableRow {
  readonly itemId: string;
  readonly cells: readonly string[];
  readonly itemUrl: string | null;
}

export interface ParseWpInventoryTableOptions {
  readonly label: string;
  readonly columns: readonly WpInventoryColumnSpec[];
  readonly requireLoopAllClasses?: boolean | undefined;
  readonly maxRows?: number | undefined;
  readonly decodeOpts?: DecodeWpEntitiesOptions | undefined;
  readonly itemUrlOrigin?: string | undefined;
  readonly itemUrlPath?: string | undefined;
  readonly requireCellAnchorUrl?: boolean | undefined;
  readonly maxFieldLength?: number | undefined;
}

export function parseWpInventoryTable(
  cleanHtml: string,
  opts: ParseWpInventoryTableOptions,
): readonly WpInventoryTableRow[] {
  const tables = wpBalancedElements(cleanHtml, "table", (tag) =>
    wpHasClass(tag, "wpinventory_loop_all_table"),
  );

  const table = tables[0];

  if (tables.length !== 1 || table === undefined) {
    throw new Error(`Expected one complete ${opts.label} WP Inventory table.`);
  }

  if (opts.requireLoopAllClasses === true) {
    const loopTables = [...cleanHtml.matchAll(/<table\b[^>]*>/giu)].filter(([tag]) =>
      wpHasClass(tag, "wpinventory_loop"),
    );

    if (
      loopTables.length !== 1 ||
      !wpHasClass(table.tag, "wpinventory_loop") ||
      !wpHasClass(table.tag, "wpinventory_loop_all")
    ) {
      throw new Error(`${opts.label} WP Inventory table classes changed.`);
    }
  }

  const { head, body } = wpTableSections(table.body);
  const headingRow = /^\s*<tr\b[^>]*>([\s\S]*?)<\/tr\s*>\s*$/iu.exec(head)?.[1];
  const headings = [...(headingRow ?? "").matchAll(/(<th\b[^>]*>)([\s\S]*?)<\/th\s*>/giu)];

  if (
    headings.length !== opts.columns.length ||
    headings.some((heading, index) => {
      const col = opts.columns[index];

      return (
        col === undefined ||
        (col.requireHeaderClass === true && !wpHasClass(heading[1] ?? "", col.className)) ||
        wpText(heading[2] ?? "", opts.decodeOpts) !== col.headerText
      );
    }) ||
    (headingRow ?? "").replace(/<th\b[^>]*>[\s\S]*?<\/th\s*>/giu, "").trim().length > 0
  ) {
    throw new Error(`${opts.label} WP Inventory table columns changed.`);
  }

  const rows = [...body.matchAll(/(<tr\b[^>]*>)([\s\S]*?)<\/tr\s*>/giu)];
  const maxRows = opts.maxRows ?? 10_000;

  if (
    rows.length === 0 ||
    rows.length > maxRows ||
    body.replace(/<tr\b[^>]*>[\s\S]*?<\/tr\s*>/giu, "").trim().length > 0 ||
    [...cleanHtml.matchAll(/<tr\b[^>]*class=["'][^"']*\bwpinventory_item\b/giu)].length !==
      rows.length
  ) {
    throw new Error(`${opts.label} WP Inventory rows are empty, oversized, or incomplete.`);
  }

  const seenIds = new Set<string>();

  return rows.map((row): WpInventoryTableRow => {
    const openTag = row[1] ?? "";
    const rowBody = row[2] ?? "";
    const classList = (wpHtmlAttribute(openTag, "class") ?? "").split(/\s+/u);

    const ids = classList.flatMap(
      (name) => /^wpinventoryitem-([1-9]\d{0,9})$/u.exec(name)?.[1] ?? [],
    );

    const itemId = ids[0];

    if (!classList.includes("wpinventory_item") || ids.length !== 1 || itemId === undefined) {
      throw new Error(`${opts.label} row lacks one native WP Inventory item ID.`);
    }

    if (seenIds.has(itemId)) {
      throw new Error(`${opts.label} repeated WP Inventory item ID ${itemId}.`);
    }

    seenIds.add(itemId);

    // WP Inventory Manager omits intermediate </td> tags; split on each opening <td.
    const parts = rowBody.trim().split(/(?=<td\b)/iu);

    if (parts.length !== opts.columns.length || /<t[hr]\b/iu.test(rowBody)) {
      throw new Error(`${opts.label} row cell structure changed.`);
    }

    let itemUrl: string | null = null;

    const cells = parts.map((part, index): string => {
      const match = /^(<td\b[^>]*>)([\s\S]*)$/iu.exec(part);
      const col = opts.columns[index];
      const content = match?.[2]?.replace(/<\/td\s*>\s*$/iu, "").trim();

      if (
        match?.[1] === undefined ||
        col === undefined ||
        !wpHasClass(match[1], col.className) ||
        content === undefined ||
        /<\/?(?:td|th|tr)\b/iu.test(content)
      ) {
        throw new Error(`${opts.label} cells are missing, reordered, or nested.`);
      }

      if (opts.requireCellAnchorUrl === true) {
        if (content.length === 0) return "";
        const anchor = /^(<a\b[^>]*>)([\s\S]*?)<\/a\s*>\s*$/iu.exec(content);
        const href = wpHtmlAttribute(anchor?.[1] ?? "", "href");

        const url =
          href !== null && opts.itemUrlOrigin !== undefined
            ? URL.parse(decodeWpEntities(href, opts.decodeOpts), opts.itemUrlOrigin)
            : null;

        if (
          anchor === null ||
          /<\/?a\b/iu.test(anchor[2] ?? "") ||
          url === null ||
          url.origin !== opts.itemUrlOrigin ||
          url.username.length > 0 ||
          url.password.length > 0 ||
          url.hash.length > 0 ||
          url.pathname !== opts.itemUrlPath ||
          url.searchParams.size !== 1 ||
          url.searchParams.get("inventory_id") !== itemId ||
          (itemUrl !== null && itemUrl !== url.href)
        ) {
          throw new Error(`${opts.label} row cells do not share their native inventory URL.`);
        }

        itemUrl = url.href;
        const val = wpText(anchor[2] ?? "", opts.decodeOpts);

        if (opts.maxFieldLength !== undefined && val.length > opts.maxFieldLength) {
          throw new Error(`${opts.label} cell field exceeds bound.`);
        }

        return val;
      }

      const val = wpText(content, opts.decodeOpts);

      if (opts.maxFieldLength !== undefined && val.length > opts.maxFieldLength) {
        throw new Error(`${opts.label} cell field exceeds bound.`);
      }

      return val;
    });

    if (opts.requireCellAnchorUrl === true && itemUrl === null) {
      throw new Error(`${opts.label} row has no published native URL.`);
    }

    return { itemId, cells, itemUrl };
  });
}

export interface WpInventoryPaginationResult {
  readonly total: number;
  readonly pages: number;
}

export function parseWpInventoryPagination(
  cleanHtml: string,
  opts: {
    readonly label: string;
    readonly origin: string;
    readonly index: number;
    readonly pageSize: number;
    readonly maxPages: number;
    readonly rowCount: number;
    readonly expectedHrefForPage: (pageIndex: number) => string;
  },
): WpInventoryPaginationResult {
  const paginations = wpBalancedElements(cleanHtml, "div", (tag) =>
    wpHasClass(tag, "wpinventory_pagination"),
  );

  const pagination = paginations[0];

  if (paginations.length !== 1 || pagination === undefined) {
    throw new Error(`${opts.label} pagination is missing or ambiguous.`);
  }

  const outside = cleanHtml.slice(0, pagination.start) + cleanHtml.slice(pagination.end);

  if (
    /\b(?:rel\s*=\s*["']?next\b|data-next-page|data-next-url|load.?more|page-numbers)\b/iu.test(
      outside,
    )
  ) {
    throw new Error(`${opts.label} has an unclassified continuation outside pagination.`);
  }

  const showing = wpBalancedElements(pagination.body, "span", (tag) =>
    wpHasClass(tag, "wpinventory_showing"),
  );

  const match = /^Showing (\d+) - (\d+) of (\d+) items$/u.exec(wpText(showing[0]?.body ?? ""));

  if (showing.length !== 1 || match === null) {
    throw new Error(`${opts.label} total/range evidence changed.`);
  }

  const total = Number(match[3]);
  const pages = Math.ceil(total / opts.pageSize);
  const first = opts.index * opts.pageSize + 1;
  const last = Math.min((opts.index + 1) * opts.pageSize, total);

  if (
    pages < 1 ||
    pages > opts.maxPages ||
    opts.index >= pages ||
    Number(match[1]) !== first ||
    Number(match[2]) !== last ||
    opts.rowCount !== last - first + 1
  ) {
    throw new Error(`${opts.label} displayed range, row count, and total do not reconcile.`);
  }

  const numbered = new Set<number>();
  let currentCount = 0;

  for (const link of wpBalancedElements(pagination.body, "a")) {
    const href = decodeWpEntities(wpHtmlAttribute(link.tag, "href") ?? "");
    const url = URL.parse(href, opts.origin);
    const numStr = url?.searchParams.get("inventory_page");

    const page =
      numStr !== null && numStr !== undefined && /^\d+$/u.test(numStr) ? Number(numStr) : -1;

    const expected = page >= 0 && page < pages ? opts.expectedHrefForPage(page) : "";

    if (
      url === null ||
      expected.length === 0 ||
      url.href !== expected ||
      !wpHasClass(link.tag, "page")
    ) {
      throw new Error(`${opts.label} published continuation changed scope or destination.`);
    }

    const label = wpText(link.body);

    if (/^\d+$/u.test(label)) {
      if (Number(label) !== page + 1 || numbered.has(page)) {
        throw new Error(`${opts.label} numbered page controls conflict.`);
      }

      numbered.add(page);
    } else if (
      (label === ">" && page !== opts.index + 1) ||
      (label === ">>" && page !== pages - 1) ||
      (label === "<" && page !== opts.index - 1) ||
      (label === "<<" && page !== 0) ||
      ![">", ">>", "<", "<<"].includes(label)
    ) {
      throw new Error(`${opts.label} next/previous/last continuation conflicts.`);
    }

    if (wpHasClass(link.tag, "page_current")) {
      currentCount += 1;

      if (page !== opts.index) {
        throw new Error(`${opts.label} requested and current page disagree.`);
      }
    }
  }

  if (
    currentCount !== 1 ||
    numbered.size !== pages ||
    Array.from({ length: pages }, (_, i) => i).some((i) => !numbered.has(i))
  ) {
    throw new Error(`${opts.label} complete numbered page graph is missing.`);
  }

  return { total, pages };
}
